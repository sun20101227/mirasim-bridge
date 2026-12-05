#!/usr/bin/env python3
"""One-time host panel installation; preserve existing deployment and bridge data."""
import argparse
import copy
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
from urllib.parse import urlsplit


def origin(value):
    if not isinstance(value, str) or not value or any(ord(c) <= 0x20 or ord(c) == 0x7f for c in value):
        raise ValueError('Use an HTTPS origin without a path, e.g. https://mira.example.com')
    u = urlsplit(value)
    try:
        port = u.port
    except ValueError:
        raise ValueError('Use an HTTPS origin without a path, e.g. https://mira.example.com') from None
    if (u.scheme != 'https' or not u.hostname or '@' in u.netloc
            or u.username is not None or u.password is not None
            or u.path or u.query or u.fragment
            or (port is not None and not 1 <= port <= 65535)):
        raise ValueError('Use an HTTPS origin without a path, e.g. https://mira.example.com')
    return value


def _write_atomic_file(dest, data, mode):
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
    tmp = dest.with_name(dest.name + '.' + secrets.token_hex(8) + '.tmp')
    try:
        fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
        with os.fdopen(fd, 'wb') as stream:
            if hasattr(os, 'fchmod'):
                os.fchmod(stream.fileno(), mode)
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp, dest)
        if os.name == 'posix':
            dir_fd = os.open(str(dest.parent), os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
    finally:
        try:
            tmp.unlink()
        except FileNotFoundError:
            pass


def prepare_recovery(agent):
    if agent.state.get('phase') != 'rollback_failed' or not agent.state.get('snapshots') or not agent.state.get('previous_tag'):
        raise ValueError('Repair requires a failed rollback with saved container snapshots')
    # The administrator just installed newer recovery code. An old host backup must
    # not overwrite it while container rollback retries. Keep all container snapshots.
    agent.save(phase='rolling_back', host_backup=None, host_changed=[], host_restored=None, host_restart=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--origin', help='Defaults to the existing panel HTTPS origin')
    parser.add_argument('--repair-recovery', action='store_true', help='Install fixed host tools and retry an existing failed rollback')
    parser.add_argument('--follow-latest', action='store_true', help='Follow the latest release of the existing matching GitHub repository')
    args = parser.parse_args()
    if os.name != 'posix' or os.geteuid() != 0:
        raise ValueError('Run on the Linux host as root, not inside the bridge container')
    source = Path(__file__).resolve().parents[1]
    config_file = Path('/etc/mirasim-deploy/config.json')
    config = json.loads(config_file.read_text(encoding='utf-8'))
    url = origin(args.origin or config.get('panel', {}).get('origin', ''))
    mod_spec = importlib.util.spec_from_file_location('deploy_agent', source / 'scripts/deploy-agent.py')
    module = importlib.util.module_from_spec(mod_spec)
    mod_spec.loader.exec_module(module)
    agent = module.Agent(config)
    if agent.state.get('phase') in module.ACTIVE:
        raise ValueError('Wait for the current deployment to complete first')
    destination = Path('/opt/mirasim-deploy')
    manifest = json.loads((source / 'manifest.json').read_text(encoding='utf-8'))
    host_files = module._host_files_from_manifest(manifest)
    files = {}
    for dest_name, container_path in host_files.items():
        if not container_path.startswith('/app/'):
            raise ValueError('Unexpected container path in manifest')
        rel = container_path[5:]
        files[dest_name] = source / rel
    contents = {}
    for name, file in files.items():
        if file.is_symlink() or not file.is_file():
            raise ValueError('Package file missing or invalid: ' + name)
        data = file.read_bytes()
        if not data:
            raise ValueError('Package file is empty: ' + name)
        if name.endswith('.py'):
            compile(data, name, 'exec')
        elif name.endswith('.json'):
            json.loads(data.decode('utf-8'))
        contents[name] = data
    # Single service owns the journal. Stop it before replacing its code/config.
    module.command(['systemctl', 'stop', 'mirasim-deploy.service'], timeout=240)
    old = {name: (destination / name).read_bytes() if (destination / name).exists() else None for name in files}
    old_config = copy.deepcopy(config)
    old_state = agent.state_file.read_bytes() if agent.state_file.exists() else None
    try:
        current = module.Agent(config)
        if current.state.get('phase') in ('activating', 'rolling_back'):
            raise ValueError('Deployment interrupted; restart the old service to recover before installing')
        key_file = config_file.parent / 'panel.key'
        if not key_file.exists():
            fd = os.open(str(key_file), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, 'w', encoding='utf-8') as stream:
                if hasattr(os, 'fchmod'):
                    os.fchmod(stream.fileno(), 0o600)
                stream.write(secrets.token_hex(32) + '\n')
                stream.flush()
                os.fsync(stream.fileno())
        elif not re.fullmatch(r'[a-f0-9]{64}', key_file.read_text(encoding='utf-8').strip()):
            raise ValueError('Existing panel key is malformed')
        config['panel'] = {'origin': url, 'token_file': str(key_file)}
        config['self_update'] = True  # from now on the web upgrade also refreshes these host tools
        if args.follow_latest:
            config['manifest_url'] = module.follow_latest_url(config['manifest_url'], config['image_repository'])
        for name, data in contents.items():
            mode = 0o755 if name == 'deploy-agent.py' else 0o644
            _write_atomic_file(destination / name, data, mode)
        module.atomic_json(config_file, config)
        if args.repair_recovery:
            prepare_recovery(current)
        module.command(['systemctl', 'start', 'mirasim-deploy.service'])
        module.command(['systemctl', 'is-active', '--quiet', 'mirasim-deploy.service'])
    except Exception:
        # A newly started service may already be writing the recovery journal.
        # Stop that writer before restoring either code or state.
        module.command(['systemctl', 'stop', 'mirasim-deploy.service'], timeout=240)
        for name, data in old.items():
            if data is not None:
                mode = 0o755 if name == 'deploy-agent.py' else 0o644
                _write_atomic_file(destination / name, data, mode)
            else:
                try:
                    (destination / name).unlink()
                except FileNotFoundError:
                    pass
        module.atomic_json(config_file, old_config)
        if old_state is not None:
            module.atomic_json(agent.state_file, json.loads(old_state.decode('utf-8')))
        module.command(['systemctl', 'restart', 'mirasim-deploy.service'])
        raise
    print('Panel installed on 127.0.0.1:8790. Reverse proxy this address to ' + url)
    print('Read your separate admin key locally: sudo cat /etc/mirasim-deploy/panel.key')
    print('Open ' + url + '/panel. Upgrade bridge from the Versions page before using account management.')
    if args.repair_recovery:
        print('Container recovery requested; check the panel deployment progress before upgrading. Credentials and data volumes were preserved.')


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print('Panel installation failed:', type(exc).__name__, '(check prerequisites; no credentials printed)')
        raise SystemExit(1)
