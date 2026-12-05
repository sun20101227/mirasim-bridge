import importlib.util
import json
from pathlib import Path
import tempfile
import threading
import unittest
import time
import os
import shutil
import socket
import subprocess
from types import SimpleNamespace
from unittest.mock import patch
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

spec = importlib.util.spec_from_file_location('deploy_agent', Path(__file__).parents[1] / 'scripts/deploy-agent.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
IMAGE = 'ghcr.io/example/mirasim@sha256:' + 'a' * 64
OLD = 'sha256:' + 'b' * 64


class DeploymentTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='mirasim-network-test-')
        self.root = Path(self.tmp.name)
        (self.root / 'compose.yaml').write_text('services: {}')
        (self.root / 'compose.profile.yaml').write_text('services: {}')
        (self.root / '.env.second').write_text('MIRASIM_PROFILE=second')
        self.host = self.root / 'opt'
        self.host.mkdir()
        (self.host / 'deploy-agent.py').write_text('OLD_AGENT = 1\n')
        (self.host / 'web').mkdir()
        (self.host / 'web' / 'app.js').write_text('old app')
        self.cfg = {'manifest_url': 'https://example.test/deploy.json', 'image_repository': 'ghcr.io/example/mirasim',
                    'project_dir': str(self.root), 'state_dir': str(self.root / 'state'), 'health_timeout_sec': 10,
                    'targets': [{'name': 'main', 'compose_file': 'compose.yaml'}], 'host_dir': str(self.host)}
        self.calls = []
        self.fail_pull = False
        self.version = '0.6.0'
        # What the new image carries at HOST_FILES paths; tests may alter it.
        manifest_bytes = (Path(__file__).parents[1] / 'manifest.json').read_bytes()
        self.image_files = {}
        for name in m.HOST_FILES:
            if name == 'deploy-agent.py':
                self.image_files[name] = b'NEW_AGENT = 2\n'
            elif name == 'panel-host.py':
                self.image_files[name] = b'PANEL = 1\n'
            elif name == 'manifest.json':
                self.image_files[name] = manifest_bytes
            elif name == 'web/app.js':
                self.image_files[name] = b'new app'
            elif name == 'web/index.html':
                self.image_files[name] = b'<html>'
            elif name == 'web/icon.png':
                self.image_files[name] = b'PNG'
            else:
                self.image_files[name] = f'// {name}\n'.encode('utf-8')

    def tearDown(self):
        self.tmp.cleanup()

    def run_docker(self, args, timeout=180):
        self.calls.append(args)
        if args[:2] == ['docker', 'pull'] and self.fail_pull:
            raise RuntimeError('failed pull')
        if args[:2] == ['docker', 'run'] and args[-1] == '--version':
            return self.version
        if args[:2] == ['docker', 'create']:
            return 'e' * 64
        if args[:2] == ['docker', 'cp']:
            container_path = args[2].split(':', 1)[1]
            name = next((n for n, src in m.HOST_FILES.items() if src == container_path), None)
            if name is None and container_path.startswith('/app/'):
                cand = container_path[len('/app/'):]
                if cand in self.image_files:
                    name = cand
            if name is None:
                raise RuntimeError('missing container file: ' + container_path)
            Path(args[3]).write_bytes(self.image_files[name])
            return ''
        if args[0] == 'systemd-run':
            return ''
        if args[:3] == ['docker', 'image', 'inspect']:
            return OLD
        if args[:2] == ['docker', 'inspect']:
            return json.dumps({'State': {'Running': True}, 'Image': OLD})
        if args[:2] == ['docker', 'compose']:
            if args[-1] == m.READY_JS:
                return json.dumps({'version': self.version, 'backend': 'relay', 'managed': True,
                                   'reachable': True, 'schedulable': 'on', 'upstream_ready': True})
            profile = any('compose.profile.yaml' in s for s in args)
            if args[-3:] == ['config', '--format', 'json']:
                return json.dumps({'name': 'second' if profile else 'main', 'services': {'bridge': {'image': m.LOCAL_IMAGE}}})
            if args[-3:] == ['ps', '-q', 'bridge']:
                return ('c' if profile else 'd') * 64
        return ''

    def agent(self):
        return m.Agent(self.cfg, run=self.run_docker, fetch=lambda *_: {'version': '0.6.0', 'image': IMAGE}, pause=lambda _: None)

    def test_digest_and_fixed_source(self):
        for image in ['ghcr.io/example/mirasim:latest', 'evil.test/mirasim@sha256:' + 'a' * 64, IMAGE + ';whoami']:
            with self.assertRaises(ValueError):
                m.validate_manifest({'version': '0.6.0', 'image': image}, self.cfg['image_repository'])
        for url in ['http://example.test/release', 'https://user:password@example.test/release', 'file:///tmp/release']:
            with self.assertRaises(ValueError):
                m.https_url(url)

    def test_success_prepares_before_stop_and_only_recreates_bridge(self):
        agent = self.agent()
        agent.deploy()
        self.assertEqual(agent.status()['phase'], 'succeeded')
        pull = next(i for i, c in enumerate(self.calls) if c[:2] == ['docker', 'pull'])
        stop = next(i for i, c in enumerate(self.calls) if c[-2:] == ['stop', 'bridge'])
        self.assertLess(pull, stop)
        self.assertTrue(any('--force-recreate' in c and c[-1] == 'bridge' for c in self.calls))
        self.assertFalse(any('down' in c or 'setup' in c for c in self.calls))
        self.assertNotIn('snapshots', agent.status())

    def test_pull_and_version_failures_leave_running_containers_unchanged(self):
        for fail, version in [(True, '0.6.0'), (False, '0.5.0')]:
            self.fail_pull, self.version, self.calls = fail, version, []
            agent = self.agent()
            agent.deploy()
            self.assertEqual(agent.status()['phase'], 'failed')
            self.assertFalse(any('stop' in c or c[:2] == ['docker', 'tag'] for c in self.calls))

    def test_missing_local_tag_is_repaired_from_the_running_container(self):
        # Observed in production: docker image inspect mirasim-bridge:local says
        # "no such image" while the container it should point at runs fine (the
        # tag was pruned). The container's own image id is exactly what rollback
        # needs, so the agent re-points the tag instead of failing the deploy.
        agent = self.agent()
        repaired = []

        def run(args, timeout=180):
            if args[:2] == ['docker', 'tag'] and args[-1] == m.LOCAL_IMAGE:
                repaired.append(args[2])
            if args[:3] == ['docker', 'image', 'inspect'] and args[-1] == m.LOCAL_IMAGE and not repaired:
                raise m.DeploymentError('image_missing')
            return self.run_docker(args, timeout)

        agent.run = run
        agent.deploy()
        self.assertEqual(agent.status()['phase'], 'succeeded')
        self.assertEqual(repaired[0], OLD, 'the missing tag is re-pointed at the running image')
        self.assertTrue(any(c[-2:] == ['stop', 'bridge'] for c in self.calls), 'the deploy then proceeds')

    def test_ambiguous_images_across_targets_are_not_guessed(self):
        # Two targets on different images: picking one would silently break the
        # other's rollback, so the deploy must stop and say why.
        self.cfg['targets'] = [{'name': 'main', 'compose_file': 'compose.yaml'},
                               {'name': 'second', 'compose_file': 'compose.profile.yaml'}]
        agent = self.agent()
        images = iter(['a' * 64, 'b' * 64])

        def run(args, timeout=180):
            if args[:3] == ['docker', 'image', 'inspect'] and args[-1] == m.LOCAL_IMAGE:
                raise m.DeploymentError('image_missing')
            if args[:2] == ['docker', 'inspect']:
                return json.dumps({'State': {'Running': True}, 'Image': next(images, 'a' * 64)})
            return self.run_docker(args, timeout)

        agent.run = run
        agent.deploy()
        status = agent.status()
        self.assertEqual(status['phase'], 'failed')
        self.assertEqual(status['failure']['code'], 'rollback_tag_ambiguous')
        self.assertFalse(any(c[:2] == ['docker', 'tag'] for c in self.calls))

    def test_other_docker_failures_keep_their_own_code(self):
        agent = self.agent()

        def run(args, timeout=180):
            if args[:3] == ['docker', 'image', 'inspect'] and args[-1] == m.LOCAL_IMAGE:
                raise m.DeploymentError('docker_unavailable')
            return self.run_docker(args, timeout)

        agent.run = run
        agent.deploy()
        self.assertEqual(agent.status()['failure']['code'], 'docker_unavailable')

    def test_failed_health_restores_previous_image(self):
        agent = self.agent()
        attempts = []
        def readiness(_):
            attempts.append(True)
            if len(attempts) == 1:
                raise RuntimeError('new release unhealthy')
        agent.ready = readiness
        agent.deploy()
        self.assertEqual(agent.status()['phase'], 'rolled_back')
        self.assertEqual(self.calls[-1], ['docker', 'tag', OLD, m.LOCAL_IMAGE])
        self.assertEqual(len(attempts), 2)

    def test_rollback_attempts_all_accounts_and_reports_failure(self):
        self.cfg['targets'].append({'name': 'second', 'compose_file': 'compose.profile.yaml', 'env_file': '.env.second'})
        agent = self.agent()
        checks = []
        def readiness(target):
            checks.append(target['name'])
            raise RuntimeError('not ready')
        agent.ready = readiness
        agent.deploy()
        self.assertEqual(agent.status()['phase'], 'rollback_failed')
        self.assertEqual(checks, ['main', 'main', 'second'])
        self.assertFalse(agent.start())  # Do not erase a failed recovery journal.

    def test_restart_recovers_journal_and_jobs_are_serialized(self):
        agent = self.agent()
        snapshots, tag = agent.snapshot()
        agent.save(phase='activating', snapshots=snapshots, previous_tag=tag)
        recovered = self.agent()
        recovered.lock.acquire()
        self.assertFalse(recovered.start())
        recovered.lock.release()
        recovered.start(recover=True)
        recovered.worker.join(5)
        self.assertEqual(recovered.status()['phase'], 'rolled_back')

    def test_stopped_accounts_stay_stopped(self):
        agent = self.agent()
        original = agent.run
        agent.run = lambda args, **kw: '' if args[-3:] == ['ps', '-q', 'bridge'] else original(args, **kw)
        agent.deploy()
        self.assertEqual(agent.status()['phase'], 'failed')
        self.assertFalse(any('--force-recreate' in c for c in self.calls))

    def test_http_auth_rejects_arbitrary_deployment_input(self):
        agent = self.agent()
        started = []
        agent.start = lambda recover=False: started.append(recover) or True
        server = ThreadingHTTPServer(('127.0.0.1', 0), m.handler(agent, 'test-' + 'a' * 32))
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        def call(method, path, body=None, auth=True):
            connection = HTTPConnection('127.0.0.1', server.server_port, timeout=3)
            try:
                headers = {'Authorization': 'Bearer test-' + 'a' * 32} if auth else {}
                connection.request(method, path, body=body, headers=headers)
                result = connection.getresponse()
                result.read()
                return result.status
            finally:
                connection.close()
        try:
            self.assertEqual(call('POST', '/v1/deploy', auth=False), 401)
            self.assertEqual(call('POST', '/v1/deploy', '{"url":"https://evil.test"}'), 400)
            self.assertEqual(call('POST', '/v1/deploy', '{}'), 202)
            self.assertEqual(call('GET', '/v1/deploy/status'), 200)
            self.assertEqual(call('POST', '/v1/deploy/rollback'), 202)
            self.assertEqual(started, [False, True])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def remote(self, agent):
        now = int(time.time())
        agent.cfg['remote_control'] = {'repository': 'example/mirasim', 'target': 'main', 'enrolled_at': now - 100}
        return {'id': 'e' * 32, 'target': 'main', 'action': 'deploy', 'issued_at': now - 2, 'expires_at': now + 60}

    def test_remote_rejects_wrong_target_expired_future_and_arbitrary_fields(self):
        agent = self.agent()
        valid = self.remote(agent)
        invalid = [{'target': 'other'}, {'expires_at': int(time.time()) - 1},
                   {'issued_at': int(time.time()) + 60}, {'issued_at': 0},
                   {'expires_at': int(time.time()) + 10000}, {'action': 'shell'},
                   {'id': '../etc'}, {'issued_at': True}, {'url': 'https://evil.test'}]
        for override in invalid:
            with self.subTest(override=override), self.assertRaises(ValueError):
                m.validate_remote_command({**valid, **override}, agent.cfg['remote_control'])
        self.assertEqual(m.validate_remote_command(valid, agent.cfg['remote_control']), valid)
        for repository, target in [('example/mirasim', '../main'), ('evil/x/../y', 'main')]:
            with self.assertRaises(ValueError):
                m.remote_url(repository, target)

    def test_remote_consumes_once_across_restart_and_rejects_older_commands(self):
        agent = self.agent()
        data = self.remote(agent)
        poller = m.RemotePoller(agent, fetch=lambda _: data)
        self.assertTrue(poller.once())
        agent.worker.join(5)
        self.assertEqual(agent.status()['phase'], 'succeeded')
        previous_calls = len(self.calls)
        self.assertFalse(poller.once())
        restarted = self.agent()
        self.assertFalse(m.RemotePoller(restarted, fetch=lambda _: data).once())
        old = {**data, 'id': 'f' * 32, 'issued_at': data['issued_at'] - 1}
        self.assertFalse(m.RemotePoller(restarted, fetch=lambda _: old).once())
        self.assertEqual(len(self.calls), previous_calls)

    def test_remote_busy_command_remains_pending_and_network_failure_does_not_deploy(self):
        agent = self.agent()
        data = self.remote(agent)
        poller = m.RemotePoller(agent, fetch=lambda _: data)
        agent.lock.acquire()
        self.assertFalse(poller.once())
        self.assertNotIn('remote_command', agent.state)
        agent.lock.release()
        def offline(_):
            raise OSError('offline')
        with self.assertRaises(OSError):
            m.RemotePoller(agent, fetch=offline).once()
        self.assertFalse(self.calls)
        self.assertTrue(poller.once())
        agent.worker.join(5)

    def test_remote_claim_write_failure_cannot_start_work(self):
        agent = self.agent()
        data = self.remote(agent)
        with patch.object(m, 'atomic_json', side_effect=OSError('disk full')):
            with self.assertRaises(OSError):
                m.RemotePoller(agent, fetch=lambda _: data).once()
        self.assertFalse(self.calls)
        self.assertIsNone(agent.worker)
        self.assertNotIn('remote_command', agent.state)
        self.assertTrue(agent.lock.acquire(blocking=False))
        agent.lock.release()
        self.assertTrue(m.RemotePoller(agent, fetch=lambda _: data).once())
        agent.worker.join(5)

    def test_remote_rollback_uses_existing_recovery_journal(self):
        agent = self.agent()
        data = self.remote(agent)
        data['action'] = 'rollback'
        poller = m.RemotePoller(agent, fetch=lambda _: data)
        self.assertFalse(poller.once())
        agent.deploy()
        self.assertTrue(poller.once())
        agent.worker.join(5)
        self.assertEqual(agent.state['phase'], 'rolled_back')
        self.assertFalse(poller.once())

    def test_enrollment_preserves_keys_profiles_and_rejects_active_deployment(self):
        agent = self.agent()
        cfg_file = self.root / 'agent.json'
        key = self.root / 'key'
        key.write_text('existing-secret')
        self.cfg['token_file'] = str(key)
        m.atomic_json(cfg_file, self.cfg)
        dest = self.root / 'helper.py'
        dest.write_text('old helper')
        args = SimpleNamespace(repository='example/mirasim', target='main')
        with patch.object(m, 'require_linux_root'):
            m.enable_remote(args, run=self.run_docker, config_file=cfg_file, destination=dest)
            first = json.loads(cfg_file.read_text())
            m.enable_remote(args, run=self.run_docker, config_file=cfg_file, destination=dest)
            self.assertEqual(first, json.loads(cfg_file.read_text()))
            self.assertEqual(first['targets'], self.cfg['targets'])
            self.assertEqual(key.read_text(), 'existing-secret')
            agent.save(phase='activating')
            with self.assertRaises(ValueError):
                m.enable_remote(args, run=self.run_docker, config_file=cfg_file, destination=dest)
        self.assertIn(['systemctl', 'restart', 'mirasim-deploy.service'], self.calls)

    def test_command_publisher_only_accepts_named_targets_and_fixed_actions(self):
        spec = importlib.util.spec_from_file_location('issue_command', Path(__file__).parents[1] / 'scripts/issue-deploy-command.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        for target in ['../main', 'main;id', 'main\n', '']:
            with self.assertRaises(ValueError):
                module.make_command(target, 'deploy')
        with self.assertRaises(ValueError):
            module.make_command('main', 'shell')
        remote = {'target': 'main', 'enrolled_at': 90}
        result = module.make_command('main', 'deploy', now=100)
        self.assertEqual(m.validate_remote_command(result, remote, now=101), result)


class HostSelfUpdateTests(DeploymentTests):
    """One web click updates the containers and, from the same verified image, the host tools."""

    def test_success_installs_changed_host_files_backs_up_and_restarts_service(self):
        agent = self.agent()
        agent.deploy()
        status = agent.status()
        self.assertEqual(status['phase'], 'succeeded')
        self.assertTrue(status['host_updated'] and status['host_restart'])
        self.assertEqual((self.host / 'deploy-agent.py').read_bytes(), b'NEW_AGENT = 2\n')
        self.assertEqual((self.host / 'web' / 'app.js').read_bytes(), b'new app')
        self.assertEqual((self.host / 'panel-host.py').read_bytes(), b'PANEL = 1\n')
        backup = Path(agent.state['host_backup'])
        self.assertEqual((backup / 'deploy-agent.py').read_text(), 'OLD_AGENT = 1\n')
        self.assertFalse((backup / 'panel-host.py').exists(), 'files that did not exist before are not backed up')
        stage = next(i for i, c in enumerate(self.calls) if c[:2] == ['docker', 'cp'])
        stop = next(i for i, c in enumerate(self.calls) if c[-2:] == ['stop', 'bridge'])
        self.assertLess(stage, stop, 'host files are staged and validated before any container stops')
        self.assertTrue(any(c[:2] == ['docker', 'rm'] for c in self.calls))
        restart = self.calls[-1]
        self.assertEqual(restart[0], 'systemd-run')
        self.assertEqual(restart[-3:], ['systemctl', 'restart', 'mirasim-deploy.service'])
        self.assertLess(self.calls.index(restart), len(self.calls), 'restart is the very last step')
        self.assertFalse(list((self.root / 'state').glob('stage-*')), 'staging directory removed')

    def test_identical_host_files_skip_install_and_restart(self):
        for name, data in self.image_files.items():
            (self.host / name).parent.mkdir(parents=True, exist_ok=True)
            (self.host / name).write_bytes(data)
        agent = self.agent()
        agent.deploy()
        self.assertEqual(agent.status()['phase'], 'succeeded')
        self.assertFalse(agent.status()['host_updated'])
        self.assertFalse(any(c[0] == 'systemd-run' for c in self.calls))

    def test_unparsable_agent_in_image_fails_before_any_container_or_host_change(self):
        self.image_files['deploy-agent.py'] = b'def broken(:\n'
        agent = self.agent()
        agent.deploy()
        self.assertEqual(agent.status()['phase'], 'failed')
        self.assertEqual((self.host / 'deploy-agent.py').read_text(), 'OLD_AGENT = 1\n')
        self.assertFalse(any(c[-2:] == ['stop', 'bridge'] or c[:2] == ['docker', 'tag'] for c in self.calls))

    def test_rollback_restores_previous_host_tools_and_restarts(self):
        agent = self.agent()
        agent.deploy()
        self.calls = []
        agent.start(recover=True)
        agent.worker.join(5)
        self.assertEqual(agent.status()['phase'], 'rolled_back')
        self.assertEqual((self.host / 'deploy-agent.py').read_text(), 'OLD_AGENT = 1\n')
        self.assertEqual((self.host / 'web' / 'app.js').read_text(), 'old app')
        self.assertFalse((self.host / 'panel-host.py').exists(), 'a file added by the release is removed again')
        self.assertEqual(self.calls[-1][0], 'systemd-run')
        self.assertEqual(agent.status()['host_restored'], list(m.HOST_FILES.keys()))

    def test_container_failure_after_staging_leaves_host_tools_untouched(self):
        agent = self.agent()
        attempts = []
        def readiness(_):
            attempts.append(True)
            if len(attempts) == 1:
                raise RuntimeError('unhealthy')
        agent.ready = readiness
        agent.deploy()
        self.assertEqual(agent.status()['phase'], 'rolled_back')
        self.assertEqual((self.host / 'deploy-agent.py').read_text(), 'OLD_AGENT = 1\n')
        self.assertFalse(any(c[0] == 'systemd-run' for c in self.calls))

    def test_self_update_can_be_disabled(self):
        self.cfg['self_update'] = False
        agent = self.agent()
        agent.deploy()
        self.assertEqual(agent.status()['phase'], 'succeeded')
        self.assertFalse(any(c[:2] in (['docker', 'create'], ['docker', 'cp']) for c in self.calls))
        self.assertEqual((self.host / 'deploy-agent.py').read_text(), 'OLD_AGENT = 1\n')

    def test_recovery_reports_fixed_failure_codes_and_preserves_initial_failure(self):
        agent = self.agent()
        def readiness(target):
            raise m.DeploymentError('bridge_unresponsive')
        agent.ready = readiness
        agent.deploy()
        status = agent.status()
        self.assertEqual(status['failure'], {'step': 'check_health', 'code': 'bridge_unresponsive', 'target': 'main'})
        self.assertEqual(status['recovery_errors'], [{'step': 'restore_health', 'code': 'bridge_unresponsive', 'target': 'main'}])
        self.assertEqual(status['phase'], 'rollback_failed')

    def test_paused_or_upstream_unavailable_is_not_a_failed_code_deployment(self):
        agent = self.agent()
        run = agent.run
        def paused(args, **kw):
            if args[-1] == m.READY_JS:
                return json.dumps({'version': '0.6.0', 'backend': 'relay', 'managed': True, 'reachable': False,
                                   'schedulable': 'off', 'upstream_ready': False})
            return run(args, **kw)
        agent.run = paused
        agent.deploy()
        self.assertEqual(agent.status()['phase'], 'succeeded')
        self.assertEqual(agent.status()['target_health']['main']['schedulable'], 'off')

    def test_remote_command_hmac_verification(self):
        spec = importlib.util.spec_from_file_location('issue_cmd', Path(__file__).parents[1] / 'scripts/issue-deploy-command.py')
        issuer = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(issuer)
        key_file = self.root / 'remote.key'
        secret = 'k' * 64
        key_file.write_text(secret + '\n', encoding='utf-8')
        now = 1_800_000_000
        remote = {'repository': 'example/mirasim', 'target': 'main', 'enrolled_at': now - 10, 'hmac_key_file': str(key_file)}

        signed = issuer.make_command('main', 'deploy', now=now, hmac_key=secret)
        self.assertIn('sig', signed)
        self.assertEqual(m.validate_remote_command(signed, remote, now=now)['sig'], signed['sig'])

        unsigned = issuer.make_command('main', 'deploy', now=now)
        with self.assertRaisesRegex(ValueError, 'signature'):
            m.validate_remote_command(unsigned, remote, now=now)

        tampered = {**signed, 'action': 'rollback'}
        with self.assertRaisesRegex(ValueError, 'signature'):
            m.validate_remote_command(tampered, remote, now=now)

        wrong_key = issuer.make_command('main', 'deploy', now=now, hmac_key='x' * 64)
        with self.assertRaisesRegex(ValueError, 'signature'):
            m.validate_remote_command(wrong_key, remote, now=now)

        # Backward compatibility: when hmac_key_file is not configured, unsigned commands still pass.
        plain_remote = {'repository': 'example/mirasim', 'target': 'main', 'enrolled_at': now - 10}
        self.assertEqual(m.validate_remote_command(unsigned, plain_remote, now=now)['action'], 'deploy')

    def test_stage_host_files_discovers_new_web_asset_from_new_image_manifest(self):
        manifest = json.loads(self.image_files['manifest.json'].decode('utf-8'))
        manifest['panel_assets']['/panel/extra-widget.js'] = ['extra-widget.js', 'text/javascript']
        self.image_files['manifest.json'] = json.dumps(manifest).encode('utf-8')
        self.image_files['web/extra-widget.js'] = b'export const extra = 1;\n'
        agent = self.agent()
        agent.deploy()
        self.assertEqual(agent.status()['phase'], 'succeeded')
        self.assertEqual((self.host / 'web' / 'extra-widget.js').read_bytes(), b'export const extra = 1;\n')

    def test_stage_host_files_rejects_path_traversal_in_new_image_manifest(self):
        manifest = json.loads(self.image_files['manifest.json'].decode('utf-8'))
        manifest['panel_assets']['/panel/evil.js'] = ['../etc/passwd', 'text/javascript']
        self.image_files['manifest.json'] = json.dumps(manifest).encode('utf-8')
        agent = self.agent()
        agent.deploy()
        self.assertEqual(agent.status()['phase'], 'failed')
        self.assertEqual((self.host / 'deploy-agent.py').read_text(), 'OLD_AGENT = 1\n')

    def test_stage_host_files_falls_back_when_older_image_lacks_manifest(self):
        agent = self.agent()
        orig_run = agent.run

        def without_manifest(args, timeout=180):
            if args[:2] == ['docker', 'cp'] and args[2].endswith(':/app/manifest.json'):
                raise m.DeploymentError('docker_operation_failed')
            return orig_run(args, timeout)

        agent.run = without_manifest
        agent.deploy()
        self.assertEqual(agent.status()['phase'], 'succeeded')
        self.assertEqual((self.host / 'deploy-agent.py').read_bytes(), b'NEW_AGENT = 2\n')
        self.assertEqual((self.host / 'web' / 'app.js').read_bytes(), b'new app')
        self.assertFalse((self.host / 'manifest.json').exists())

    def test_snapshot_reports_specific_actionable_codes(self):
        # 1. No running bridge targets
        agent = self.agent()
        orig = agent.run
        agent.run = lambda args, **kw: '' if args[-3:] == ['ps', '-q', 'bridge'] else orig(args, **kw)
        agent.deploy()
        self.assertEqual(agent.status()['failure'], {'step': 'snapshot', 'code': 'no_running_targets'})

        # 2. Non-standard image tag in compose.yaml
        agent = self.agent()
        orig = agent.run
        agent.run = lambda args, **kw: (
            json.dumps({'name': 'main', 'services': {'bridge': {'image': 'ghcr.io/custom:latest'}}})
            if args[-3:] == ['config', '--format', 'json'] else orig(args, **kw)
        )
        agent.deploy()
        self.assertEqual(agent.status()['failure'], {'step': 'snapshot', 'code': 'nonstandard_image'})

        # 3. Multiple bridge containers for one target
        agent = self.agent()
        orig = agent.run
        agent.run = lambda args, **kw: ('a' * 64 + '\n' + 'b' * 64) if args[-3:] == ['ps', '-q', 'bridge'] else orig(args, **kw)
        agent.deploy()
        self.assertEqual(agent.status()['failure'], {'step': 'snapshot', 'code': 'multiple_bridge_containers'})

        # 4. Duplicate Compose project name across two targets
        self.cfg['targets'] = [
            {'name': 'main', 'compose_file': 'compose.yaml'},
            {'name': 'second', 'compose_file': 'compose.profile.yaml', 'env_file': '.env.second'},
        ]
        agent = self.agent()
        orig = agent.run
        agent.run = lambda args, **kw: (
            json.dumps({'name': 'same-project', 'services': {'bridge': {'image': m.LOCAL_IMAGE}}})
            if args[-3:] == ['config', '--format', 'json'] else orig(args, **kw)
        )
        agent.deploy()
        self.assertEqual(agent.status()['failure'], {'step': 'snapshot', 'code': 'duplicate_compose_project'})

    def test_failed_deploy_and_startup_clean_up_stage_directories(self):
        agent = self.agent()
        orig = agent.run
        # Fail at snapshot AFTER stage_host_files already created stage-<job>.
        agent.run = lambda args, **kw: '' if args[-3:] == ['ps', '-q', 'bridge'] else orig(args, **kw)
        agent.deploy()
        self.assertEqual(agent.status()['phase'], 'failed')
        self.assertFalse(list((self.root / 'state').glob('stage-*')), 'failed deploy must remove its stage directory')

        # Orphaned stage directory from a sudden crash is swept on startup.
        orphan = self.root / 'state' / 'stage-orphan123'
        orphan.mkdir(parents=True, exist_ok=True)
        (orphan / 'deploy-agent.py').write_text('stale')
        agent.cleanup_stale_stages()
        self.assertFalse(orphan.exists())
        self.assertTrue((self.root / 'state' / 'state.json').exists())

    def test_prune_old_images_keeps_active_and_rollback_images(self):
        active_id = 'sha256:' + 'c' * 64
        stale_1 = 'sha256:' + '1' * 64
        stale_2 = 'sha256:' + '2' * 64
        removed = []
        active_tagged = False

        agent = self.agent()
        orig = agent.run

        def run(args, timeout=180):
            nonlocal active_tagged
            if args[:2] == ['docker', 'tag'] and args[-1] == m.LOCAL_IMAGE:
                active_tagged = True
            if args[:3] == ['docker', 'image', 'inspect'] and args[-1] == m.LOCAL_IMAGE:
                return active_id if active_tagged else OLD
            if args[:2] == ['docker', 'images']:
                return '\n'.join([active_id, OLD, stale_1, stale_2, stale_1])
            if args[:3] == ['docker', 'image', 'rm']:
                self.assertNotIn('-f', args)
                self.assertNotIn('--force', args)
                removed.append(args[3])
                return ''
            return orig(args, timeout)

        agent.run = run
        agent.deploy()
        self.assertEqual(agent.status()['phase'], 'succeeded')
        self.assertEqual(removed, [stale_1, stale_2])
        self.assertNotIn(OLD, removed, 'rollback tag must never be pruned')
        self.assertNotIn(active_id, removed, 'active image must never be pruned')

        # Opting out via prune_old_images=False skips pruning completely.
        removed.clear()
        active_tagged = False
        self.cfg['prune_old_images'] = False
        agent2 = self.agent()
        agent2.run = run
        agent2.deploy()
        self.assertEqual(agent2.status()['phase'], 'succeeded')
        self.assertEqual(removed, [])

    def test_legacy_pre_manifest_docker_cp_path_missing_and_symlink_rejection(self):
        # 1. command() classifies Docker's "No such container:path" and "Could not find the file"
        # as path_missing, while preserving real "No such container" as container_missing.
        fake_res = SimpleNamespace(returncode=1, stdout='', stderr='Error: No such container:path: abc:/app/manifest.json')
        with patch.object(subprocess, 'run', return_value=fake_res):
            with self.assertRaises(m.DeploymentError) as cm:
                m.command(['docker', 'cp', 'abc:/app/manifest.json', 'x'])
        self.assertEqual(cm.exception.code, 'path_missing')

        fake_res2 = SimpleNamespace(returncode=1, stdout='', stderr='Error response from daemon: Could not find the file /app/manifest.json in container abc')
        with patch.object(subprocess, 'run', return_value=fake_res2):
            with self.assertRaises(m.DeploymentError) as cm2:
                m.command(['docker', 'cp', 'abc:/app/manifest.json', 'x'])
        self.assertEqual(cm2.exception.code, 'path_missing')

        fake_res3 = SimpleNamespace(returncode=1, stdout='', stderr='Error: No such container: abc')
        with patch.object(subprocess, 'run', return_value=fake_res3):
            with self.assertRaises(m.DeploymentError) as cm3:
                m.command(['docker', 'inspect', 'abc'])
        self.assertEqual(cm3.exception.code, 'container_missing')

        # 2. stage_host_files falls back cleanly on path_missing (older Docker <= v0.11.0 upgrade hop).
        agent = self.agent()
        orig_run = agent.run

        def path_missing_manifest(args, timeout=180):
            if args[:2] == ['docker', 'cp'] and args[2].endswith(':/app/manifest.json'):
                raise m.DeploymentError('path_missing')
            return orig_run(args, timeout)

        agent.run = path_missing_manifest
        agent.deploy()
        self.assertEqual(agent.status()['phase'], 'succeeded')
        self.assertEqual((self.host / 'deploy-agent.py').read_bytes(), b'NEW_AGENT = 2\n')

        # 3. stage_host_files rejects symlinks copied out of a container image.
        agent2 = self.agent()
        with patch.object(Path, 'is_symlink', return_value=True):
            agent2.deploy()
        self.assertEqual(agent2.status()['phase'], 'failed')

    def test_rollback_guards_missing_backup_and_assigns_fresh_job_id(self):
        agent = self.agent()
        self.assertTrue(agent.start())
        agent.worker.join(5)
        self.assertEqual(agent.status()['phase'], 'succeeded')
        deploy_job_id = agent.state['job_id']
        backup_dir = Path(agent.state['host_backup'])
        shutil.rmtree(backup_dir)

        # Missing backup directory must fail restore_host_files WITHOUT deleting installed host files.
        with self.assertRaises(m.DeploymentError) as cm:
            agent.restore_host_files()
        self.assertEqual(cm.exception.code, 'host_backup_missing')
        self.assertTrue((self.host / 'deploy-agent.py').exists())
        self.assertTrue((self.host / 'panel-host.py').exists())

        # Local rollback assigns a new job_id and sets phase='rolling_back' immediately.
        agent.save(host_backup=None, host_changed=[])
        started = agent.start(recover=True)
        self.assertTrue(started)
        rollback_job_id = agent.state['job_id']
        self.assertNotEqual(rollback_job_id, deploy_job_id)
        agent.worker.join(5)
        self.assertEqual(agent.status()['phase'], 'rolled_back')

        # Rollback is refused when previous_tag is absent from state.
        agent.save(previous_tag=None)
        self.assertFalse(agent.start(recover=True))

    def test_prune_old_images_handles_prefix_normalization_and_short_ids(self):
        active_hex = 'c' * 64
        old_hex = 'b' * 64
        stale_id = 'sha256:' + '9' * 64
        removed = []
        agent = self.agent()
        orig = agent.run

        def run(args, timeout=180):
            if args[:3] == ['docker', 'image', 'inspect'] and args[-1] == m.LOCAL_IMAGE:
                return 'sha256:' + active_hex
            if args[:2] == ['docker', 'images']:
                # Mix unprefixed full id, 12-char short id, prefixed id, and a stale image.
                return '\n'.join([active_hex, old_hex[:12], 'sha256:' + old_hex, stale_id])
            if args[:3] == ['docker', 'image', 'rm']:
                removed.append(args[3])
                return ''
            return orig(args, timeout)

        agent.run = run
        pruned = agent.prune_old_images(snapshots=[{'target': {'name': 'main'}, 'image': old_hex}], previous_tag=old_hex)
        self.assertEqual(pruned, [stale_id])
        self.assertEqual(removed, [stale_id])

    def test_http_rejects_duplicate_content_length_and_unicode_digits(self):
        agent = self.agent()
        agent.start = lambda recover=False: True
        server = ThreadingHTTPServer(('127.0.0.1', 0), m.handler(agent, 'test-' + 'a' * 32))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with socket.create_connection(('127.0.0.1', server.server_port), timeout=3) as s:
                s.sendall(
                    b'POST /v1/deploy HTTP/1.1\r\n'
                    b'Host: 127.0.0.1\r\n'
                    b'Authorization: Bearer test-' + b'a' * 32 + b'\r\n'
                    b'Content-Length: 2\r\n'
                    b'Content-Length: 2\r\n'
                    b'Connection: close\r\n\r\n{}'
                )
                resp = s.recv(4096)
            self.assertIn(b' 400 ', resp)

            # Non-ASCII superscript digit in Content-Length on unauthorized request must not crash discard_body.
            with socket.create_connection(('127.0.0.1', server.server_port), timeout=3) as s:
                s.sendall(
                    b'POST /v1/deploy HTTP/1.1\r\n'
                    b'Host: 127.0.0.1\r\n'
                    b'Content-Length: \xc2\xb2\r\n'
                    b'Connection: close\r\n\r\n'
                )
                resp2 = s.recv(4096)
            self.assertIn(b' 401 ', resp2)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(2)

    def test_remote_validation_issuer_and_installer_edge_cases(self):
        # 1. Dot-segment GitHub repository names are rejected in deploy-agent and issue-deploy-command.
        for bad_repo in ['../evil', 'owner/..', './repo', '../..', 'owner/.']:
            with self.assertRaises(ValueError):
                m.remote_url(bad_repo, 'main')

        issuer_spec = importlib.util.spec_from_file_location('issue_cmd_edge', Path(__file__).parents[1] / 'scripts/issue-deploy-command.py')
        issuer = importlib.util.module_from_spec(issuer_spec)
        issuer_spec.loader.exec_module(issuer)
        for bad_repo in ['../evil', 'owner/..', '../..']:
            with self.assertRaises(ValueError):
                issuer.publish(bad_repo, 'tok', 'main', 'deploy')
        with self.assertRaises(ValueError):
            issuer.publish('example/mirasim', 'tok\r\nInjected: 1', 'main', 'deploy')
        with self.assertRaises(ValueError):
            issuer.make_command('main', 'deploy', now=True)

        # 2. Non-string remote command id and empty hmac_key_file are rejected.
        now = int(time.time())
        remote = {'repository': 'example/mirasim', 'target': 'main', 'enrolled_at': now - 10}
        with self.assertRaises(ValueError):
            m.validate_remote_command({
                'id': 10 ** 31, 'target': 'main', 'action': 'deploy',
                'issued_at': now - 1, 'expires_at': now + 60,
            }, remote, now=now)
        with self.assertRaises(ValueError):
            m.validate_remote_command({
                'id': 'a' * 32, 'target': 'main', 'action': 'deploy',
                'issued_at': now - 1, 'expires_at': now + 60,
            }, {**remote, 'hmac_key_file': ''}, now=now)

        # 3. install-panel.py strict origin validation and atomic file write helper.
        inst_spec = importlib.util.spec_from_file_location('install_panel_edge', Path(__file__).parents[1] / 'scripts/install-panel.py')
        installer = importlib.util.module_from_spec(inst_spec)
        inst_spec.loader.exec_module(installer)
        for bad_origin in ['https://@example.com', 'https://:pass@example.com', 'https://:443', 'https://example.com:99999', 'https://example.com\n']:
            with self.assertRaises(ValueError):
                installer.origin(bad_origin)
        target_file = self.root / 'atomic_out' / 'panel-host.py'
        installer._write_atomic_file(target_file, b'CONTENT = 1\n', 0o644)
        self.assertEqual(target_file.read_bytes(), b'CONTENT = 1\n')
        self.assertEqual(list(target_file.parent.glob('*.tmp')), [])


@unittest.skipUnless(shutil.which('node'), 'Node needed to execute the real readiness probe')
class ReadinessProbeTests(unittest.TestCase):
    def test_real_probe_accepts_local_status_without_requiring_upstream_and_rejects_invalid_response(self):
        payload = {'version': '0.8.3', 'backend': 'relay', 'relay': {'ready': False},
                   'sub2api': {'managed': False, 'reachable': False, 'schedulable': 'off'}}
        response_code = 200
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(response_code)
                self.end_headers()
                self.wfile.write(json.dumps(payload).encode())
            def log_message(self, *_):
                pass
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever); thread.start()
        try:
            with tempfile.TemporaryDirectory() as directory:
                file = Path(directory) / 'config.json'
                file.write_text(json.dumps({'listen': {'host': '127.0.0.1', 'port': server.server_port}, 'bridge_secret': 'hidden-secret'}))
                env = {**os.environ, 'MIRASIM_CONFIG': str(file), 'MIRASIM_LISTEN_HOST': '127.0.0.1', 'MIRASIM_LISTEN_PORT': str(server.server_port)}
                def probe():
                    return subprocess.run(['node', '-e', m.READY_JS], env=env, capture_output=True, text=True, timeout=8)
                result = probe()
                self.assertEqual(result.returncode, 0)
                self.assertFalse(json.loads(result.stdout)['upstream_ready'])
                self.assertNotIn('hidden-secret', result.stdout)
                payload.update(backend='session', keepalive={'ready': True})
                self.assertEqual(probe().returncode, 0, 'session backend does not have relay.ready')
                payload.update(backend='space', space={'ready': True})
                space_result = probe()
                self.assertEqual(space_result.returncode, 0, 'space backend must pass readiness probe')
                self.assertTrue(json.loads(space_result.stdout)['upstream_ready'])
                response_code = 503
                self.assertNotEqual(probe().returncode, 0)
                response_code = 200
                payload.clear()
                self.assertNotEqual(probe().returncode, 0, 'empty success object is not a working bridge')
        finally:
            server.shutdown(); server.server_close(); thread.join()


if __name__ == '__main__':
    unittest.main()
