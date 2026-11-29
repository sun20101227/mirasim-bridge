"""Authenticated host console. Fixed operations only, never a general Docker API."""
import gzip
import hashlib
import hmac
import json
import secrets
import subprocess
import sys
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit

ASSETS = {'/panel': ('index.html', 'text/html'), '/panel/': ('index.html', 'text/html'),
          '/panel/app.js': ('app.js', 'text/javascript'), '/panel/style.css': ('style.css', 'text/css'),
          '/panel/tokens.css': ('tokens.css', 'text/css'), '/panel/modal.js': ('modal.js', 'text/javascript'),
          '/panel/undo.js': ('undo.js', 'text/javascript'), '/panel/icon.png': ('icon.png', 'image/png')}
SECURITY_HEADERS = {'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
                    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'"}
OPERATIONS = {'status', 'summary', 'models', 'model', 'models/family', 'settings', 'test', 'profiles', 'groups', 'login/start', 'login/complete', 'login/status', 'login/cancel',
              'accounts', 'account/host', 'account/unhost', 'account/pause', 'account/resume', 'account/access', 'account/check', 'account/check/status', 'membership/refresh', 'window-keeper', 'window-keeper/check', 'codex', 'logs', 'usage', 'usage/pricing', 'account/import',
              'reauth', 'space-credit', 'space-pool', 'space-members', 'space-delete',
              'space-transfer', 'space-backend'}
READ_OPERATIONS = {'status', 'summary', 'models', 'profiles', 'groups', 'accounts', 'logs', 'login/status', 'account/access', 'account/check', 'account/check/status', 'membership/refresh', 'usage',
                   'reauth', 'space-credit', 'space-members', 'space-backend'}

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


def command_input(args, data, timeout=55):
    try:
        p = subprocess.run(args, input=json.dumps(data), text=True, capture_output=True, timeout=timeout)
        if p.returncode or len(p.stdout) > 2 * 1024 * 1024:
            raise ValueError()
        result = json.loads(p.stdout)
        if result.get('status') != 200:
            error = result.get('data', {}).get('error') if isinstance(result.get('data'), dict) else None
            if isinstance(error, str) and 0 < len(error) <= 240:
                raise ValueError(error)
            raise ValueError()
        return result['data']
    except ValueError as err:
        if str(err):
            raise
        raise ValueError('Bridge request failed; check login code, account status or upgrade the bridge') from None
    except Exception:
        raise ValueError('Bridge request failed; check login code, account status or upgrade the bridge') from None


class Console:
    def __init__(self, agent, persist, run_input=command_input):
        self.agent, self.persist, self.run_input = agent, persist, run_input
        self.audit_file = agent.state_file.parent / 'panel-events.json'
        self.events = []
        try:
            self.events = json.loads(self.audit_file.read_text())[-100:]
        except (OSError, ValueError):
            pass
        self.event_lock = threading.Lock()
        self.release_cache, self.release_lock = None, threading.Lock()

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

    def bridge(self, target, operation, data=None):
        if target is None:
            raise ValueError('Unknown target')
        argv = ['docker', 'compose', '--project-directory', str(self.agent.project)]
        if target.get('env_file'):
            argv += ['--env-file', str(self.agent.project / target['env_file'])]
        argv += ['-f', str(self.agent.project / target['compose_file']), 'exec', '-T', 'bridge', 'node', '/app/scripts/panel-bridge.js']
        return self.run_input(argv, {'operation': operation, 'data': data or {}})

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
        self.agent.compose(target, 'up', '-d', '--no-build', '--pull', 'never', 'bridge')
        return {'started': True, 'target': profile, 'message': 'Container started; verify scheduling in Accounts'}

    def call(self, body):
        op, name, data = body.get('operation'), body.get('target', 'main'), body.get('data', {})
        if not isinstance(data, dict) or not isinstance(name, str):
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
            # Acceptance is not completion; the durable deployment journal owns the result.
            self.audit(op + '/requested', 'all', accepted)
            return {'accepted': accepted, **self.agent.status()}
        if op not in OPERATIONS | {'start', 'stop', 'attach'}:
            raise ValueError('Unknown operation')
        readonly = op in READ_OPERATIONS or (op in ('codex', 'window-keeper') and data.get('enabled') is None)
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
                if op == 'start':
                    self.agent.compose(target, 'up', '-d', '--no-build', '--pull', 'never', 'bridge')
                else:
                    self.agent.compose(target, 'stop', 'bridge', timeout=210)
                result = {'completed': True}
            else:
                if op in ('login/start', 'login/complete', 'login/status', 'login/cancel', 'account/import', 'profiles') and name != 'main':
                    raise ValueError('Add profiles through the main account')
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


def handler(agent, token, fallback, persist):
    panel = agent.cfg['panel']
    origin = panel['origin']
    parsed = urlsplit(origin)
    if parsed.scheme != 'https' or not parsed.netloc or parsed.path or parsed.query or parsed.fragment or parsed.username:
        raise ValueError('Panel origin must be an HTTPS origin without a path')
    console = Console(agent, persist)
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
            if file == 'index.html':
                # The shell names the asset URLs; never cache it or the page keeps loading old files.
                try:
                    raw = full.read_bytes().replace(b'data-mode="bridge"', b'data-mode="host"')
                except OSError:
                    self.warn_missing(file)
                    return self.not_found()
                headers = {'Content-Type': mime + '; charset=utf-8', 'Content-Length': str(len(raw)), 'Cache-Control': 'no-store', **SECURITY_HEADERS}
                self.send_response(200)
                for key, value in headers.items(): self.send_header(key, value)
                self.end_headers()
                return self.wfile.write(raw)
            try:
                entry = load_asset(full)
            except OSError:
                self.warn_missing(file)
                return self.not_found()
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
