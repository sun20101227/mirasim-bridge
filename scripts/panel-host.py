"""Authenticated host console. Fixed operations only, never a general Docker API."""
import gzip
import hashlib
import hmac
import http.client
import json
import math
import os
import re
import secrets
import select
import socket
import stat
import sys
import threading
import time
from pathlib import Path, PurePosixPath
from urllib.parse import urlsplit

_FALLBACK_ASSET_MIMES = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.png': 'image/png',
}
_ASSET_NAME_RE = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,63}')


def _load_assets():
    here = Path(__file__).resolve().parent
    for candidate in (here / 'manifest.json', here.parent / 'manifest.json'):
        if candidate.is_file():
            data = json.loads(candidate.read_text(encoding='utf-8'))
            assets = {}
            for route, spec in data['panel_assets'].items():
                if (isinstance(spec, list) and len(spec) == 2
                        and isinstance(spec[0], str) and _ASSET_NAME_RE.fullmatch(spec[0])
                        and isinstance(spec[1], str)):
                    assets[route] = (spec[0], spec[1])
            return assets
    # First upgrade hop from a pre-manifest host agent (<= v0.11.0) installs
    # deploy-agent.py, panel-host.py and web/* before manifest.json exists on disk.
    # Discover web/* with a strict extension allowlist so the service restarts cleanly.
    assets = {'/panel': ('index.html', 'text/html'), '/panel/': ('index.html', 'text/html')}
    web_dir = here / 'web' if (here / 'web').is_dir() else here.parent / 'web'
    if web_dir.is_dir():
        for entry in sorted(web_dir.iterdir()):
            if entry.is_symlink() or not entry.is_file() or not _ASSET_NAME_RE.fullmatch(entry.name):
                continue
            mime = _FALLBACK_ASSET_MIMES.get(entry.suffix.lower())
            if not mime or entry.name == 'index.html':
                continue
            assets['/panel/' + entry.name] = (entry.name, mime)
    return assets


ASSETS = _load_assets()
SECURITY_HEADERS = {'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
                    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"}
HOST_OPERATIONS = {'targets', 'deployment', 'events', 'release/check', 'release/follow-latest',
                   'deploy', 'rollback', 'start', 'stop', 'attach'}
HOST_INTERNAL_OPS = {'profile/info'}
# Used only before a target's bridge has been contacted or when an older bridge lacks /__panel/_ops.
FALLBACK_READ_OPS = {'status', 'summary', 'models', 'profiles', 'groups', 'accounts', 'logs',
                     'login/status', 'account/access', 'account/check', 'account/check/status',
                     'membership/refresh', 'usage', 'reauth', 'space-credit', 'space-members',
                     'space-backend'}
OP_RE = re.compile(r'[a-z][a-z0-9/-]{0,63}')
_PROFILE_RE = re.compile(r'[a-z][a-z0-9_-]{0,39}')
_PANEL_KEY_RE = re.compile(r'[a-f0-9]{64}')
MAX_BRIDGE_RESPONSE_BYTES = 2 * 1024 * 1024
_BRIDGE_HTTP_TIMEOUT = 55
_HTTP_POOL_MAX_PER_ENDPOINT = 4
_HTTP_POOL_IDLE_TTL = 45.0
_REUSED_CONN_ERRORS = (
    http.client.RemoteDisconnected,
    http.client.CannotSendRequest,
    http.client.BadStatusLine,
    BrokenPipeError,
    ConnectionResetError,
    ConnectionAbortedError,
)

# The host handler runs on a ThreadingHTTPServer: guard the shared cache.
_asset_cache = {}
_asset_lock = threading.Lock()
_missing_reported = set()


def asset_web_dir():
    here = Path(__file__).parent
    return here / 'web' if (here / 'web').is_dir() else here.parent / 'web'


def _validate_https_origin(value):
    if not isinstance(value, str) or not value or any(ord(c) <= 0x20 or ord(c) == 0x7f for c in value):
        raise ValueError('Panel origin must be an HTTPS origin without a path')
    parsed = urlsplit(value)
    try:
        port = parsed.port
    except ValueError:
        raise ValueError('Panel origin must be an HTTPS origin without a path') from None
    if (parsed.scheme != 'https' or not parsed.hostname or '@' in parsed.netloc
            or parsed.username is not None or parsed.password is not None
            or parsed.path or parsed.query or parsed.fragment
            or (port is not None and not 1 <= port <= 65535)):
        raise ValueError('Panel origin must be an HTTPS origin without a path')
    return value


def _read_mounted_regular_file(mount_src, rel_parts, filename, max_bytes=65536):
    """Read a regular file inside a container-writable mount without following symlinks."""
    if not filename or '/' in filename or '\\' in filename or filename in ('.', '..'):
        return None
    for part in rel_parts:
        if not part or '/' in part or '\\' in part or part in ('.', '..'):
            return None
    try:
        mount_root = mount_src.resolve(strict=True)
    except OSError:
        return None
    if not mount_root.is_dir():
        return None

    o_nofollow = getattr(os, 'O_NOFOLLOW', 0)
    o_directory = getattr(os, 'O_DIRECTORY', 0)
    if o_nofollow and os.open in os.supports_dir_fd:
        dir_fd = None
        file_fd = None
        try:
            dir_fd = os.open(str(mount_root), os.O_RDONLY | o_directory)
            for part in rel_parts:
                next_fd = os.open(part, os.O_RDONLY | o_directory | o_nofollow, dir_fd=dir_fd)
                os.close(dir_fd)
                dir_fd = next_fd
            file_fd = os.open(filename, os.O_RDONLY | o_nofollow, dir_fd=dir_fd)
            st = os.fstat(file_fd)
            if not stat.S_ISREG(st.st_mode) or st.st_size > max_bytes:
                return None
            with os.fdopen(file_fd, 'rb') as stream:
                file_fd = None
                raw = stream.read(max_bytes + 1)
            return raw if len(raw) <= max_bytes else None
        except OSError:
            return None
        finally:
            if file_fd is not None:
                try:
                    os.close(file_fd)
                except OSError:
                    pass
            if dir_fd is not None:
                try:
                    os.close(dir_fd)
                except OSError:
                    pass

    # Windows / platforms without dir_fd+O_NOFOLLOW: reject symlinks at every segment and verify containment.
    cur = mount_root
    try:
        for part in rel_parts:
            cur = cur / part
            if cur.is_symlink() or not cur.is_dir():
                return None
        target = cur / filename
        if target.is_symlink():
            return None
        resolved = target.resolve(strict=True)
        if mount_root not in resolved.parents:
            return None
        st = os.lstat(str(target))
        if not stat.S_ISREG(st.st_mode) or st.st_size > max_bytes:
            return None
        with open(target, 'rb') as stream:
            raw = stream.read(max_bytes + 1)
        return raw if len(raw) <= max_bytes else None
    except OSError:
        return None


def load_asset(full):
    """Return {etag, raw, gzip} for a file, re-reading only when mtime/size changed."""
    st = full.stat()
    key = str(full)
    with _asset_lock:
        hit = _asset_cache.get(key)
        if hit and hit['mtime_ns'] == st.st_mtime_ns and hit['size'] == st.st_size and hit.get('ino') == st.st_ino:
            return hit
    with open(full, 'rb') as stream:
        st = os.fstat(stream.fileno())
        raw = stream.read()
    entry = {'mtime_ns': st.st_mtime_ns, 'size': st.st_size, 'ino': st.st_ino,
             'etag': '"' + hashlib.sha256(raw).hexdigest()[:32] + '"', 'raw': raw, 'gzip': None}
    with _asset_lock:
        _asset_cache[key] = entry
    return entry


def accepts_gzip(header):
    if not header:
        return False
    explicit = wildcard = None
    for part in header.split(','):
        token, *params = part.strip().lower().split(';')
        token = token.strip()
        if token not in ('gzip', '*'): continue
        q = next((p.strip() for p in params if p.strip().startswith('q=')), None)
        try:
            value = 1 if q is None else float(q[2:] or 0)
        except ValueError:
            continue
        if not math.isfinite(value) or value < 0:
            continue
        if token == 'gzip': explicit = value
        elif wildcard is None: wildcard = value
    # RFC 9110: an explicit gzip entry wins over the * wildcard.
    return (wildcard or 0 if explicit is None else explicit) > 0


def matches_etag(header, etag):
    if not header:
        return False
    for value in header.split(','):
        candidate = value.strip()
        if candidate == '*' or (candidate[2:] if candidate.startswith('W/') else candidate) == etag:
            return True
    return False


class _BridgeAuthError(Exception):
    pass


class Console:
    def __init__(self, agent, persist, bridge_call=None):
        self.agent, self.persist = agent, persist
        self._bridge_call = bridge_call
        self.audit_file = agent.state_file.parent / 'panel-events.json'
        self.events = []
        try:
            loaded = json.loads(self.audit_file.read_text(encoding='utf-8'))
            if isinstance(loaded, list):
                self.events = loaded[-100:]
        except (OSError, ValueError):
            pass
        self.event_lock = threading.Lock()
        self.release_cache, self.release_lock = None, threading.Lock()
        self._bridge_cache = {}
        self._bridge_gen = {}
        self._bridge_epoch = 0
        self._bridge_lock = threading.Lock()
        self._http_pools = {}
        self._http_pool_lock = threading.Lock()
        self._pool_epoch = 0
        self._pool_addr_gen = {}
        self._pool_closed = False

    def audit(self, action, target, ok):
        with self.event_lock:
            self.events.append({'at': int(time.time()), 'action': action, 'target': target, 'ok': ok})
            self.events = self.events[-100:]
            self.persist(self.audit_file, self.events)

    def check_release(self, force=False):
        # Read-only: the fixed manifest URL from the host config; cached so the page cannot hammer GitHub.
        with self.release_lock:
            if not force and self.release_cache and time.monotonic() - self.release_cache[0] < 60:
                return {**self.release_cache[1], 'cached': True}
            self.release_cache = None
            manifest = self.agent.fetch(self.agent.cfg['manifest_url'], self.agent.cfg['image_repository'])
            result = {'latest': manifest['version'], 'checked_at': int(time.time()), 'cached': False,
                      'source': self.agent.release_source(), 'resolved_via': manifest.get('_resolution', 'configured_source')}
            self.release_cache = (time.monotonic(), result)
            return result

    def target(self, name):
        return next((t for t in self.agent.targets if t['name'] == name), None)

    def close(self):
        self._close_pool(None, close_forever=True)

    def __del__(self):
        try:
            self._close_pool(None, close_forever=True)
        except Exception:
            pass

    @staticmethod
    def _close_conn(conn):
        try:
            conn.close()
        except OSError:
            pass

    @staticmethod
    def _is_conn_alive(conn):
        sock = getattr(conn, 'sock', None)
        if sock is None:
            return False
        try:
            if hasattr(select, 'poll'):
                poller = select.poll()
                poller.register(sock, select.POLLIN | select.POLLERR | select.POLLHUP | select.POLLNVAL)
                return not poller.poll(0)
            readable, _, exceptional = select.select([sock], [], [sock], 0)
            return not readable and not exceptional
        except (OSError, ValueError):
            return False

    def _close_pool(self, addr=None, close_forever=False):
        with self._http_pool_lock:
            if close_forever:
                self._pool_closed = True
            if addr is None:
                self._pool_epoch += 1
                self._pool_addr_gen.clear()
                buckets = list(self._http_pools.values())
                self._http_pools.clear()
            else:
                self._pool_addr_gen[addr] = self._pool_addr_gen.get(addr, 0) + 1
                if len(self._pool_addr_gen) > 256:
                    self._pool_epoch += 1
                    self._pool_addr_gen.clear()
                bucket = self._http_pools.pop(addr, None)
                buckets = [bucket] if bucket else []
        for bucket in buckets:
            for conn, _ in bucket:
                self._close_conn(conn)

    def _borrow_conn(self, host, port, fresh=False):
        addr = (host, port)
        now = time.monotonic()
        stale = []
        picked = None
        with self._http_pool_lock:
            pool_epoch = self._pool_epoch
            addr_gen = self._pool_addr_gen.get(addr, 0)
            if not fresh and not self._pool_closed:
                bucket = self._http_pools.get(addr)
                while bucket:
                    conn, used_at = bucket.pop()
                    if now - used_at < _HTTP_POOL_IDLE_TTL and self._is_conn_alive(conn):
                        picked = conn
                        break
                    stale.append(conn)
                if bucket is not None and not bucket:
                    self._http_pools.pop(addr, None)
        for conn in stale:
            self._close_conn(conn)
        if picked is not None:
            return picked, True, pool_epoch, addr_gen
        return http.client.HTTPConnection(host, port, timeout=_BRIDGE_HTTP_TIMEOUT), False, pool_epoch, addr_gen

    def _return_conn(self, host, port, conn, pool_epoch=None, addr_gen=None):
        addr = (host, port)
        now = time.monotonic()
        if getattr(conn, 'sock', None) is None:
            self._close_conn(conn)
            return
        to_close = []
        with self._http_pool_lock:
            invalidated = (
                self._pool_closed
                or (pool_epoch is not None and pool_epoch != self._pool_epoch)
                or (addr_gen is not None and addr_gen != self._pool_addr_gen.get(addr, 0))
            )
            if invalidated:
                to_close.append(conn)
            else:
                bucket = self._http_pools.get(addr)
                alive = []
                if bucket:
                    for existing, used_at in bucket:
                        if now - used_at < _HTTP_POOL_IDLE_TTL and getattr(existing, 'sock', None) is not None:
                            alive.append((existing, used_at))
                        else:
                            to_close.append(existing)
                if len(alive) < _HTTP_POOL_MAX_PER_ENDPOINT:
                    alive.append((conn, now))
                    self._http_pools[addr] = alive
                else:
                    if alive:
                        self._http_pools[addr] = alive
                    else:
                        self._http_pools.pop(addr, None)
                    to_close.append(conn)
        for item in to_close:
            self._close_conn(item)

    def evict_bridge_cache(self, name=None):
        addr = None
        with self._bridge_lock:
            if name is None:
                self._bridge_epoch += 1
                self._bridge_cache.clear()
            else:
                self._bridge_gen[name] = self._bridge_gen.get(name, 0) + 1
                old = self._bridge_cache.pop(name, None)
                if old:
                    addr = (old['host'], old['port'])
        if name is None:
            self._close_pool(None)
        elif addr is not None:
            self._close_pool(addr)

    def _cached_endpoint(self, name):
        with self._bridge_lock:
            return self._bridge_cache.get(name)

    def _get_or_resolve_endpoint(self, target):
        name = target['name']
        with self._bridge_lock:
            hit = self._bridge_cache.get(name)
            if hit is not None:
                return hit
            epoch = self._bridge_epoch
            gen = self._bridge_gen.get(name, 0)
        endpoint = self.resolve_bridge_endpoint(target)
        with self._bridge_lock:
            if self._bridge_epoch == epoch and self._bridge_gen.get(name, 0) == gen and name not in self._bridge_cache:
                self._bridge_cache[name] = endpoint
            return self._bridge_cache.get(name, endpoint)

    def resolve_bridge_endpoint(self, target):
        try:
            cid = self.agent.compose(target, 'ps', '-q', 'bridge').strip()
        except Exception:
            raise ValueError('Bridge container is unavailable') from None
        if not re.fullmatch(r'[0-9a-f]{12,64}', cid):
            raise ValueError('Bridge container is not running')
        try:
            inspect_raw = self.agent.run(['docker', 'inspect', '--format', '{{json .}}', cid])
            info = json.loads(inspect_raw)
        except Exception:
            raise ValueError('Bridge container is unavailable') from None
        if isinstance(info, list):
            info = info[0] if info else {}
        if not isinstance(info, dict) or not (info.get('State') or {}).get('Running'):
            raise ValueError('Bridge container is not running')

        env = {}
        for item in (info.get('Config') or {}).get('Env') or []:
            if isinstance(item, str) and '=' in item:
                k, v = item.split('=', 1)
                env[k] = v
        mirasim_config = env.get('MIRASIM_CONFIG') or '/data/config.json'

        mount_src = None
        for mnt in info.get('Mounts') or []:
            if isinstance(mnt, dict) and mnt.get('Destination') == '/data' and mnt.get('Source'):
                mount_src = Path(mnt['Source'])
                break
        mount_rel_parts = None
        if mount_src is not None and isinstance(mirasim_config, str):
            try:
                rel = PurePosixPath(mirasim_config).parent.relative_to(PurePosixPath('/data'))
                if all(part not in ('..', '.', '') for part in rel.parts):
                    mount_rel_parts = rel.parts
            except ValueError:
                mount_rel_parts = None

        port = None
        if env.get('MIRASIM_LISTEN_PORT'):
            try:
                parsed_port = int(env['MIRASIM_LISTEN_PORT'])
                if 1 <= parsed_port <= 65535:
                    port = parsed_port
            except ValueError:
                port = None
        if port is None and mount_src is not None and mount_rel_parts is not None:
            raw_cfg = _read_mounted_regular_file(mount_src, mount_rel_parts, 'config.json', max_bytes=262144)
            if raw_cfg is not None:
                try:
                    cfg_data = json.loads(raw_cfg.decode('utf-8'))
                    cfg_port = (cfg_data.get('listen') or {}).get('port') if isinstance(cfg_data, dict) else None
                    if type(cfg_port) is int and 1 <= cfg_port <= 65535:
                        port = cfg_port
                except (UnicodeDecodeError, ValueError, AttributeError):
                    pass
        if port is None:
            port = 8787

        network_mode = (info.get('HostConfig') or {}).get('NetworkMode') or ''
        listen_host = env.get('MIRASIM_LISTEN_HOST') or ''
        net_settings = info.get('NetworkSettings') or {}
        if network_mode == 'host':
            host = listen_host if listen_host not in ('0.0.0.0', '::', '') else '127.0.0.1'
        else:
            published = None
            ports_map = net_settings.get('Ports') or {}
            bindings = ports_map.get(f'{port}/tcp') or []
            if isinstance(bindings, list):
                for binding in bindings:
                    if isinstance(binding, dict) and binding.get('HostIp') == '127.0.0.1' and binding.get('HostPort'):
                        try:
                            hp = int(binding['HostPort'])
                            if 1 <= hp <= 65535:
                                published = ('127.0.0.1', hp)
                                break
                        except ValueError:
                            pass
            if published:
                host, port = published
            else:
                networks = net_settings.get('Networks') or {}
                host = None
                if isinstance(networks.get('upstream'), dict) and networks['upstream'].get('IPAddress'):
                    host = networks['upstream']['IPAddress']
                if not host:
                    for net_name, net_info in networks.items():
                        if 'upstream' in net_name and isinstance(net_info, dict) and net_info.get('IPAddress'):
                            host = net_info['IPAddress']
                            break
                if not host:
                    for net_info in networks.values():
                        if isinstance(net_info, dict) and net_info.get('IPAddress'):
                            host = net_info['IPAddress']
                            break
                if not host:
                    raise ValueError('Bridge container network address unavailable')

        panel_key = None
        if mount_src is not None and mount_rel_parts is not None:
            raw_key = _read_mounted_regular_file(mount_src, mount_rel_parts, '.panel-key', max_bytes=256)
            if raw_key is not None:
                try:
                    candidate = raw_key.decode('utf-8').strip()
                    if _PANEL_KEY_RE.fullmatch(candidate):
                        panel_key = candidate
                except UnicodeDecodeError:
                    pass
        if not panel_key:
            node_script = (
                "const fs=require('fs'),p=require('path'),c=require('crypto');"
                "const f=process.env.MIRASIM_CONFIG||'/data/config.json';"
                "const k=path.join(path.dirname(f),'.panel-key');"
                "try{fs.writeFileSync(k,c.randomBytes(32).toString('hex')+'\\n',{flag:'wx',mode:0o600})}"
                "catch(e){if(e.code!=='EEXIST')throw e}"
                "console.log(fs.readFileSync(k,'utf8').trim())"
            )
            try:
                candidate = self.agent.compose(target, 'exec', '-T', 'bridge', 'node', '-e', node_script, timeout=15).strip()
            except Exception:
                raise ValueError('Bridge panel key unavailable') from None
            if _PANEL_KEY_RE.fullmatch(candidate):
                panel_key = candidate
        if not panel_key:
            raise ValueError('Bridge panel key unavailable')
        return {'host': host, 'port': port, 'panel_key': panel_key, 'ops': None, 'read_ops': None, 'ops_probed': False}

    @staticmethod
    def _read_bridge_response(res, limit=MAX_BRIDGE_RESPONSE_BYTES):
        if res.length is not None and res.length > limit:
            raise ValueError('Bridge response too large')
        chunks = []
        total = 0
        while True:
            chunk = res.read(min(65536, limit + 1 - total))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
            if total > limit:
                raise ValueError('Bridge response too large')
        raw = b''.join(chunks)
        if not res.isclosed() or (res.length is not None and res.length > 0):
            raise http.client.IncompleteRead(raw, res.length)
        return raw

    def _post_bridge(self, endpoint, operation, data):
        body = json.dumps(data).encode('utf-8')
        host, port = endpoint['host'], endpoint['port']
        headers = {
            'Content-Type': 'application/json',
            'X-Panel-Key': endpoint['panel_key'],
            'Content-Length': str(len(body)),
            'Connection': 'keep-alive',
        }
        for attempt in range(2):
            conn, reused, pool_epoch, addr_gen = self._borrow_conn(host, port, fresh=attempt > 0)
            keep = False
            try:
                conn.request('POST', '/__panel/' + operation, body=body, headers=headers)
                res = conn.getresponse()
                raw = self._read_bridge_response(res)
                keep = (not res.will_close) and res.isclosed() and (getattr(conn, 'sock', None) is not None)
                return res.status, raw
            except _REUSED_CONN_ERRORS:
                keep = False
                if reused and attempt == 0:
                    continue
                raise
            finally:
                if keep:
                    self._return_conn(host, port, conn, pool_epoch=pool_epoch, addr_gen=addr_gen)
                else:
                    self._close_conn(conn)

    def _fetch_ops(self, endpoint):
        status, raw = self._post_bridge(endpoint, '_ops', {})
        if status == 403:
            raise _BridgeAuthError()
        if status == 200:
            try:
                parsed = json.loads(raw.decode('utf-8'))
            except (UnicodeDecodeError, ValueError):
                return None, None
            if isinstance(parsed, dict) and isinstance(parsed.get('operations'), list):
                ops = {x for x in parsed['operations'] if isinstance(x, str)}
                read_ops = {x for x in parsed.get('read_operations', []) if isinstance(x, str)}
                return ops, read_ops
        return None, None

    def bridge(self, target, operation, data=None):
        if target is None:
            raise ValueError('Unknown target')
        payload = {} if data is None else data
        if self._bridge_call is not None:
            return self._bridge_call(target, operation, payload)
        name = target['name']
        for attempt in range(2):
            endpoint = self._get_or_resolve_endpoint(target)
            try:
                with self._bridge_lock:
                    ops_probed = endpoint.get('ops_probed')
                    ops = endpoint.get('ops')
                if not ops_probed:
                    ops, read_ops = self._fetch_ops(endpoint)
                    with self._bridge_lock:
                        cached = self._bridge_cache.get(name)
                        if cached is endpoint:
                            cached['ops'] = ops
                            cached['read_ops'] = read_ops
                            cached['ops_probed'] = True
                if ops is not None and operation not in ops and operation not in HOST_INTERNAL_OPS:
                    raise ValueError('Unknown operation')
                status, raw = self._post_bridge(endpoint, operation, payload)
            except _BridgeAuthError:
                self.evict_bridge_cache(name)
                if attempt == 0:
                    continue
                raise ValueError('Bridge panel key rejected') from None
            except (TimeoutError, socket.timeout):
                self.evict_bridge_cache(name)
                raise ValueError('Bridge request failed; check login code, account status or upgrade the bridge') from None
            except (OSError, http.client.HTTPException):
                self.evict_bridge_cache(name)
                if attempt == 0:
                    continue
                raise ValueError('Bridge request failed; check login code, account status or upgrade the bridge') from None
            if status == 403:
                self.evict_bridge_cache(name)
                if attempt == 0:
                    continue
                raise ValueError('Bridge panel key rejected')
            try:
                parsed = json.loads(raw.decode('utf-8'))
            except (UnicodeDecodeError, ValueError):
                raise ValueError('Bridge request failed; check login code, account status or upgrade the bridge') from None
            if status == 200:
                return parsed
            if status == 400:
                error = parsed.get('error') if isinstance(parsed, dict) else None
                if isinstance(error, str) and 0 < len(error) <= 240:
                    raise ValueError(error)
            raise ValueError('Bridge request failed; check login code, account status or upgrade the bridge')

    def topology(self):
        main = self.target('main')
        resolved = json.loads(self.agent.compose(main, 'config', '--format', 'json'))
        service = resolved['services']['bridge']
        if service.get('image') != 'mirasim-bridge:local':
            raise ValueError('Use the standard bridge image')
        if service.get('network_mode') == 'host':
            return resolved, None
        network = resolved.get('networks', {}).get('upstream', {}).get('name')
        if not network:
            raise ValueError('Unsupported network topology')
        return resolved, network

    def login_options(self, data, allow_renew=False):
        profile = data.get('profile', '')
        renew = data.get('renew')
        if renew is not None and type(renew) is not bool:
            raise ValueError('Invalid renew flag')
        if renew is True:
            if not allow_renew:
                raise ValueError('Renew is only supported for login/start')
            if not isinstance(profile, str) or (profile != 'main' and not _PROFILE_RE.fullmatch(profile)):
                raise ValueError('Invalid profile name')
            stripped = {k: v for k, v in data.items() if k not in ('port', 'public_base_url', 'account_name', 'group_id', 'hosted')}
            return {**stripped, 'profile': profile, 'renew': True}
        if not isinstance(profile, str) or not _PROFILE_RE.fullmatch(profile) or profile == 'main':
            raise ValueError('Invalid profile name')
        if self.target(profile):
            raise ValueError('Profile target already exists')
        hosted = data.get('hosted')
        if hosted is not None and type(hosted) is not bool:
            raise ValueError('Invalid hosted flag')
        clean = {k: v for k, v in data.items() if k != 'renew'}
        if hosted is True:
            # Hosted in the main bridge process: same base_url, told apart by its own secret.
            return {**{k: v for k, v in clean.items() if k not in ('port', 'public_base_url')}, 'profile': profile, 'hosted': True}
        _, network = self.topology()
        port = 8787 if network else clean.get('port')
        if type(port) is not int or not 1024 <= port <= 65535:
            raise ValueError('Choose an unused host port from 1024 to 65535')
        host = 'mirasim-' + profile if network else '127.0.0.1'
        return {**clean, 'profile': profile, 'hosted': False, 'port': port, 'public_base_url': f'http://{host}:{port}'}

    def attach(self, profile):
        if not isinstance(profile, str) or not _PROFILE_RE.fullmatch(profile) or profile == 'main':
            raise ValueError('Invalid profile name')
        if not self.agent.cfg.get('_config_file'):
            raise ValueError('Host config file is required')
        # Profile must be a saved credential/config, not data supplied by a browser.
        info = self.bridge(self.target('main'), 'profile/info', {'profile': profile})
        if not isinstance(info, dict) or 'port' not in info or 'public_base_url' not in info:
            raise ValueError('Invalid profile metadata')
        if self.target(profile):
            raise ValueError('Profile already managed; use Start')
        expected = self.login_options({'profile': profile, 'port': info['port']})
        if info['public_base_url'] != expected['public_base_url']:
            raise ValueError('Saved profile topology does not match this host')
        resolved, network = self.topology()
        volumes = resolved['services']['bridge'].get('volumes', [])
        mount = next((v for v in volumes if isinstance(v, dict) and v.get('target') == '/data' and v.get('type') == 'volume'), None)
        if not mount:
            raise ValueError('Profile activation requires the standard named data volume')
        volume = resolved['volumes'][mount['source']]['name']
        name = 'panel-profile-' + profile + '.json'
        file = self.agent.project / name
        cfgpath = '/data/profiles/' + profile + '/config.json'
        service = {'image': 'mirasim-bridge:local', 'user': '1000:1000', 'init': True, 'read_only': True,
                   'cap_drop': ['ALL'], 'security_opt': ['no-new-privileges:true'], 'restart': 'unless-stopped',
                   'stop_grace_period': '180s', 'environment': {'MIRASIM_CONFIG': cfgpath},
                   'command': ['serve', '--config', cfgpath], 'volumes': ['data:/data'],
                   'logging': {'driver': 'json-file', 'options': {'max-size': '10m', 'max-file': '3'}}}
        config = {'name': 'mirasim-profile-' + profile, 'services': {'bridge': service},
                  'volumes': {'data': {'external': True, 'name': volume}}}
        if network:
            service['networks'] = {'upstream': {'aliases': ['mirasim-' + profile]}, 'egress': {}}
            config['networks'] = {'upstream': {'external': True, 'name': network}, 'egress': {}}
        else:
            service['network_mode'] = 'host'
            try:
                with socket.socket() as sock:
                    sock.bind(('127.0.0.1', info['port']))
            except OSError:
                raise ValueError('Host port is already in use') from None
        created_file = False
        if file.exists():
            if json.loads(file.read_text(encoding='utf-8')) != config:
                raise ValueError('Generated Compose filename already exists with different content')
        else:
            self.persist(file, config)
            created_file = True
        target = {'name': profile, 'compose_file': name}
        try:
            self.agent.compose(target, 'config', '--quiet')
        except Exception:
            if created_file:
                try:
                    file.unlink()
                except OSError:
                    pass
            raise
        next_cfg = {**self.agent.cfg, 'targets': [*self.agent.targets, target]}
        self.persist(Path(self.agent.cfg['_config_file']), {k: v for k, v in next_cfg.items() if not k.startswith('_')})
        self.agent.cfg.update(next_cfg)
        self.agent.targets = next_cfg['targets']
        self.evict_bridge_cache(profile)
        self.agent.compose(target, 'up', '-d', '--no-build', '--pull', 'never', 'bridge')
        return {'started': True, 'target': profile, 'message': 'Container started; verify scheduling in Accounts'}

    def call(self, body):
        op, name, data = body.get('operation'), body.get('target', 'main'), body.get('data', {})
        if not isinstance(data, dict) or not isinstance(name, str) or not isinstance(op, str):
            raise ValueError('Invalid request')
        if op == 'targets':
            return [{'name': t['name']} for t in self.agent.targets]
        if op == 'deployment':
            return self.agent.status()
        if op == 'events':
            with self.event_lock:
                return list(self.events[-50:])
        if op == 'release/check':
            try:
                if type(data.get('force', False)) is not bool:
                    raise ValueError('Invalid force flag')
                return self.check_release(force=data.get('force', False))
            except Exception:
                raise ValueError('Release manifest unavailable') from None
        if op == 'release/follow-latest':
            if data != {'confirm': True} or not self.agent.cfg.get('_config_file'):
                raise ValueError('Explicit confirmation and an installed host config are required')
            if not self.agent.lock.acquire(blocking=False):
                raise ValueError('Wait for the current management operation')
            try:
                with self.release_lock:
                    url = self.agent.latest_manifest_url()
                    file = Path(self.agent.cfg['_config_file'])
                    stored = json.loads(file.read_text(encoding='utf-8'))
                    if stored.get('manifest_url') != self.agent.cfg['manifest_url']:
                        raise ValueError('Release source changed on disk; restart the host service first')
                    self.persist(file, {**stored, 'manifest_url': url})
                    self.agent.cfg['manifest_url'] = url
                    self.release_cache = None
                self.audit(op, 'all', True)
                return {'source': self.agent.release_source()}
            finally:
                self.agent.lock.release()
        if op in ('deploy', 'rollback'):
            accepted = self.agent.start(recover=op == 'rollback')
            if accepted:
                self.evict_bridge_cache()
            # Acceptance is not completion; the durable deployment journal owns the result.
            self.audit(op + '/requested', 'all', accepted)
            return {'accepted': accepted, **self.agent.status()}
        if op not in ('start', 'stop', 'attach'):
            if op in HOST_INTERNAL_OPS or not OP_RE.fullmatch(op) or '..' in op or '//' in op or op.endswith('/'):
                raise ValueError('Unknown operation')
            if op in ('account/import', 'profiles') and name != 'main':
                raise ValueError('Add profiles through the main account')
            if op == 'login/start' and data.get('renew') is not True and name != 'main':
                raise ValueError('Add profiles through the main account')
            target = self.target(name)
            if target is None:
                raise ValueError('Unknown target')
            cached = self._cached_endpoint(name)
            if cached and cached.get('ops') is not None and op not in cached['ops']:
                raise ValueError('Unknown operation')
            read_ops = cached['read_ops'] if (cached and cached.get('read_ops') is not None) else FALLBACK_READ_OPS
        else:
            read_ops = FALLBACK_READ_OPS
        readonly = op in read_ops or (op in ('codex', 'window-keeper') and data.get('enabled') is None)
        # Refreshes do not change host topology: they must not compete with OAuth
        # completion for the deployment mutex. Mutations remain serialized.
        acquired = False
        if not readonly:
            acquired = self.agent.lock.acquire(blocking=False)
            if not acquired:
                raise ValueError('正在执行升级或账号修改，请稍后重试；已提交的登录回调不会因此被清除')
        try:
            if self.agent.state.get('phase') == 'rollback_failed' and not readonly:
                raise ValueError('Recover the failed rollback first')
            if op == 'attach':
                result = self.attach(data.get('profile'))
            elif op in ('start', 'stop'):
                target = self.target(name)
                if not target:
                    raise ValueError('Unknown target')
                self.evict_bridge_cache(name)
                if op == 'start':
                    self.agent.compose(target, 'up', '-d', '--no-build', '--pull', 'never', 'bridge')
                else:
                    self.agent.compose(target, 'stop', 'bridge', timeout=210)
                result = {'completed': True}
            else:
                if op in ('login/start', 'account/import'):
                    data = self.login_options(data, allow_renew=op == 'login/start')
                result = self.bridge(self.target(name), op, data)
            if not readonly or op in {'account/access', 'account/check'}:
                self.audit(op, name, True)
            return result
        except Exception:
            try:
                self.audit(op, name, False)
            except OSError:
                pass
            raise
        finally:
            if acquired:
                self.agent.lock.release()


def handler(agent, token, fallback, persist, bridge_call=None):
    panel = agent.cfg['panel']
    origin = _validate_https_origin(panel.get('origin'))
    console = Console(agent, persist, bridge_call=bridge_call)
    failures, auth_lock = [], threading.Lock()

    class Handler(fallback):
        def panel_reply(self, code, data):
            self.reply(code, data)

        def do_GET(self):
            route = '/panel' if self.path == '/' else self.path
            if route not in ASSETS:
                # Unknown panel paths are ours to answer: never hand them to the deployment API.
                if route.startswith('/panel/') or route.startswith('/panel?'):
                    return self.not_found()
                return super().do_GET()
            file, mime = ASSETS[route]
            full = asset_web_dir() / file
            try:
                entry = load_asset(full)
            except OSError:
                self.warn_missing(file)
                return self.not_found()
            if file == 'index.html':
                # The shell names the asset URLs; browsers must never cache it, while
                # the host reuses the stat-cached bytes in memory.
                with _asset_lock:
                    raw = entry.get('host_raw')
                    if raw is None:
                        raw = entry['raw'].replace(b'data-mode="bridge"', b'data-mode="host"')
                        entry['host_raw'] = raw
                headers = {'Content-Type': mime + '; charset=utf-8', 'Content-Length': str(len(raw)), 'Cache-Control': 'no-store', **SECURITY_HEADERS}
                self.send_response(200)
                for key, value in headers.items(): self.send_header(key, value)
                self.end_headers()
                return self.wfile.write(raw)
            # Text assets are compressed for clients that accept it, so the response varies on that header.
            compressible = mime.startswith('text/')
            headers = {'Content-Type': (mime if mime.startswith('image/') else mime + '; charset=utf-8'),
                       'Cache-Control': 'no-cache', 'ETag': entry['etag'], **SECURITY_HEADERS}
            if compressible:
                headers['Vary'] = 'Accept-Encoding'
            if matches_etag(self.headers.get('If-None-Match'), entry['etag']):
                self.send_response(304)
                for key, value in headers.items():
                    if key != 'Content-Type': self.send_header(key, value)
                self.end_headers()
                return
            body = entry['raw']
            if compressible and accepts_gzip(self.headers.get('Accept-Encoding')):
                with _asset_lock:
                    if entry['gzip'] is None:
                        packed = gzip.compress(entry['raw'], compresslevel=6, mtime=0)
                        entry['gzip'] = packed if len(packed) < len(entry['raw']) else b''
                    packed = entry['gzip']
                if packed:
                    headers['Content-Encoding'] = 'gzip'
                    body = packed
            headers['Content-Length'] = str(len(body))
            self.send_response(200)
            for key, value in headers.items(): self.send_header(key, value)
            self.end_headers()
            self.wfile.write(body)

        def not_found(self):
            self.send_response(404)
            self.send_header('Content-Length', '0')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.end_headers()

        def warn_missing(self, file):
            with _asset_lock:
                if file in _missing_reported:
                    return
                _missing_reported.add(file)
            print(f'[panel] WARN missing web asset: {file}', file=sys.stderr)

        def do_POST(self):
            if self.path != '/panel/api':
                return super().do_POST()
            origins = self.headers.get_all('Origin', [])
            content_types = self.headers.get_all('Content-Type', [])
            if (origins != [origin]
                    or len(content_types) != 1
                    or content_types[0].split(';', 1)[0].strip().lower() != 'application/json'):
                self.discard_body()
                return self.panel_reply(403, {'error': 'Origin or content type rejected'})
            auth_error = None
            with auth_lock:
                now = time.monotonic()
                failures[:] = [t for t in failures if now - t < 60]
                if len(failures) >= 20:
                    auth_error = (429, 'Too many login attempts; wait one minute')
                else:
                    keys = self.headers.get_all('X-Panel-Key', [])
                    if len(keys) != 1 or not hmac.compare_digest(keys[0].encode('utf-8'), token.encode('utf-8')):
                        failures.append(now)
                        auth_error = (401, 'Invalid panel key')
            if auth_error is not None:
                self.discard_body()
                return self.panel_reply(auth_error[0], {'error': auth_error[1]})
            body_read = False
            try:
                lengths = self.headers.get_all('Content-Length', [])
                if self.headers.get_all('Transfer-Encoding', []) or len(lengths) != 1:
                    raise ValueError('Invalid request size')
                cl_str = lengths[0].strip()
                if not cl_str.isascii() or not cl_str.isdigit():
                    raise ValueError('Invalid request size')
                size = int(cl_str)
                if not 0 <= size <= 160000:
                    raise ValueError('Invalid request size')
                raw = self.rfile.read(size)
                if len(raw) != size:
                    raise ValueError('Incomplete request')
                body_read = True
                try:
                    data = json.loads(raw.decode('utf-8'))
                except (UnicodeDecodeError, ValueError):
                    raise ValueError('Invalid JSON request') from None
                if not isinstance(data, dict) or set(data) - {'operation', 'target', 'data'}:
                    raise ValueError('Invalid request fields')
                self.panel_reply(200, console.call(data))
            except Exception as err:
                if not body_read:
                    self.discard_body()
                # Bridge operations return deliberately short public errors. Do
                # not hide useful validation feedback (for example an invalid
                # profile name), but never reflect paths, tokens or subprocess
                # output from the host into the browser.
                fallback_msg = '操作未完成：检查验证码/参数、账号是否运行，或稍后重试。升级时请等待完成。'
                if isinstance(err, ValueError):
                    message = str(err).strip()
                    blocked = ('token', 'secret', 'authorization', 'bearer', 'api_key', 'x-api-key',
                               'x-panel-key', '.panel-key', 'panel.key', 'api.key', 'private key',
                               '-----begin', 'password', 'cookie', 'hmac', '/data', '\\', '/etc/',
                               '/opt/', '/var/', '/home/', '/root/', '/proc/', 'setting.json',
                               'config.json', '\n', '\r')
                    if not message or len(message) > 240 or any(part in message.lower() for part in blocked):
                        message = fallback_msg
                else:
                    message = fallback_msg
                self.panel_reply(400, {'error': message})
    Handler.console = console
    return Handler
