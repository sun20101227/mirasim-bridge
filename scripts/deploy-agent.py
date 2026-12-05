#!/usr/bin/env python3
"""Host-side deployment API for an existing Docker Compose bridge installation."""
import argparse
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import signal
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from urllib.error import URLError

LOCAL_IMAGE = 'mirasim-bridge:local'
ACTIVE = {'checking', 'pulling', 'activating', 'rolling_back'}
HOST_DIR = Path('/opt/mirasim-deploy')
# Host tools ship inside the same digest-pinned bridge image; they are copied out only after the
# image passed version + selftest checks, so one web click upgrades containers AND this service.
def _manifest_path():
    here = Path(__file__).resolve().parent
    for candidate in (here / 'manifest.json', here.parent / 'manifest.json'):
        if candidate.is_file():
            return candidate
    return None


ALLOWED_HOST_SERVICE_FILES = {
    'deploy-agent.py': '/app/scripts/deploy-agent.py',
    'panel-host.py': '/app/scripts/panel-host.py',
    'manifest.json': '/app/manifest.json',
}
WEB_ASSET_NAME_RE = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,63}')
FALLBACK_WEB_EXTENSIONS = {'.html', '.js', '.css', '.png'}


def _fallback_host_files(host_dir=None):
    files = {
        'deploy-agent.py': '/app/scripts/deploy-agent.py',
        'panel-host.py': '/app/scripts/panel-host.py',
        'manifest.json': '/app/manifest.json',
    }
    base = Path(host_dir) if host_dir is not None else Path(__file__).resolve().parent
    web_dir = base / 'web' if (base / 'web').is_dir() else base.parent / 'web'
    if web_dir.is_dir():
        for entry in sorted(web_dir.iterdir()):
            if not entry.is_symlink() and entry.is_file() and WEB_ASSET_NAME_RE.fullmatch(entry.name) and entry.suffix.lower() in FALLBACK_WEB_EXTENSIONS:
                web_name = 'web/' + entry.name
                files.setdefault(web_name, '/app/' + web_name)
    return files


def _host_files_from_manifest(manifest):
    if not isinstance(manifest, dict):
        raise ValueError('Invalid manifest format')
    raw_services = manifest.get('host_service_files')
    raw_assets = manifest.get('panel_assets')
    if not isinstance(raw_services, dict) or not isinstance(raw_assets, dict):
        raise ValueError('Manifest missing host_service_files or panel_assets')
    files = {}
    for dest, src in raw_services.items():
        if ALLOWED_HOST_SERVICE_FILES.get(dest) != src:
            raise ValueError('Unexpected host service file entry in manifest: ' + str(dest))
        files[dest] = src
    for req in ALLOWED_HOST_SERVICE_FILES:
        if req not in files:
            raise ValueError('Manifest missing required host file: ' + req)
    for spec in raw_assets.values():
        if (not isinstance(spec, list) or len(spec) != 2
                or not isinstance(spec[0], str) or not WEB_ASSET_NAME_RE.fullmatch(spec[0])
                or not isinstance(spec[1], str)):
            raise ValueError('Invalid panel asset entry in manifest')
        web_name = 'web/' + spec[0]
        files.setdefault(web_name, '/app/' + web_name)
    return files


def _load_host_files():
    path = _manifest_path()
    if path is not None:
        return _host_files_from_manifest(json.loads(path.read_text(encoding='utf-8')))
    # Standalone invocation or first upgrade hop from a pre-manifest host agent.
    return _fallback_host_files()


HOST_FILES = _load_host_files()
SERVICE_FILES = ('deploy-agent.py', 'panel-host.py', 'manifest.json')


class BoundedHTTPServer(ThreadingHTTPServer):
    """Bound live sockets/threads before even reading unauthenticated headers."""
    daemon_threads = True
    request_queue_size = 32

    def __init__(self, address, handler_class, max_workers=32):
        if type(max_workers) is not int or not 1 <= max_workers <= 128:
            raise ValueError('Invalid HTTP worker limit')
        self.slots = threading.BoundedSemaphore(max_workers)
        super().__init__(address, handler_class)

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            try:
                request.settimeout(0.2)
                request.sendall(b'HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
            except OSError:
                pass
            finally:
                self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self.slots.release()
            self.shutdown_request(request)
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()

READY_JS = r"""
const fs=require('fs'), http=require('http');
const c=JSON.parse(fs.readFileSync(process.env.MIRASIM_CONFIG||'/data/config.json','utf8').replace(/^\uFEFF/,''));
let host=process.env.MIRASIM_LISTEN_HOST||c.listen?.host||'127.0.0.1';
if(['0.0.0.0','::'].includes(host))host='127.0.0.1';
const r=http.get({host,port:Number(process.env.MIRASIM_LISTEN_PORT||c.listen?.port||8787),path:'/__status',
headers:{'x-api-key':process.env.MIRASIM_BRIDGE_SECRET||c.bridge_secret}},res=>{
let raw='';res.on('data',d=>{raw+=d;if(raw.length>1048576)r.destroy()});
res.on('end',()=>{try{const s=JSON.parse(raw);
if(res.statusCode!==200||!/^\d+\.\d+\.\d+$/.test(s.version)||!['relay','session','space'].includes(s.backend))return process.exit(1);
// A release must start a working bridge. Upstream capacity, manual pause and sub2
// connectivity are separate operational states, not reasons to roll back its code.
console.log(JSON.stringify({version:s.version,backend:s.backend,managed:!!s.sub2api?.managed,
reachable:!!s.sub2api?.reachable,schedulable:['on','off','unknown','unmanaged'].includes(s.sub2api?.schedulable)?s.sub2api.schedulable:'unknown',
upstream_ready:s.backend==='relay'?!!s.relay?.ready:s.backend==='space'?!!s.space?.ready:!!s.keepalive?.ready}));process.exit(0);
}catch{process.exit(1)}});
});
r.setTimeout(3000,()=>r.destroy());r.on('error',()=>process.exit(1));
setTimeout(()=>process.exit(1),4000).unref();
"""


def atomic_json(file, data):
    file = Path(file)
    file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temp = file.with_name(file.name + '.' + secrets.token_hex(8) + '.tmp')
    try:
        fd = os.open(str(temp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            json.dump(data, stream, indent=2)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, file)
        if os.name == 'posix':
            directory_fd = os.open(str(file.parent), os.O_RDONLY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
    finally:
        try:
            temp.unlink()
        except FileNotFoundError:
            pass


def https_url(value):
    if not isinstance(value, str) or not value or any(ord(c) <= 0x20 or ord(c) == 0x7f for c in value):
        raise ValueError('A credential-free HTTPS URL is required')
    u = urlsplit(value)
    try:
        port = u.port
    except ValueError:
        raise ValueError('A credential-free HTTPS URL is required') from None
    if (u.scheme != 'https' or not u.hostname or '@' in u.netloc
            or u.username is not None or u.password is not None or u.fragment
            or (port is not None and not 1 <= port <= 65535)):
        raise ValueError('A credential-free HTTPS URL is required')
    return value


def _valid_github_repo(repository):
    if not isinstance(repository, str) or not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', repository):
        return False
    return all(seg not in ('.', '..') for seg in repository.split('/'))


class HTTPSRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        https_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def release_source(url):
    u = urlsplit(https_url(url))
    match = re.fullmatch(r'/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/releases/(latest/download|download/(v\d+\.\d+\.\d+))/deploy\.json', u.path)
    if u.hostname != 'github.com' or u.port not in (None, 443) or u.query or not match or not _valid_github_repo(match[1]):
        return {'kind': 'custom'}
    return {'kind': 'github_latest' if match[2] == 'latest/download' else 'github_pinned',
            'repository': match[1], 'pinned_version': match[3][1:] if match[3] else None}


def follow_latest_url(url, repository):
    source = release_source(url)
    if source['kind'] == 'custom' or repository.lower() != 'ghcr.io/' + source['repository'].lower():
        raise ValueError('Only a matching GitHub/GHCR source can follow latest automatically')
    return f"https://github.com/{source['repository']}/releases/latest/download/deploy.json"


def fetch_json(url, limit=65536, refresh=False):
    https_url(url)
    # Add a nonce only to known GitHub URLs, never custom/signed sources.
    if refresh:
        url += ('&' if '?' in url else '?') + 'mirasim_check=' + secrets.token_hex(8)
    req = Request(url, headers={'Cache-Control': 'no-cache, no-store', 'Pragma': 'no-cache',
                               'User-Agent': 'mirasim-bridge-updater', 'Accept': 'application/json'})
    with build_opener(HTTPSRedirects()).open(req, timeout=20) as response:
        raw = response.read(limit + 1)
    if len(raw) > limit:
        raise ValueError('Release response too large')
    return json.loads(raw)


def fetch_manifest(url, repository):
    source = release_source(url)
    resolved, expected, via = url, None, 'configured_source'
    if source['kind'] == 'github_latest':
        repo = source['repository']
        try:
            latest = fetch_json(f'https://api.github.com/repos/{repo}/releases/latest', limit=1024 * 1024, refresh=True)
        except (URLError, TimeoutError, OSError):
            # API limits/outages may leave assets reachable. Report this fallback.
            latest = None
            via = 'github_download_fallback'
        if via != 'github_download_fallback':
            tag = latest.get('tag_name') if isinstance(latest, dict) else None
            if not isinstance(tag, str) or not re.fullmatch(r'v\d+\.\d+\.\d+', tag) or latest.get('draft') or latest.get('prerelease'):
                raise ValueError('Invalid stable GitHub release')
            resolved = f'https://github.com/{repo}/releases/download/{tag}/deploy.json'
            if not any(isinstance(a, dict) and a.get('name') == 'deploy.json' and a.get('browser_download_url') == resolved
                       for a in latest.get('assets', [])):
                raise ValueError('Stable release has no matching deployment manifest')
            expected, via = tag[1:], 'github_api'
    elif source['kind'] == 'github_pinned':
        expected = source['pinned_version']
    manifest = validate_manifest(fetch_json(resolved, refresh=source['kind'] != 'custom'), repository)
    if expected is not None and manifest['version'] != expected:
        raise ValueError('Release tag and manifest version differ')
    return {**manifest, '_resolution': via}


def validate_manifest(data, repository):
    if not isinstance(data, dict) or not isinstance(data.get('version'), str) or not re.fullmatch(r'\d+\.\d+\.\d+', data['version']):
        raise ValueError('Invalid release version')
    if not isinstance(data.get('image'), str) or not re.fullmatch(re.escape(repository) + r'@sha256:[0-9a-f]{64}', data['image']):
        raise ValueError('Release must pin a digest in the configured image repository')
    return {key: data[key] for key in ('version', 'image')}


def remote_url(repository, target):
    if not _valid_github_repo(repository):
        raise ValueError('Expected GitHub owner/repository')
    if not isinstance(target, str) or not re.fullmatch(r'[a-z][a-z0-9_-]{0,39}', target):
        raise ValueError('Invalid remote target')
    return f'https://raw.githubusercontent.com/{repository}/deploy-control/remote-control/{target}.json'


def remote_command_signature(data, hmac_key):
    key = (hmac_key or '').strip() if isinstance(hmac_key, str) else ''
    if len(key) < 32:
        raise ValueError('Remote command HMAC key must have at least 32 characters')
    canonical = f"{data['id']}:{data['target']}:{data['action']}:{data['issued_at']}:{data['expires_at']}".encode('utf-8')
    return hmac.new(key.encode('utf-8'), canonical, hashlib.sha256).hexdigest()


def validate_remote_command(data, remote, now=None):
    now = int(time.time()) if now is None else now
    required = {'id', 'target', 'action', 'issued_at', 'expires_at'}
    if not isinstance(data, dict) or not (required <= set(data) <= (required | {'sig'})):
        raise ValueError('Invalid remote command fields')
    if (not isinstance(data['id'], str) or not re.fullmatch(r'[0-9a-f]{32}', data['id'])
            or not isinstance(data['target'], str) or data['target'] != remote['target']):
        raise ValueError('Invalid remote command identity')
    if data['action'] not in ('deploy', 'rollback'):
        raise ValueError('Unsupported remote action')
    issued, expiry = data['issued_at'], data['expires_at']
    if type(issued) is not int or type(expiry) is not int:
        raise ValueError('Invalid remote command timestamps')
    if not remote['enrolled_at'] <= issued <= now or not issued < expiry <= issued + 900 or now >= expiry:
        raise ValueError('Remote command is expired, predates enrollment, or is from the future')
    if 'sig' in data and (not isinstance(data['sig'], str) or not re.fullmatch(r'[0-9a-f]{64}', data['sig'])):
        raise ValueError('Invalid remote command signature format')
    # Optional defense-in-depth: when hmac_key_file is configured, a compromised
    # Git push token alone cannot authorize root host deployments without the
    # separate host-local / Actions-secret HMAC key.
    if 'hmac_key_file' in remote and remote['hmac_key_file'] is not None:
        key_file = remote['hmac_key_file']
        if not isinstance(key_file, str) or not key_file.strip():
            raise ValueError('Invalid remote command HMAC key configuration')
        expected = remote_command_signature(data, Path(key_file).read_text(encoding='utf-8'))
        provided = data.get('sig', '')
        if not provided or not hmac.compare_digest(provided, expected):
            raise ValueError('Invalid remote command signature')
    return dict(data)


def fetch_remote_command(remote):
    from urllib.request import Request
    url = remote_url(remote['repository'], remote['target'])
    req = Request(url + '?poll=' + str(int(time.time())),
                  headers={'Cache-Control': 'no-cache, no-store', 'Pragma': 'no-cache',
                           'User-Agent': 'mirasim-bridge-updater'})
    with build_opener(HTTPSRedirects()).open(req, timeout=20) as response:
        raw = response.read(4097)
    if len(raw) > 4096:
        raise ValueError('Remote command too large')
    return json.loads(raw)


class RemotePoller:
    def __init__(self, agent, fetch=fetch_remote_command):
        self.agent, self.fetch = agent, fetch

    def once(self):
        remote = self.agent.cfg['remote_control']
        data = validate_remote_command(self.fetch(remote), remote)
        return self.agent.start(recover=data['action'] == 'rollback', remote_command=data)

    def run(self, stopped):
        previous_error = None
        while not stopped.is_set():
            try:
                if self.once():
                    print('Remote deployment command accepted', flush=True)
                previous_error = None
            except Exception as exc:
                # 404 is normal before the first command. Never log the response body.
                label = type(exc).__name__
                if getattr(exc, 'code', None) != 404 and label != previous_error:
                    print('Remote command check failed:', label, flush=True)
                previous_error = label
            stopped.wait(self.agent.cfg['remote_control'].get('interval_sec', 30))


class DeploymentError(RuntimeError):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def command(args, timeout=180):
    try:
        result = subprocess.run(args, capture_output=True, text=True, timeout=timeout, check=False)
    except subprocess.TimeoutExpired:
        raise DeploymentError('command_timeout') from None
    except OSError:
        raise DeploymentError('command_unavailable') from None
    if result.returncode:
        # Compose output can contain expanded environment variables and secrets.
        detail = result.stderr.lower()
        code = 'docker_operation_failed'
        for marker, category in [('is not running', 'container_not_running'), ('no such image', 'image_missing'),
                                 ('no such container:path', 'path_missing'), ('could not find the file', 'path_missing'),
                                 ('no such container', 'container_missing'), ('no space left', 'disk_full'),
                                 ('permission denied', 'permission_denied'), ('cannot connect to the docker daemon', 'docker_unavailable')]:
            if marker in detail:
                code = category
                break
        raise DeploymentError(code)
    return result.stdout.strip()


class Agent:
    def __init__(self, config, run=command, fetch=fetch_manifest, pause=time.sleep):
        self.cfg, self.run, self.fetch, self.pause = config, run, fetch, pause
        https_url(config['manifest_url'])
        image_repo = config.get('image_repository')
        if (not isinstance(image_repo, str)
                or not re.fullmatch(r'[a-z0-9.-]+(?::\d+)?/[a-z0-9._/-]+', image_repo)
                or any(seg in ('', '.', '..') for seg in image_repo.split('/'))):
            raise ValueError('Invalid image repository')
        self.project = Path(config['project_dir']).resolve(strict=True)
        self.state_file = Path(config['state_dir']) / 'state.json'
        self.state = json.loads(self.state_file.read_text(encoding='utf-8')) if self.state_file.exists() else {'phase': 'idle'}
        if not isinstance(self.state, dict):
            raise ValueError('Invalid deployment state file')
        self.lock, self.data_lock = threading.Lock(), threading.RLock()
        self.worker = None
        self.host_dir = Path(config.get('host_dir') or HOST_DIR)
        self.self_update = config.get('self_update', True) is True
        self.prune_images = config.get('prune_old_images', True) is True
        self.targets = config['targets']
        if not isinstance(self.targets, list) or not self.targets or len(self.targets) > 32:
            raise ValueError('Configure between 1 and 32 bridge targets')
        names = []
        for target in self.targets:
            if not isinstance(target, dict):
                raise ValueError('Invalid target definition')
            name = target.get('name')
            if not isinstance(name, str) or not re.fullmatch(r'[a-z][a-z0-9_-]{0,39}', name) or name in names:
                raise ValueError('Target names must be unique')
            names.append(name)
            if not isinstance(target.get('compose_file'), str) or not target['compose_file']:
                raise ValueError('Target compose_file is required')
            if target.get('env_file') is not None and not isinstance(target.get('env_file'), str):
                raise ValueError('Invalid target env_file')
            for field in ('compose_file', 'env_file'):
                if target.get(field):
                    p = (self.project / target[field]).resolve(strict=True)
                    if self.project not in p.parents or not p.is_file():
                        raise ValueError('Target file must be inside the project directory')
        health_timeout = config.get('health_timeout_sec', 180)
        if type(health_timeout) is not int or not 10 <= health_timeout <= 600:
            raise ValueError('health_timeout_sec must be 10..600')
        if config.get('remote_control'):
            remote = config['remote_control']
            remote_url(remote['repository'], remote['target'])
            if type(remote.get('enrolled_at')) is not int or remote['enrolled_at'] < 1:
                raise ValueError('Remote enrollment timestamp required')
            interval = remote.get('interval_sec', 30)
            if type(interval) is not int or not 10 <= interval <= 300:
                raise ValueError('Remote interval must be 10..300 seconds')
            if 'hmac_key_file' in remote and remote['hmac_key_file'] is not None:
                if not isinstance(remote['hmac_key_file'], str) or not remote['hmac_key_file'].strip():
                    raise ValueError('Invalid remote HMAC key file')

    def save(self, **patch):
        with self.data_lock:
            updated = {**self.state, **patch, 'updated_at': int(time.time())}
            atomic_json(self.state_file, updated)
            self.state = updated

    def status(self):
        with self.data_lock:
            return {k: self.state[k] for k in ('phase', 'job_id', 'version', 'updated_at', 'error', 'remote_command',
                                                'host_updated', 'host_restart', 'host_restored', 'failure', 'recovery_errors',
                                                'target_health') if k in self.state}

    def release_source(self):
        return release_source(self.cfg['manifest_url'])

    def latest_manifest_url(self):
        return follow_latest_url(self.cfg['manifest_url'], self.cfg['image_repository'])

    @staticmethod
    def failure_detail(step, exc, target=None):
        # All fields are generated locally. Never return subprocess output or URLs.
        detail = {'step': step, 'code': exc.code if isinstance(exc, DeploymentError) else 'operation_failed'}
        if target is not None:
            detail['target'] = target['name']
        return detail

    # --- host tool self-update -------------------------------------------------------------
    def cleanup_stale_stages(self):
        import shutil
        parent = self.state_file.parent
        if not parent.is_dir():
            return
        for entry in parent.iterdir():
            if not entry.is_symlink() and entry.is_dir() and entry.name.startswith('stage-'):
                shutil.rmtree(entry, ignore_errors=True)

    def stage_host_files(self, image, job):
        import shutil
        if not isinstance(job, str) or not re.fullmatch(r'[0-9a-f]{12,64}', job):
            job = secrets.token_hex(12)
        self.state_file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        stage = self.state_file.parent / ('stage-' + job)
        if stage.exists():
            shutil.rmtree(stage)
        stage.mkdir(mode=0o700)
        try:
            container = self.run(['docker', 'create', '--network', 'none', image, '--version'])
            if not re.fullmatch(r'[0-9a-f]{12,64}', container):
                raise ValueError('Unexpected container id')
            target_files = HOST_FILES
            try:
                # Stage the NEW image's manifest first so newly added web assets are
                # installed atomically on the first upgrade instead of needing a second deploy.
                manifest_dest = stage / 'manifest.json'
                has_manifest = True
                try:
                    self.run(['docker', 'cp', container + ':/app/manifest.json', str(manifest_dest)])
                except DeploymentError as exc:
                    if exc.code not in ('path_missing', 'docker_operation_failed'):
                        raise
                    # Older pre-manifest release image (<= v0.11.0): fall back to known host files.
                    has_manifest = False
                    if manifest_dest.exists() or manifest_dest.is_symlink():
                        manifest_dest.unlink()
                if has_manifest:
                    if manifest_dest.is_symlink() or not manifest_dest.is_file():
                        raise ValueError('Release image manifest must be a regular file')
                    manifest_raw = manifest_dest.read_bytes()
                    if not manifest_raw:
                        raise ValueError('Release image is missing a host file')
                    target_files = _host_files_from_manifest(json.loads(manifest_raw.decode('utf-8')))
                else:
                    local_manifest = self.host_dir / 'manifest.json'
                    if local_manifest.is_file():
                        base_files = _host_files_from_manifest(json.loads(local_manifest.read_text(encoding='utf-8')))
                    elif _manifest_path() is not None:
                        base_files = HOST_FILES
                    else:
                        base_files = _fallback_host_files(self.host_dir)
                    target_files = {k: v for k, v in base_files.items() if k != 'manifest.json'}
                for name, source in target_files.items():
                    if name == 'manifest.json':
                        continue
                    dest = stage / name
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    self.run(['docker', 'cp', container + ':' + source, str(dest)])
            finally:
                try:
                    self.run(['docker', 'rm', '-f', container])
                except Exception:
                    pass
            changed = []
            for name in target_files:
                staged_file = stage / name
                if staged_file.is_symlink() or not staged_file.is_file():
                    raise ValueError('Release image host file must be a regular file')
                data = staged_file.read_bytes()
                if not data:
                    raise ValueError('Release image is missing a host file')
                if name.endswith('.py'):
                    compile(data, name, 'exec')  # never install a script this interpreter cannot parse
                elif name.endswith('.json'):
                    json.loads(data.decode('utf-8'))  # never install a corrupt manifest
                current = self.host_dir / name
                if not current.exists() or current.read_bytes() != data:
                    changed.append(name)
            return {'dir': str(stage), 'changed': changed}
        except Exception:
            shutil.rmtree(stage, ignore_errors=True)
            raise

    def install_host_file(self, source, dest):
        dest.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
        tmp = dest.with_name(dest.name + '.' + secrets.token_hex(8) + '.tmp')
        try:
            fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o755 if dest.name == 'deploy-agent.py' else 0o644)
            with os.fdopen(fd, 'wb') as stream:
                stream.write(Path(source).read_bytes())
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(tmp, dest)
            if os.name == 'posix':
                directory_fd = os.open(str(dest.parent), os.O_RDONLY)
                try:
                    os.fsync(directory_fd)
                finally:
                    os.close(directory_fd)
        finally:
            try:
                tmp.unlink()
            except FileNotFoundError:
                pass

    def apply_host_files(self, stage):
        import shutil
        if not stage or not stage['changed']:
            return False
        self.state_file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        backup = self.state_file.parent / 'host-backup'
        if backup.exists():
            shutil.rmtree(backup)
        backup.mkdir(mode=0o700)
        for name in stage['changed']:
            current = self.host_dir / name
            if current.exists():
                (backup / name).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(current, backup / name)
        self.save(host_backup=str(backup), host_changed=list(stage['changed']))  # journal before touching /opt
        for name in stage['changed']:
            self.install_host_file(Path(stage['dir']) / name, self.host_dir / name)
        shutil.rmtree(stage['dir'], ignore_errors=True)
        return True

    def restore_host_files(self):
        backup, changed = self.state.get('host_backup'), self.state.get('host_changed') or []
        if not backup or not changed:
            return False
        backup_dir = Path(backup)
        if backup_dir.is_symlink() or not backup_dir.is_dir():
            raise DeploymentError('host_backup_missing')
        backup_root = backup_dir.resolve(strict=True)
        host_root = self.host_dir.resolve()
        for name in changed:
            if not isinstance(name, str) or name.startswith('/') or '\\' in name or '..' in name.split('/'):
                raise DeploymentError('invalid_host_backup_entry')
            dest = (host_root / name).resolve()
            if host_root not in dest.parents:
                raise DeploymentError('invalid_host_backup_entry')
            source = backup_root / name
            if source.is_symlink():
                raise DeploymentError('invalid_host_backup_entry')
            if source.exists():
                resolved_src = source.resolve(strict=True)
                if backup_root not in resolved_src.parents or not resolved_src.is_file():
                    raise DeploymentError('invalid_host_backup_entry')
                self.install_host_file(resolved_src, dest)
            else:
                try:
                    dest.unlink()  # did not exist before that release
                except FileNotFoundError:
                    pass
        self.save(host_changed=[], host_restored=list(changed))
        return any(name in SERVICE_FILES for name in changed)

    def schedule_service_restart(self, job):
        if not isinstance(job, str) or not re.fullmatch(r'[0-9a-f]{12,64}', job):
            job = secrets.token_hex(12)
        # Restart ourselves from outside this cgroup, after the journal is on disk.
        try:
            self.run(['systemd-run', '--on-active=3', '--unit', 'mirasim-deploy-restart-' + job, '--quiet',
                      'systemctl', 'restart', 'mirasim-deploy.service'])
            return True
        except RuntimeError:
            return False

    def compose(self, target, *args, timeout=180):
        argv = ['docker', 'compose', '--project-directory', str(self.project)]
        if target.get('env_file'):
            argv += ['--env-file', str(self.project / target['env_file'])]
        argv += ['-f', str(self.project / target['compose_file'])]
        return self.run(argv + list(args), timeout=timeout)

    def snapshot(self):
        items, projects = [], set()
        for target in self.targets:
            resolved = json.loads(self.compose(target, 'config', '--format', 'json'))
            bridge_cfg = (resolved.get('services') or {}).get('bridge') if isinstance(resolved, dict) else None
            if not isinstance(bridge_cfg, dict) or bridge_cfg.get('image') != LOCAL_IMAGE:
                raise DeploymentError('nonstandard_image')
            project_name = resolved.get('name')
            if not isinstance(project_name, str) or project_name in projects:
                raise DeploymentError('duplicate_compose_project')
            projects.add(project_name)
            container = self.compose(target, 'ps', '-q', 'bridge')
            if not container:
                continue  # Preserve intentionally stopped accounts.
            if not re.fullmatch(r'[0-9a-f]{12,64}', container):
                raise DeploymentError('multiple_bridge_containers')
            info = json.loads(self.run(['docker', 'inspect', '--format', '{{json .}}', container]))
            if isinstance(info, list):
                info = info[0] if info else {}
            if isinstance(info, dict) and (info.get('State') or {}).get('Running'):
                items.append({'target': dict(target), 'image': info['Image']})
        if not items:
            raise DeploymentError('no_running_targets')
        # A rollback tags this id back onto LOCAL_IMAGE, so it must resolve before
        # any container is touched. Normally it does — the running container was
        # started from that tag. It can be missing when the tag was pruned, the
        # host was rebooted after a `docker image prune`, or the deployment was
        # originally built under a different name.
        #
        # The running container's own image id is exactly what rollback should
        # restore, so re-pointing the tag at it repairs the invariant instead of
        # stopping with an error the operator has to decode. `docker tag` adds an
        # alias; it never replaces or restarts anything.
        try:
            tag = self.run(['docker', 'image', 'inspect', '--format', '{{.Id}}', LOCAL_IMAGE])
        except DeploymentError as exc:
            if exc.code != 'image_missing':
                raise
            images = {item['image'] for item in items}
            if len(images) != 1:
                # Several different images across targets: guessing which one is
                # "current" would break rollback for the others. Refuse and say so.
                raise DeploymentError('rollback_tag_ambiguous') from None
            current = images.pop()
            self.run(['docker', 'tag', current, LOCAL_IMAGE])
            tag = self.run(['docker', 'image', 'inspect', '--format', '{{.Id}}', LOCAL_IMAGE])
        return items, tag

    def ready(self, target):
        end = time.monotonic() + self.cfg.get('health_timeout_sec', 180)
        while time.monotonic() < end:
            try:
                raw = self.compose(target, 'exec', '-T', 'bridge', 'node', '-e', READY_JS, timeout=10)
                health = json.loads(raw)
                if not isinstance(health, dict) or not re.fullmatch(r'\d+\.\d+\.\d+', str(health.get('version', ''))):
                    raise ValueError('Invalid readiness response')
                if self.state.get('phase') == 'activating' and health['version'] != self.state.get('version'):
                    raise ValueError('Running version differs from target')
                allowed = ('version', 'backend', 'managed', 'reachable', 'schedulable', 'upstream_ready')
                self.save(target_health={**(self.state.get('target_health') or {}), target['name']: {k: health[k] for k in allowed if k in health}})
                return
            except (RuntimeError, ValueError):
                self.pause(3)
        raise DeploymentError('bridge_unresponsive')

    def rollback(self):
        self.save(phase='rolling_back', recovery_errors=[], target_health={})
        failures = []
        restart = False
        try:
            restart = self.restore_host_files()
        except Exception as exc:
            failures.append(self.failure_detail('restore_host', exc))
        snapshots = list(self.state.get('snapshots') or ())
        if not snapshots:
            failures.append({'step': 'restore_container', 'code': 'missing_snapshots'})
        for item in snapshots:
            step = 'restore_image'
            try:
                self.run(['docker', 'tag', item['image'], LOCAL_IMAGE])
                step = 'restore_container'
                self.compose(item['target'], 'up', '-d', '--no-build', '--pull', 'never', '--force-recreate', 'bridge')
                step = 'restore_health'
                self.ready(item['target'])
            except Exception as exc:
                failures.append(self.failure_detail(step, exc, item['target']))
        previous_tag = self.state.get('previous_tag')
        if not isinstance(previous_tag, str) or not previous_tag:
            failures.append({'step': 'restore_tag', 'code': 'missing_previous_tag'})
        else:
            try:
                self.run(['docker', 'tag', previous_tag, LOCAL_IMAGE])
            except Exception as exc:
                failures.append(self.failure_detail('restore_tag', exc))
        self.save(phase='rollback_failed' if failures else 'rolled_back', host_restart=restart, recovery_errors=failures,
                  error='Recovery incomplete; see recovery_errors' if failures else None)
        if restart:
            self.schedule_service_restart(self.state.get('job_id') or secrets.token_hex(12))

    @staticmethod
    def _normalize_image_id(value):
        if not isinstance(value, str):
            return None
        v = value.strip().lower()
        if not re.fullmatch(r'(?:sha256:)?[0-9a-f]{12,64}', v):
            return None
        return v[7:] if v.startswith('sha256:') else v

    def prune_old_images(self, snapshots=None, previous_tag=None):
        """Remove older bridge images from the configured repository while preserving
        the active local image, the previous rollback tag, all target snapshot images,
        and any image still referenced by a container (never passes -f)."""
        if not self.prune_images:
            return []
        keep_norm = set()
        prev_norm = self._normalize_image_id(previous_tag)
        if prev_norm:
            keep_norm.add(prev_norm)
        for item in snapshots or ():
            img = item.get('image') if isinstance(item, dict) else None
            img_norm = self._normalize_image_id(img)
            if img_norm:
                keep_norm.add(img_norm)
        current_id = self.run(['docker', 'image', 'inspect', '--format', '{{.Id}}', LOCAL_IMAGE]).strip()
        current_norm = self._normalize_image_id(current_id)
        if not current_norm:
            return []
        keep_norm.add(current_norm)
        raw = self.run(['docker', 'images', '--no-trunc', '--format', '{{.ID}}', self.cfg['image_repository']])
        seen, removed = set(), []
        for line in raw.splitlines():
            img_id = line.strip()
            norm = self._normalize_image_id(img_id)
            if not norm or norm in seen:
                continue
            if any(norm == k or k.startswith(norm) or norm.startswith(k) for k in keep_norm):
                continue
            seen.add(norm)
            try:
                self.run(['docker', 'image', 'rm', img_id], timeout=60)
                removed.append(img_id)
            except Exception:
                # Image may still be referenced by a stopped container or another tag.
                pass
        return removed

    def deploy(self):
        import shutil
        changed = False
        stage = None
        step, target = 'fetch_manifest', None
        try:
            manifest = self.fetch(self.cfg['manifest_url'], self.cfg['image_repository'])
            manifest = validate_manifest(manifest, self.cfg['image_repository'])
            self.save(phase='pulling', version=manifest['version'])
            step = 'pull_image'
            self.run(['docker', 'pull', manifest['image']], timeout=1200)
            step = 'verify_image'
            version = self.run(['docker', 'run', '--rm', '--network', 'none', manifest['image'], '--version'])
            if version != manifest['version']:
                raise ValueError('Image version differs from release manifest')
            self.run(['docker', 'run', '--rm', '--network', 'none', manifest['image'], 'selftest'])
            job = self.state.get('job_id') or secrets.token_hex(6)
            step = 'stage_host'
            stage = self.stage_host_files(manifest['image'], job) if self.self_update else None
            step = 'snapshot'
            snapshots, previous = self.snapshot()
            # Journal before the first mutation; a restarted agent can recover.
            self.save(phase='activating', snapshots=snapshots, previous_tag=previous, host_backup=None, host_changed=[],
                      host_updated=False, host_restart=False, host_restored=None, target_health={})
            changed = True
            step = 'activate_image'
            self.run(['docker', 'tag', manifest['image'], LOCAL_IMAGE])
            for item in snapshots:
                target, step = item['target'], 'stop_container'
                self.compose(item['target'], 'stop', 'bridge', timeout=210)
                step = 'start_container'
                self.compose(item['target'], 'up', '-d', '--no-build', '--pull', 'never', '--force-recreate', 'bridge')
                step = 'check_health'
                self.ready(item['target'])
            step, target = 'install_host', None
            host_updated = self.apply_host_files(stage)
            restart = host_updated and any(name in SERVICE_FILES for name in stage['changed'])
            self.save(phase='succeeded', error=None, host_updated=host_updated, host_restart=restart)
            try:
                self.prune_old_images(snapshots=snapshots, previous_tag=previous)
            except Exception:
                pass
            if restart:
                self.schedule_service_restart(job)
        except Exception as exc:
            detail = self.failure_detail(step, exc, target)
            # Log only local enums + exception class to journald; never subprocess output or URLs.
            print(f"Deployment failed: step={detail['step']} target={detail.get('target', 'host')} code={detail['code']} type={type(exc).__name__}", flush=True)
            self.save(failure=detail)
            if changed:
                self.rollback()
            else:
                self.save(phase='failed', error='Release preparation failed; running containers unchanged')
        finally:
            if stage and stage.get('dir'):
                shutil.rmtree(stage['dir'], ignore_errors=True)

    def start(self, recover=False, remote_command=None):
        if not self.lock.acquire(blocking=False):
            return False
        try:
            if ((recover and (not self.state.get('snapshots') or not self.state.get('previous_tag')))
                    or (not recover and self.state.get('phase') == 'rollback_failed')):
                self.lock.release()
                return False
            patch = {}
            if remote_command is not None:
                remote_command = validate_remote_command(remote_command, self.cfg['remote_control'])
                last = self.state.get('remote_command') or {}
                if remote_command['issued_at'] <= last.get('issued_at', 0) or remote_command['id'] == last.get('id'):
                    self.lock.release()
                    return False
                patch['remote_command'] = remote_command
            if not recover:
                patch.update(phase='checking', job_id=secrets.token_hex(12), version=None, error=None, failure=None, recovery_errors=[])
            else:
                patch.update(phase='rolling_back', job_id=secrets.token_hex(12), error=None)
            if patch:
                # Claim durably before starting work: a restart cannot replay a command.
                self.save(**patch)
            def work():
                try:
                    self.rollback() if recover else self.deploy()
                finally:
                    self.lock.release()
            self.worker = threading.Thread(target=work, daemon=False)
            self.worker.start()
            return True
        except Exception:
            self.lock.release()
            raise


def handler(agent, token):
    class Handler(BaseHTTPRequestHandler):
        def setup(self):
            super().setup()
            self.connection.settimeout(5)

        def log_message(self, *_):
            pass

        def discard_body(self, limit=16384):
            # Closing a socket with unread request bytes sends a TCP reset, which can reach the
            # client before the error reply. Drain small bodies; close the connection either way.
            self.close_connection = True
            lengths = self.headers.get_all('Content-Length', [])
            length = lengths[0].strip() if len(lengths) == 1 else ''
            if not self.headers.get_all('Transfer-Encoding', []) and length.isascii() and length.isdigit() and int(length) <= limit:
                try:
                    self.rfile.read(int(length))
                except OSError:
                    pass

        def reply(self, code, data):
            raw = json.dumps(data).encode()
            self.send_response(code)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def authorized(self):
            provided = self.headers.get('Authorization', '').encode()
            if len(self.headers.get_all('Authorization', [])) != 1 or not hmac.compare_digest(provided, ('Bearer ' + token).encode()):
                self.discard_body()
                self.reply(401, {'error': 'unauthorized'})
                return False
            return True

        def do_GET(self):
            if self.authorized():
                self.reply(200, agent.status()) if self.path == '/v1/deploy/status' else self.reply(404, {'error': 'not found'})

        def do_POST(self):
            if not self.authorized():
                return
            if self.path not in ('/v1/deploy', '/v1/deploy/rollback'):
                self.discard_body()
                return self.reply(404, {'error': 'not found'})
            # The caller cannot supply commands, images, paths, or download URLs.
            lengths = self.headers.get_all('Content-Length', [])
            if self.headers.get_all('Transfer-Encoding', []) or len(lengths) > 1:
                self.discard_body()
                return self.reply(400, {'error': 'only an empty body or {} is accepted'})
            length = lengths[0].strip() if lengths else '0'
            if length not in ('0', '2'):
                self.discard_body()
                return self.reply(400, {'error': 'only an empty body or {} is accepted'})
            if length == '2':
                try:
                    raw = self.rfile.read(2)
                except OSError:
                    self.close_connection = True
                    return self.reply(400, {'error': 'only {} is accepted'})
                if raw != b'{}':
                    self.close_connection = True
                    return self.reply(400, {'error': 'only {} is accepted'})
            try:
                started = agent.start(recover=self.path.endswith('/rollback'))
                self.reply(202 if started else 409, agent.status())
            except Exception:
                self.reply(500, {'error': 'deployment journal unavailable'})
    return Handler


def serve(config):
    import fcntl
    agent = Agent(config)
    agent.state_file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    lock_fd = os.open(str(agent.state_file.parent / 'agent.lock'), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    lock_file = os.fdopen(lock_fd, 'a')
    server = None
    selected = None
    stopped = threading.Event()
    poller = None
    try:
        fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        token = Path(config['token_file']).read_text(encoding='utf-8').strip()
        if len(token) < 32 or any(ord(c) <= 0x20 or ord(c) == 0x7f for c in token):
            raise ValueError('Deployment token must have at least 32 characters')
        port = config.get('port', 8790)
        if type(port) is not int or not 1 <= port <= 65535:
            raise ValueError('Invalid listen port')
        # A reverse proxy/SSH tunnel owns external TLS; never expose plaintext here.
        selected = handler(agent, token)
        if config.get('panel'):
            import importlib.util
            spec = importlib.util.spec_from_file_location('panel_host', Path(__file__).with_name('panel-host.py'))
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            panel_token = Path(config['panel']['token_file']).read_text(encoding='utf-8').strip()
            if not re.fullmatch(r'[a-f0-9]{64}', panel_token):
                raise ValueError('Invalid panel key')
            selected = module.handler(agent, panel_token, selected, atomic_json)
        server = BoundedHTTPServer(('127.0.0.1', port), selected)
        if threading.current_thread() is threading.main_thread() and hasattr(signal, 'SIGTERM'):
            def _stop_on_signal(*_):
                threading.Thread(target=server.shutdown, daemon=True).start()
            try:
                signal.signal(signal.SIGTERM, _stop_on_signal)
            except (ValueError, OSError):
                pass
        agent.cleanup_stale_stages()
        if agent.state.get('phase') in ('activating', 'rolling_back'):
            agent.start(recover=True)
        elif agent.state.get('phase') in ACTIVE:
            agent.save(phase='failed', error='Release preparation interrupted; containers unchanged')
        if config.get('remote_control'):
            poller = threading.Thread(target=RemotePoller(agent).run, args=(stopped,), daemon=True)
            poller.start()
        server.serve_forever()
    finally:
        stopped.set()
        if server is not None:
            server.server_close()
        if selected is not None and hasattr(selected, 'console'):
            selected.console.close()
        if poller:
            poller.join(25)
        if agent.worker:
            agent.worker.join()
        lock_file.close()


def install(args):
    import shutil
    import sys
    if os.name != 'posix' or os.geteuid() != 0:
        raise ValueError('Install on the Linux Docker host with sudo')
    https_url(args.manifest)
    project = Path(args.project_dir).resolve(strict=True)
    compose = 'compose.host.yaml' if args.host_network else 'compose.yaml'
    targets = [{'name': 'main', 'compose_file': compose, 'env_file': '.env' if (project / '.env').exists() else None}]
    for name in args.profile:
        if not re.fullmatch(r'[a-z][a-z0-9_-]{0,39}', name):
            raise ValueError('Invalid profile name')
        targets.append({'name': name, 'compose_file': 'compose.profile.host.yaml' if args.host_network else 'compose.profile.yaml', 'env_file': '.env.' + name})
    directory = Path('/etc/mirasim-deploy')
    config_file = directory / 'config.json'
    if config_file.exists():
        raise ValueError('Agent already installed; edit its config and restart instead')
    config = {'manifest_url': args.manifest, 'image_repository': args.image_repository,
              'project_dir': str(project), 'targets': targets, 'port': 8790,
              'state_dir': '/var/lib/mirasim-deploy', 'token_file': str(directory / 'api.key'), 'health_timeout_sec': 180,
              'self_update': True}
    agent = Agent(config)
    agent.snapshot()  # Prove Docker access and standard Compose topology first.
    destination = Path('/opt/mirasim-deploy/deploy-agent.py')
    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
    if Path(__file__).resolve() != destination.resolve():
        shutil.copyfile(__file__, destination)
    os.chmod(destination, 0o755)
    manifest_src = _manifest_path()
    manifest_dest = destination.parent / 'manifest.json'
    if manifest_src is not None and manifest_src.resolve() != manifest_dest.resolve():
        shutil.copyfile(manifest_src, manifest_dest)
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    token = secrets.token_hex(32)
    for name, value in [('api.key', token + '\n'), ('auth.header', 'Authorization: Bearer ' + token + '\n')]:
        fd = os.open(str(directory / name), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            stream.write(value)
            stream.flush()
            os.fsync(stream.fileno())
    atomic_json(config_file, config)
    executable = str(Path(sys.executable).resolve())
    if any(c in executable for c in ' \n\r%'):
        raise ValueError('Use a standard system Python path')
    unit = ('[Unit]\nDescription=Mirasim deployment API\nAfter=docker.service network-online.target\nRequires=docker.service\n'
            '[Service]\nType=simple\nUser=root\nUMask=0077\n'
            f'ExecStart={executable} {destination} serve --config {config_file}\n'
            'Restart=on-failure\nRestartSec=5\nTimeoutStopSec=30\n'
            '[Install]\nWantedBy=multi-user.target\n')
    Path('/etc/systemd/system/mirasim-deploy.service').write_text(unit, encoding='utf-8')
    command(['systemctl', 'daemon-reload'])
    command(['systemctl', 'enable', '--now', 'mirasim-deploy.service'])
    print('Installed on 127.0.0.1:8790; token header: /etc/mirasim-deploy/auth.header')


def require_linux_root():
    if os.name != 'posix' or os.geteuid() != 0:
        raise ValueError('Enable remote control from the Linux host console as root')


def enable_remote(args, run=command, config_file=Path('/etc/mirasim-deploy/config.json'),
                  destination=Path('/opt/mirasim-deploy/deploy-agent.py')):
    require_linux_root()
    remote_url(args.repository, args.target)
    config = json.loads(config_file.read_text(encoding='utf-8'))
    existing = config.get('remote_control')
    # Preserve enrollment on a repeat setup of the same target.
    enrolled = existing['enrolled_at'] if existing and existing['repository'] == args.repository and existing['target'] == args.target else int(time.time()) + 1
    remote_cfg = {'repository': args.repository, 'target': args.target,
                  'enrolled_at': enrolled, 'interval_sec': 30}
    hmac_key_file = getattr(args, 'hmac_key_file', None) or (existing.get('hmac_key_file') if isinstance(existing, dict) else None)
    if hmac_key_file:
        key_path = Path(hmac_key_file).resolve(strict=True)
        if not key_path.is_file() or len(key_path.read_text(encoding='utf-8').strip()) < 32:
            raise ValueError('Remote command HMAC key must have at least 32 characters')
        remote_cfg['hmac_key_file'] = str(key_path)
    config['remote_control'] = remote_cfg
    agent = Agent(config, run=run)
    if agent.state.get('phase') in ACTIVE:
        raise ValueError('Wait for the current deployment before updating its agent')
    # Only upgrade the host helper and its control settings. Never touch bridge data.
    tmp = destination.with_name(destination.name + '.' + secrets.token_hex(8) + '.tmp')
    try:
        fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o755)
        with os.fdopen(fd, 'wb') as stream:
            stream.write(Path(__file__).read_bytes())
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, destination)
    finally:
        try:
            tmp.unlink()
        except FileNotFoundError:
            pass
    manifest_src = _manifest_path()
    manifest_dest = destination.parent / 'manifest.json'
    if manifest_src is not None and manifest_src.resolve() != manifest_dest.resolve():
        m_tmp = manifest_dest.with_name(manifest_dest.name + '.' + secrets.token_hex(8) + '.tmp')
        try:
            fd = os.open(str(m_tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
            with os.fdopen(fd, 'wb') as stream:
                stream.write(manifest_src.read_bytes())
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(m_tmp, manifest_dest)
        finally:
            try:
                m_tmp.unlink()
            except FileNotFoundError:
                pass
    atomic_json(config_file, config)
    run(['systemctl', 'restart', 'mirasim-deploy.service'])
    run(['systemctl', 'is-active', '--quiet', 'mirasim-deploy.service'])
    print('Remote polling enabled for target ' + args.target + '; no SSH or inbound port required.')
    print('Workflow acceptance is not server completion; local status remains at /v1/deploy/status.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='action', required=True)
    listener = sub.add_parser('serve')
    listener.add_argument('--config', required=True)
    setup = sub.add_parser('install')
    setup.add_argument('--project-dir', required=True)
    setup.add_argument('--manifest', required=True)
    setup.add_argument('--image-repository', required=True)
    setup.add_argument('--host-network', action='store_true')
    setup.add_argument('--profile', action='append', default=[])
    remote = sub.add_parser('enable-remote')
    remote.add_argument('--repository', default='sun20101227/mirasim-bridge')
    remote.add_argument('--target', default='main')
    remote.add_argument('--hmac-key-file', default=None, help='Require HMAC-SHA256 signature on remote commands using this local key file (>= 32 chars)')
    args = parser.parse_args()
    if args.action == 'install':
        install(args)
    elif args.action == 'enable-remote':
        enable_remote(args)
    else:
        config = json.loads(Path(args.config).read_text(encoding='utf-8'))
        config['_config_file'] = str(Path(args.config).resolve())
        serve(config)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        # No Docker output or release payload is reflected to the service log.
        print('Deployment agent failed:', type(exc).__name__)
        raise SystemExit(1)
