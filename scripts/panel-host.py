"""Authenticated host console. Fixed operations only, never a general Docker API."""
import gzip
import hashlib
import hmac
import http.client
import json
import re
import secrets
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
            return {route: tuple(spec) for route, spec in data['panel_assets'].items()}
    # First upgrade hop from a pre-manifest host agent (<= v0.11.0) installs
    # deploy-agent.py, panel-host.py and web/* before manifest.json exists on disk.
    # Discover web/* with a strict extension allowlist so the service restarts cleanly.
    assets = {'/panel': ('index.html', 'text/html'), '/panel/': ('index.html', 'text/html')}
    web_dir = here / 'web' if (here / 'web').is_dir() else here.parent / 'web'
    if web_dir.is_dir():
        for entry in sorted(web_dir.iterdir()):
            if not entry.is_file() or not _ASSET_NAME_RE.fullmatch(entry.name):
                continue
            mime = _FALLBACK_ASSET_MIMES.get(entry.suffix.lower())
            if not mime or entry.name == 'index.html':
                continue
            assets['/panel/' + entry.name] = (entry.name, mime)
    return assets


ASSETS = _load_assets()
SECURITY_HEADERS = {'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
                    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'"}
HOST_OPERATIONS = {'targets', 'deployment', 'events', 'release/check', 'release/follow-latest',
                   'deploy', 'rollback', 'start', 'stop', 'attach'}
HOST_INTERNAL_OPS = {'profile/info'}
# Used only before a target's bridge has been contacted or when an older bridge lacks /__panel/_ops.
FALLBACK_READ_OPS = {'status', 'summary', 'models', 'profiles', 'groups', 'accounts', 'logs',
                     'login/status', 'account/access', 'account/check', 'account/check/status',
                     'membership/refresh', 'usage', 'reauth', 'space-credit', 'space-members',
                     'space-backend'}
OP_RE = re.compile(r'[a-z][a-z0-9/-]{0,63}')
MAX_BRIDGE_RESPONSE_BYTES = 2 * 1024 * 1024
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


def load_asset(full):
    """Return {etag, raw, gzip} for a file, re-reading only when mtime/size changed."""
    st = full.stat()
    key = str(full)
    with _asset_lock:
        hit = _asset_cache.get(key)
        if hit and hit['mtime_ns'] == st.st_mtime_ns and hit['size'] == st.st_size:
            return hit
    raw = full.read_bytes()
    entry = {'mtime_ns': st.st_mtime_ns, 'size': st.st_size,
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
        if token not in ('gzip', '*'): continue
        q = next((p.strip() for p in params if p.strip().startswith('q=')), None)
        try:
            value = 1 if q is None else float(q[2:] or 0)
        except ValueError:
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
            self.events = json.loads(self.audit_file.read_text())[-100:]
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
        self._close_pool(None)

    def __del__(self):
        try:
            self._close_pool(None)
        except Exception:
            pass

    def _close_pool(self, addr=None):
        with self._http_pool_lock:
            if addr is None:
                buckets = list(self._http_pools.values())
                self._http_pools.clear()
            else:
                bucket = self._http_pools.pop(addr, None)
                buckets = [bucket] if bucket else []
        for bucket in buckets:
            for conn, _ in bucket:
                try:
                    conn.close()
                except OSError:
                    pass

    def _borrow_conn(self, host, port):
        addr = (host, port)
        now = time.monotonic()
        stale = []
        picked = None
        with self._http_pool_lock:
            bucket = self._http_pools.get(addr)
            while bucket:
                conn, used_at = bucket.pop()
                if now - used_at < _HTTP_POOL_IDLE_TTL and conn.sock is not None:
                    picked = conn
                    break
                stale.append(conn)
            if bucket is not None and not bucket:
                self._http_pools.pop(addr, None)
        for conn in stale:
            try:
                conn.close()
            except OSError:
                pass
        if picked is not None:
            return picked, True
        return http.client.HTTPConnection(host, port, timeout=55), False

    def _return_conn(self, host, port, conn):
        addr = (host, port)
        now = time.monotonic()
        discard = False
        with self._http_pool_lock:
            bucket = self._http_pools.setdefault(addr, [])
            if len(bucket) < _HTTP_POOL_MAX_PER_ENDPOINT:
                bucket.append((conn, now))
            else:
                discard = True
        if discard:
            try:
                conn.close()
            except OSError:
                pass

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
        if not cid or '\n' in cid:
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
        host_cfg_dir = None
        if mount_src is not None:
            try:
                rel = PurePosixPath(mirasim_config).parent.relative_to(PurePosixPath('/data'))
                host_cfg_dir = mount_src.joinpath(*rel.parts) if rel.parts else mount_src
            except ValueError:
                host_cfg_dir = None

        port = None
        if env.get('MIRASIM_LISTEN_PORT'):
            try:
                parsed_port = int(env['MIRASIM_LISTEN_PORT'])
                if 1 <= parsed_port <= 65535:
                    port = parsed_port
            except ValueError:
                port = None
        if port is None and host_cfg_dir is not None:
            try:
                cfg_data = json.loads((host_cfg_dir / 'config.json').read_text(encoding='utf-8'))
                cfg_port = (cfg_data.get('listen') or {}).get('port')
                if isinstance(cfg_port, int) and 1 <= cfg_port <= 65535:
                    port = cfg_port
            except (OSError, ValueError, AttributeError):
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
                            published = ('127.0.0.1', int(binding['HostPort']))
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
        if host_cfg_dir is not None:
            try:
                candidate = (host_cfg_dir / '.panel-key').read_text(encoding='utf-8').strip()
                if candidate:
                    panel_key = candidate
            except OSError:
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
                panel_key = self.agent.compose(target, 'exec', '-T', 'bridge', 'node', '-e', node_script, timeout=15).strip()
            except Exception:
                raise ValueError('Bridge panel key unavailable') from None
        if not panel_key:
            raise ValueError('Bridge panel key unavailable')
        return {'host': host, 'port': port, 'panel_key': panel_key, 'ops': None, 'read_ops': None, 'ops_probed': False}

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
            conn, reused = self._borrow_conn(host, port)
            keep = False
            try:
                conn.request('POST', '/__panel/' + operation, body=body, headers=headers)
                res = conn.getresponse()
                raw = res.read(MAX_BRIDGE_RESPONSE_BYTES + 1)
                if len(raw) > MAX_BRIDGE_RESPONSE_BYTES:
                    raise ValueError('Bridge response too large')
                keep = not res.will_close
                return res.status, raw
            except _REUSED_CONN_ERRORS:
                keep = False
                if reused and attempt == 0:
                    continue
                raise
            finally:
                if keep:
                    self._return_conn(host, port, conn)
                else:
                    try:
                        conn.close()
                    except OSError:
                        pass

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
                if not endpoint.get('ops_probed'):
                    ops, read_ops = self._fetch_ops(endpoint)
                    with self._bridge_lock:
                        cached = self._bridge_cache.get(name)
                        if cached is endpoint:
                            cached['ops'] = ops
                            cached['read_ops'] = read_ops
                            cached['ops_probed'] = True
                if endpoint.get('ops') is not None and operation not in endpoint['ops'] and operation not in HOST_INTERNAL_OPS:
                    raise ValueError('Unknown operation')
                status, raw = self._post_bridge(endpoint, operation, payload)
            except _BridgeAuthError:
                self.evict_bridge_cache(name)
                if attempt == 0:
                    continue
                raise ValueError('Bridge panel key rejected') from None
            except TimeoutError:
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

    def login_options(self, data):
        import re
        profile = data.get('profile', '')
        if not isinstance(profile, str) or not re.fullmatch(r'[a-z][a-z0-9_-]{0,39}', profile) or profile == 'main':
            raise ValueError('Invalid profile name')
        if self.target(profile):
            raise ValueError('Profile target already exists')
        if data.get('hosted') is True:
            # Hosted in the main bridge process: same base_url, told apart by its own secret.
            return {**{k: v for k, v in data.items() if k not in ('port', 'public_base_url')}, 'profile': profile, 'hosted': True}
        _, network = self.topology()
        port = 8787 if network else data.get('port')
        if type(port) is not int or not 1024 <= port <= 65535:
            raise ValueError('Choose an unused host port from 1024 to 65535')
        host = 'mirasim-' + profile if network else '127.0.0.1'
        return {**data, 'profile': profile, 'port': port, 'public_base_url': f'http://{host}:{port}'}

    def attach(self, profile):
        # Profile must be a saved credential/config, not data supplied by a browser.
        info = self.bridge(self.target('main'), 'profile/info', {'profile': profile})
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
            import socket
            with socket.socket() as sock:
                sock.bind(('127.0.0.1', info['port']))
        if file.exists():
            if json.loads(file.read_text()) != config:
                raise ValueError('Generated Compose filename already exists with different content')
        else:
            self.persist(file, config)
        target = {'name': profile, 'compose_file': name}
        self.agent.compose(target, 'config', '--quiet')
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
            return self.events[-50:]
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
                    stored = json.loads(file.read_text())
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
            if op in ('login/start', 'login/complete', 'login/status', 'login/cancel', 'account/import', 'profiles') and name != 'main':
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
                    data = self.login_options(data)
                result = self.bridge(self.target(name), op, data)
            if not readonly or op in {'account/access', 'account/check'}:
                self.audit(op, name, True)
            return result
        except Exception:
            self.audit(op, name, False)
            raise
        finally:
            if acquired:
                self.agent.lock.release()


def handler(agent, token, fallback, persist, bridge_call=None):
    panel = agent.cfg['panel']
    origin = panel['origin']
    parsed = urlsplit(origin)
    if parsed.scheme != 'https' or not parsed.netloc or parsed.path or parsed.query or parsed.fragment or parsed.username:
        raise ValueError('Panel origin must be an HTTPS origin without a path')
    console = Console(agent, persist, bridge_call=bridge_call)
    failures, auth_lock = [], threading.Lock()

    class Handler(fallback):
        def panel_reply(self, code, data):
            self.reply(code, data)

        def do_GET(self):
            route = '/panel' if self.path == '/' else self.path
            if route not in ASSETS:
                # Unknown panel paths are ours to answer: never hand them to the deployment API.
                if route.startswith('/panel/'):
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
            if file in _missing_reported: return
            _missing_reported.add(file)
            print(f'[panel] WARN missing web asset: {file}', file=sys.stderr)

        def do_POST(self):
            if self.path != '/panel/api':
                return super().do_POST()
            if self.headers.get('Origin') != origin or self.headers.get('Content-Type', '').split(';')[0] != 'application/json':
                self.discard_body()
                return self.panel_reply(403, {'error': 'Origin or content type rejected'})
            with auth_lock:
                failures[:] = [t for t in failures if time.monotonic() - t < 60]
                if len(failures) >= 20:
                    self.discard_body()
                    return self.panel_reply(429, {'error': 'Too many login attempts; wait one minute'})
                key = self.headers.get('X-Panel-Key', '')
                if len(self.headers.get_all('X-Panel-Key', [])) != 1 or not hmac.compare_digest(key.encode(), token.encode()):
                    failures.append(time.monotonic())
                    self.discard_body()
                    return self.panel_reply(401, {'error': 'Invalid panel key'})
            try:
                lengths = self.headers.get_all('Content-Length', [])
                size = int(lengths[0]) if len(lengths) == 1 else -1
                if self.headers.get('Transfer-Encoding') or not 0 <= size <= 160000:
                    raise ValueError('Invalid request size')
                raw = self.rfile.read(size)
                if len(raw) != size:
                    raise ValueError('Incomplete request')
                data = json.loads(raw)
                if not isinstance(data, dict) or set(data) - {'operation', 'target', 'data'}:
                    raise ValueError('Invalid request fields')
                self.panel_reply(200, console.call(data))
            except Exception as err:
                # Bridge operations return deliberately short public errors. Do
                # not hide useful validation feedback (for example an invalid
                # profile name), but never reflect paths, tokens or subprocess
                # output from the host into the browser.
                message = str(err).strip()
                blocked = ('token', 'secret', 'authorization', '/data', '\\', '/etc/', 'setting.json')
                if not message or len(message) > 240 or any(part in message.lower() for part in blocked):
                    message = '操作未完成：检查验证码/参数、账号是否运行，或稍后重试。升级时请等待完成。'
                self.panel_reply(400, {'error': message})
    return Handler
