import importlib.util
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch
import test_network_deploy as fixtures
m = fixtures.m

spec = importlib.util.spec_from_file_location('panel_host', Path(__file__).parents[1] / 'scripts/panel-host.py')
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)


class PanelHostTests(unittest.TestCase):
    def setUp(self):
        self.fixture = fixtures.DeploymentTests()
        self.fixture.setUp()
        self.agent = self.fixture.agent()
        self.agent.cfg['panel'] = {'origin': 'https://panel.example'}

    def tearDown(self):
        self.fixture.tearDown()

    def test_http_origin_auth_and_no_arbitrary_commands(self):
        def reject_unknown(target, op, data):
            if op == 'shell':
                raise ValueError('未知管理操作')
            return {'ok': True}
        cls = p.handler(self.agent, 'a' * 64, m.handler(self.agent, 'b' * 64), m.atomic_json, bridge_call=reject_unknown)
        server = ThreadingHTTPServer(('127.0.0.1', 0), cls)
        thread = threading.Thread(target=server.serve_forever); thread.start()
        def call(data, origin='https://panel.example', key='a' * 64):
            c = HTTPConnection('127.0.0.1', server.server_port, timeout=3)
            c.request('POST', '/panel/api', json.dumps(data), {'Content-Type': 'application/json', 'Origin': origin, 'X-Panel-Key': key})
            r = c.getresponse(); result = (r.status, json.loads(r.read())); c.close(); return result
        try:
            self.assertEqual(call({'operation': 'targets'})[0], 200)
            self.assertEqual(call({'operation': 'targets'}, key='b' * 64)[0], 401)
            self.assertEqual(call({'operation': 'deploy'}, origin='https://evil.test')[0], 403)
            self.assertEqual(call({'operation': 'shell', 'data': {'cmd': 'id'}})[0], 400)
            self.assertEqual(call({'operation': '../etc', 'data': {}})[0], 400)
            self.assertEqual(call({'operation': '_ops', 'data': {}})[0], 400)
            self.assertEqual(call({'operation': 'profile/info', 'data': {'profile': 'second'}})[0], 400)
            self.assertFalse(self.fixture.calls)
        finally:
            server.shutdown(); server.server_close(); thread.join()

    def test_release_check_is_cached_readonly_and_hides_errors(self):
        calls = []
        def fetch(url, repository):
            calls.append((url, repository))
            return {'version': '9.9.9', 'image': repository + '@sha256:' + '0' * 64}
        self.agent.fetch = fetch
        console = p.Console(self.agent, m.atomic_json)
        self.assertEqual(console.call({'operation': 'release/check'})['latest'], '9.9.9')
        self.assertEqual(console.call({'operation': 'release/check'})['latest'], '9.9.9')
        self.assertEqual(len(calls), 1, 'second check within 60 s is served from cache')
        self.assertEqual(calls[0][0], self.agent.cfg['manifest_url'])
        self.assertFalse(self.fixture.calls, 'no Docker command is run')
        fresh = console.call({'operation': 'release/check', 'data': {'force': True}})
        self.assertEqual(len(calls), 2, 'manual refresh bypasses the 60 second cache')
        self.assertFalse(fresh['cached'])
        self.assertEqual(fresh['source'], {'kind': 'custom'})
        console.release_cache = None
        self.agent.fetch = lambda *_: (_ for _ in ()).throw(OSError('network detail'))
        with self.assertRaisesRegex(ValueError, 'Release manifest unavailable'):
            console.call({'operation': 'release/check'})

    def test_follow_latest_preserves_installed_config_and_cannot_change_repository(self):
        self.agent.cfg['manifest_url'] = 'https://github.com/example/mirasim/releases/download/v0.8.2/deploy.json'
        file = self.fixture.root / 'host-config.json'
        stored = {**self.agent.cfg, 'panel': {'origin': 'https://panel.example', 'token_file': 'keep-panel-key'}}
        m.atomic_json(file, stored)
        self.agent.cfg['_config_file'] = str(file)
        console = p.Console(self.agent, m.atomic_json)
        self.agent.lock.acquire()
        try:
            with self.assertRaisesRegex(ValueError, 'Wait'):
                console.call({'operation': 'release/follow-latest', 'data': {'confirm': True}})
        finally:
            self.agent.lock.release()
        with self.assertRaises(ValueError):
            console.call({'operation': 'release/follow-latest', 'data': {'confirm': True, 'url': 'https://evil.test'}})
        result = console.call({'operation': 'release/follow-latest', 'data': {'confirm': True}})
        self.assertEqual(result['source']['kind'], 'github_latest')
        after = json.loads(file.read_text())
        self.assertEqual(after, {**stored, 'manifest_url': 'https://github.com/example/mirasim/releases/latest/download/deploy.json'})

    def test_failed_recovery_keeps_diagnostics_readable_but_blocks_mutations(self):
        self.agent.save(phase='rollback_failed')
        calls = []
        console = p.Console(self.agent, m.atomic_json, bridge_call=lambda target, op, data: calls.append((target['name'], op, data)) or {'ok': True})
        for op in ['status', 'summary', 'models', 'profiles', 'groups', 'accounts', 'logs']:
            self.assertTrue(console.call({'operation': op})['ok'])
        self.assertEqual(len(calls), 7)
        for op in ['login/start', 'account/host', 'settings', 'start']:
            with self.assertRaisesRegex(ValueError, 'Recover the failed rollback'):
                console.call({'operation': op})

    def test_deploy_audit_reports_acceptance_not_completion(self):
        self.agent.start = lambda recover=False: True
        console = p.Console(self.agent, m.atomic_json)
        self.assertTrue(console.call({'operation': 'deploy'})['accepted'])
        self.assertEqual(console.events[-1]['action'], 'deploy/requested')

    def test_github_is_forwarded_without_replacing_the_provider(self):
        calls = []
        console = p.Console(self.agent, m.atomic_json, bridge_call=lambda target, op, data: calls.append((target['name'], op, data)) or {})
        console.call({'operation': 'login/start', 'data': {'hosted': True, 'profile': 'github-account', 'provider': 'github'}})
        self.assertEqual(calls[0][2]['provider'], 'github')

    def test_import_uses_main_topology_mutation_lock_and_safe_audit(self):
        calls = []
        console = p.Console(self.agent, m.atomic_json, bridge_call=lambda target, op, data: calls.append((target['name'], op, data)) or {'saved': True})
        console.topology = lambda: ({}, 'sub2-default')
        data = {'profile': 'imported', 'hosted': False, 'port': 9000, 'credential': {'access_token': 'PRIVATE'}}
        self.assertTrue(console.call({'operation': 'account/import', 'data': data})['saved'])
        self.assertEqual(calls[0][2]['public_base_url'], 'http://mirasim-imported:8787')
        self.assertNotIn('PRIVATE', json.dumps(console.events))
        with self.assertRaisesRegex(ValueError, 'main account'):
            console.call({'operation': 'account/import', 'target': 'second', 'data': data})
        self.agent.lock.acquire()
        try:
            with self.assertRaises(ValueError):
                console.call({'operation': 'account/import', 'data': data})
        finally:
            self.agent.lock.release()

    def test_usage_read_is_available_during_deployment_and_pricing_is_a_mutation(self):
        calls = []
        console = p.Console(self.agent, m.atomic_json, bridge_call=lambda target, op, data: calls.append((target['name'], op, data)) or {'ok': True})
        self.agent.lock.acquire()
        try:
            self.assertTrue(console.call({'operation': 'usage', 'data': {'account': 'second', 'days': 7}})['ok'])
            self.assertEqual(calls[0][2]['account'], 'second')
            with self.assertRaises(ValueError):
                console.call({'operation': 'usage/pricing', 'data': {'model': 'test', 'rates': {}}})
        finally:
            self.agent.lock.release()
        self.assertTrue(console.call({'operation': 'usage/pricing', 'data': {'model': 'test', 'rates': {}}})['ok'])

    def test_repair_preserves_container_snapshots_but_does_not_restore_stale_host_code(self):
        spec = importlib.util.spec_from_file_location('install_panel', Path(__file__).parents[1] / 'scripts/install-panel.py')
        installer = importlib.util.module_from_spec(spec); spec.loader.exec_module(installer)
        snapshots, tag = self.agent.snapshot()
        self.agent.save(phase='rollback_failed', snapshots=snapshots, previous_tag=tag, host_backup='old-host', host_changed=['deploy-agent.py'])
        installer.prepare_recovery(self.agent)
        self.assertEqual(self.agent.state['phase'], 'rolling_back')
        self.assertEqual(self.agent.state['snapshots'], snapshots)
        self.assertEqual(self.agent.state['previous_tag'], tag)
        self.assertIsNone(self.agent.state['host_backup'])
        self.assertEqual(self.agent.state['host_changed'], [])
        with self.assertRaisesRegex(ValueError, 'Repair requires'):
            installer.prepare_recovery(self.agent)

    def test_reauth_state_is_a_read_and_reaches_the_bridge(self):
        calls = []
        console = p.Console(self.agent, m.atomic_json, bridge_call=lambda target, op, data: calls.append((target['name'], op, data)) or {'needs_reauth': False})
        self.agent.lock.acquire()
        try:
            result = console.call({'operation': 'reauth', 'data': {'account': 'main'}})
        finally:
            self.agent.lock.release()
        self.assertEqual(result, {'needs_reauth': False})
        self.assertEqual(calls[0][1], 'reauth', 'forwarded to the bridge, not answered on the host')
        self.assertFalse(self.agent.lock.locked(), 'a read must never hold the mutation mutex')

    def test_single_source_of_truth_removes_duplicate_allowlist_and_panel_bridge(self):
        root = Path(__file__).parents[1]
        self.assertFalse(hasattr(p, 'OPERATIONS'), 'panel-host.py must not maintain a duplicate OPERATIONS allowlist')
        self.assertFalse(hasattr(p, 'READ_OPERATIONS'), 'panel-host.py must not maintain a duplicate READ_OPERATIONS allowlist')
        self.assertFalse(hasattr(p, 'command_input'), 'panel-host.py must not shell out via command_input')
        host_src = (root / 'scripts/panel-host.py').read_text(encoding='utf-8')
        self.assertNotIn('panel-bridge.js', host_src)
        self.assertNotIn('import subprocess', host_src)
        self.assertNotIn('subprocess.run', host_src)
        self.assertFalse((root / 'scripts/panel-bridge.js').exists(), 'scripts/panel-bridge.js should be removed')

        panel_ops = set()
        for handler_file in sorted((root / 'lib').glob('panel-*.js')):
            src = handler_file.read_text(encoding='utf-8')
            for quoted, bare in re.findall(r"^\s+async\s+(?:'([a-z][a-z0-9/-]*)'|([a-z][a-z0-9_-]*))\s*\(", src, re.M):
                panel_ops.add(quoted or bare)
        browser_ops = set()
        for js_file in (root / 'web').glob('*.js'):
            browser_ops.update(re.findall(r"api\('([a-z][a-z/-]*)'", js_file.read_text(encoding='utf-8')))
        self.assertTrue(panel_ops and browser_ops, 'sanity: operation names were parsed')
        console_ops = browser_ops & panel_ops
        self.assertIn('reauth', console_ops)
        self.assertNotIn('profile/info', browser_ops)
        self.assertEqual(console_ops - (panel_ops - p.HOST_INTERNAL_OPS), set())

        if shutil.which('node'):
            out = subprocess.check_output(
                ['node', '-e', "const p = require('./lib/panel'); console.log(JSON.stringify({ops: p.OPERATIONS, read: p.READ_OPS}));"],
                cwd=str(root),
                text=True,
            )
            meta = json.loads(out)
            self.assertEqual(set(meta['ops']), panel_ops - p.HOST_INTERNAL_OPS)
            self.assertEqual(console_ops - set(meta['ops']), set())
            self.assertNotIn('profile/info', meta['ops'])
            self.assertEqual(set(meta['read']), p.FALLBACK_READ_OPS)

    def test_background_read_does_not_block_oauth_completion_or_release_mutation_lock(self):
        reading, finish = threading.Event(), threading.Event()
        def bridge(target, op, data):
            if op == 'summary':
                reading.set(); finish.wait(3)
            return {'stage': 'saved'}
        console = p.Console(self.agent, m.atomic_json, bridge_call=bridge)
        thread = threading.Thread(target=lambda: console.call({'operation': 'summary'}))
        thread.start()
        try:
            self.assertTrue(reading.wait(2))
            self.assertFalse(self.agent.lock.locked(), 'refresh must not acquire mutation mutex')
            self.assertEqual(console.call({'operation': 'login/complete'})['stage'], 'saved')
            self.agent.lock.acquire()
            try:
                self.assertEqual(console.call({'operation': 'login/status'})['stage'], 'saved')
                self.assertTrue(self.agent.lock.locked(), 'read must not release another operation lock')
                with self.assertRaises(ValueError):
                    console.call({'operation': 'login/complete'})
            finally:
                self.agent.lock.release()
        finally:
            finish.set(); thread.join(3)

    def test_bridge_call_forwards_payload_and_checks_target(self):
        calls = []
        console = p.Console(self.agent, m.atomic_json, bridge_call=lambda target, op, data: calls.append((target['name'], op, data)) or {})
        console.call({'operation': 'login/complete', 'data': {'id': 'abc', 'code': '123456'}})
        self.assertEqual(calls[0][1], 'login/complete')
        self.assertEqual(calls[0][2]['code'], '123456')
        with self.assertRaises(ValueError):
            console.call({'operation': 'status', 'target': '../bad'})
        self.agent.lock.acquire()
        with self.assertRaises(ValueError):
            console.call({'operation': 'start'})
        self.agent.lock.release()

    def test_attach_uses_fixed_volume_network_image_and_preserves_target_config(self):
        self.agent.cfg['_config_file'] = str(self.fixture.root / 'agent.json')
        console = p.Console(self.agent, m.atomic_json)
        resolved = {'services': {'bridge': {'image': 'mirasim-bridge:local', 'volumes': [{'type': 'volume', 'source': 'data', 'target': '/data'}]}}, 'networks': {'upstream': {'name': 'sub2_default'}}, 'volumes': {'data': {'name': 'mirasim-bridge_data'}}}
        console.topology = lambda: (resolved, 'sub2_default')
        console.bridge = lambda *_: {'port': 8787, 'public_base_url': 'http://mirasim-second:8787'}
        out = console.call({'operation': 'attach', 'data': {'profile': 'second'}})
        self.assertTrue(out['started'])
        saved = json.loads((self.fixture.root / 'panel-profile-second.json').read_text())
        self.assertEqual(saved['services']['bridge']['image'], m.LOCAL_IMAGE)
        self.assertEqual(saved['services']['bridge']['environment']['MIRASIM_CONFIG'], '/data/profiles/second/config.json')
        self.assertNotIn('docker.sock', json.dumps(saved))
        self.assertEqual(len(json.loads(Path(self.agent.cfg['_config_file']).read_text())['targets']), 2)
        with self.assertRaises(ValueError):
            console.call({'operation': 'attach', 'data': {'profile': 'second'}})

    def test_login_target_and_topology_are_not_caller_controlled(self):
        console = p.Console(self.agent, m.atomic_json)
        console.topology = lambda: ({}, 'network')
        x = console.login_options({'profile': 'third', 'public_base_url': 'https://evil.test', 'port': 22})
        self.assertEqual(x['public_base_url'], 'http://mirasim-third:8787')
        for value in ['../bad', 'main', 'bad\n', None]:
            with self.assertRaises(ValueError):
                console.login_options({'profile': value})

    def test_endpoint_discovery_topologies_and_mounted_panel_key(self):
        data_dir = self.fixture.root / 'volume_data'
        profile_dir = data_dir / 'profiles' / 'second'
        profile_dir.mkdir(parents=True)
        main_key = '1' * 64
        prof_key = '2' * 64
        (data_dir / '.panel-key').write_text(main_key + '\n', encoding='utf-8')
        (profile_dir / '.panel-key').write_text(prof_key + '\n', encoding='utf-8')
        (profile_dir / 'config.json').write_text(json.dumps({'listen': {'port': 8799}}), encoding='utf-8')

        inspect_payload = {}
        exec_key = '3' * 64
        def fake_run(args, timeout=180):
            self.fixture.calls.append(args)
            if args[:2] == ['docker', 'compose'] and args[-3:] == ['ps', '-q', 'bridge']:
                return 'c' * 64
            if args[:2] == ['docker', 'inspect']:
                return json.dumps(inspect_payload)
            if args[:2] == ['docker', 'compose'] and 'exec' in args:
                return exec_key
            return ''
        self.agent.run = fake_run
        console = p.Console(self.agent, m.atomic_json)

        # 1. Standard bridge network with profile MIRASIM_CONFIG and mounted /data
        inspect_payload = {
            'State': {'Running': True},
            'Config': {'Env': ['MIRASIM_CONFIG=/data/profiles/second/config.json']},
            'Mounts': [{'Destination': '/data', 'Source': str(data_dir)}],
            'HostConfig': {'NetworkMode': 'mirasim-bridge_upstream'},
            'NetworkSettings': {'Ports': {}, 'Networks': {
                'mirasim-bridge_egress': {'IPAddress': '172.19.0.4'},
                'mirasim-bridge_upstream': {'IPAddress': '172.18.0.9'},
            }},
        }
        ep = console.resolve_bridge_endpoint({'name': 'second', 'compose_file': 'compose.profile.yaml'})
        self.assertEqual((ep['host'], ep['port'], ep['panel_key']), ('172.18.0.9', 8799, prof_key))
        self.assertFalse(any('exec' in c for c in self.fixture.calls), 'mounted .panel-key avoids docker exec')

        # 2. Host network mode with 0.0.0.0 bind -> 127.0.0.1 and env listen port
        self.fixture.calls.clear()
        inspect_payload = {
            'State': {'Running': True},
            'Config': {'Env': ['MIRASIM_CONFIG=/data/config.json', 'MIRASIM_LISTEN_HOST=0.0.0.0', 'MIRASIM_LISTEN_PORT=9123']},
            'Mounts': [{'Destination': '/data', 'Source': str(data_dir)}],
            'HostConfig': {'NetworkMode': 'host'},
            'NetworkSettings': {'Ports': {}, 'Networks': {}},
        }
        ep = console.resolve_bridge_endpoint({'name': 'main', 'compose_file': 'compose.yaml'})
        self.assertEqual((ep['host'], ep['port'], ep['panel_key']), ('127.0.0.1', 9123, main_key))

        # 3. Published loopback port on bridge network
        inspect_payload = {
            'State': {'Running': True},
            'Config': {'Env': ['MIRASIM_CONFIG=/data/config.json']},
            'Mounts': [{'Destination': '/data', 'Source': str(data_dir)}],
            'HostConfig': {'NetworkMode': 'bridge'},
            'NetworkSettings': {'Ports': {'8787/tcp': [{'HostIp': '127.0.0.1', 'HostPort': '18787'}]}, 'Networks': {'bridge': {'IPAddress': '172.17.0.2'}}},
        }
        ep = console.resolve_bridge_endpoint({'name': 'main', 'compose_file': 'compose.yaml'})
        self.assertEqual((ep['host'], ep['port'], ep['panel_key']), ('127.0.0.1', 18787, main_key))

        # 4. Fallback docker compose exec when .panel-key is not locally readable
        (data_dir / '.panel-key').unlink()
        ep = console.resolve_bridge_endpoint({'name': 'main', 'compose_file': 'compose.yaml'})
        self.assertEqual(ep['panel_key'], exec_key)
        self.assertTrue(any('exec' in c for c in self.fixture.calls))

        # 5. Stopped or missing container fails cleanly
        inspect_payload['State']['Running'] = False
        with self.assertRaisesRegex(ValueError, 'not running'):
            console.resolve_bridge_endpoint({'name': 'main', 'compose_file': 'compose.yaml'})
        self.agent.run = lambda *_, **__: ''
        with self.assertRaisesRegex(ValueError, 'not running'):
            console.resolve_bridge_endpoint({'name': 'main', 'compose_file': 'compose.yaml'})

    def test_local_http_forwarding_ops_metadata_and_unknown_op_rejection(self):
        data_dir = self.fixture.root / 'http_data'
        data_dir.mkdir()
        panel_key = 'a' * 64
        (data_dir / '.panel-key').write_text(panel_key + '\n', encoding='utf-8')
        seen = []

        class MockBridgeHandler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass
            def do_POST(self):
                length = int(self.headers.get('Content-Length', '0'))
                payload = json.loads(self.rfile.read(length) or b'{}')
                if self.headers.get('X-Panel-Key') != panel_key:
                    self.send_response(403); self.end_headers()
                    return self.wfile.write(b'{"error":"forbidden"}')
                op = self.path.removeprefix('/__panel/')
                seen.append((op, payload))
                if op == '_ops':
                    out = {'ok': True, 'operations': ['summary', 'status', 'settings'], 'read_operations': ['summary', 'status']}
                    code = 200
                elif op == 'summary':
                    out = {'account_name': 'mira-main'}
                    code = 200
                elif op == 'profile/info':
                    out = {'port': 8787, 'public_base_url': 'http://mirasim-second:8787'}
                    code = 200
                elif op == 'settings':
                    out = {'error': '并发参数无效'}
                    code = 400
                else:
                    out = {'error': '未知管理操作'}
                    code = 400
                raw = json.dumps(out).encode('utf-8')
                self.send_response(code)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        bridge = ThreadingHTTPServer(('127.0.0.1', 0), MockBridgeHandler)
        bt = threading.Thread(target=bridge.serve_forever); bt.start()
        try:
            def fake_run(args, timeout=180):
                self.fixture.calls.append(args)
                if args[:2] == ['docker', 'compose'] and args[-3:] == ['ps', '-q', 'bridge']:
                    return 'd' * 64
                if args[:2] == ['docker', 'inspect']:
                    return json.dumps({
                        'State': {'Running': True},
                        'Config': {'Env': ['MIRASIM_CONFIG=/data/config.json', f'MIRASIM_LISTEN_PORT={bridge.server_port}']},
                        'Mounts': [{'Destination': '/data', 'Source': str(data_dir)}],
                        'HostConfig': {'NetworkMode': 'host'},
                        'NetworkSettings': {},
                    })
                return ''
            self.agent.run = fake_run
            self.agent.cfg['_config_file'] = str(self.fixture.root / 'agent.json')
            console = p.Console(self.agent, m.atomic_json)

            # First call discovers endpoint + fetches /__panel/_ops + posts /__panel/summary
            res1 = console.call({'operation': 'summary'})
            self.assertEqual(res1, {'account_name': 'mira-main'})
            self.assertEqual([s[0] for s in seen], ['_ops', 'summary'])
            docker_calls_after_first = len(self.fixture.calls)

            # Second call hits cached endpoint and cached _ops (0 docker calls, 0 _ops calls)
            res2 = console.call({'operation': 'summary'})
            self.assertEqual(res2, {'account_name': 'mira-main'})
            self.assertEqual(len(self.fixture.calls), docker_calls_after_first)
            self.assertEqual([s[0] for s in seen], ['_ops', 'summary', 'summary'])

            # Unknown op is rejected using cached _ops without hitting Docker or HTTP
            with self.assertRaisesRegex(ValueError, 'Unknown operation'):
                console.call({'operation': 'shell', 'data': {'cmd': 'id'}})
            self.assertEqual(len(self.fixture.calls), docker_calls_after_first)
            self.assertEqual(len(seen), 3)

            # 400 JSON {"error": ...} surfaces public message
            with self.assertRaisesRegex(ValueError, '并发参数无效'):
                console.call({'operation': 'settings', 'data': {'max_concurrency': 99}})

            # profile/info is rejected from browser Console.call but allowed via Console.attach -> self.bridge
            with self.assertRaisesRegex(ValueError, 'Unknown operation'):
                console.call({'operation': 'profile/info', 'data': {'profile': 'second'}})
            console.topology = lambda: ({'services': {'bridge': {'image': 'mirasim-bridge:local', 'volumes': [{'type': 'volume', 'source': 'data', 'target': '/data'}]}}, 'networks': {'upstream': {'name': 'sub2_default'}}, 'volumes': {'data': {'name': 'mirasim-bridge_data'}}}, 'sub2_default')
            attached = console.call({'operation': 'attach', 'data': {'profile': 'second'}})
            self.assertTrue(attached['started'])
            self.assertEqual(seen[-1][0], 'profile/info')
        finally:
            bridge.shutdown(); bridge.server_close(); bt.join()

    def test_403_key_rotation_and_connection_reset_evict_cache_and_retry_once(self):
        data_dir = self.fixture.root / 'rot_data'
        data_dir.mkdir()
        key_file = data_dir / '.panel-key'
        old_key, new_key = 'c' * 64, 'd' * 64
        key_file.write_text(old_key + '\n', encoding='utf-8')
        active_key = [old_key]
        attempts = []

        class RotatingHandler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass
            def do_POST(self):
                length = int(self.headers.get('Content-Length', '0'))
                self.rfile.read(length)
                presented = self.headers.get('X-Panel-Key')
                attempts.append((self.path, presented))
                if presented != active_key[0]:
                    self.send_response(403); self.end_headers()
                    return self.wfile.write(b'{"error":"forbidden"}')
                if self.path == '/__panel/_ops':
                    body = b'{"ok":true,"operations":["summary"],"read_operations":["summary"]}'
                else:
                    body = b'{"ok":true}'
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        srv1 = ThreadingHTTPServer(('127.0.0.1', 0), RotatingHandler)
        t1 = threading.Thread(target=srv1.serve_forever); t1.start()
        current_port = [srv1.server_port]
        srv2 = None
        t2 = None
        try:
            def fake_run(args, timeout=180):
                if args[:2] == ['docker', 'compose'] and args[-3:] == ['ps', '-q', 'bridge']:
                    return 'e' * 64
                if args[:2] == ['docker', 'inspect']:
                    return json.dumps({
                        'State': {'Running': True},
                        'Config': {'Env': ['MIRASIM_CONFIG=/data/config.json', f'MIRASIM_LISTEN_PORT={current_port[0]}']},
                        'Mounts': [{'Destination': '/data', 'Source': str(data_dir)}],
                        'HostConfig': {'NetworkMode': 'host'},
                        'NetworkSettings': {},
                    })
                return ''
            self.agent.run = fake_run
            console = p.Console(self.agent, m.atomic_json)
            self.assertEqual(console.call({'operation': 'summary'}), {'ok': True})

            # Rotate key on server & disk while cache still holds old_key
            active_key[0] = new_key
            key_file.write_text(new_key + '\n', encoding='utf-8')
            attempts.clear()
            self.assertEqual(console.call({'operation': 'summary'}), {'ok': True})
            self.assertEqual(attempts, [('/__panel/summary', old_key), ('/__panel/_ops', new_key), ('/__panel/summary', new_key)])

            # Simulate container restart on a new port: stop srv1, start srv2
            srv2 = ThreadingHTTPServer(('127.0.0.1', 0), RotatingHandler)
            t2 = threading.Thread(target=srv2.serve_forever); t2.start()
            srv1.shutdown(); srv1.server_close(); t1.join()
            current_port[0] = srv2.server_port
            attempts.clear()
            self.assertEqual(console.call({'operation': 'summary'}), {'ok': True})
            self.assertEqual(attempts, [('/__panel/_ops', new_key), ('/__panel/summary', new_key)])

            # Persistent 403 stops after 1 retry
            active_key[0] = 'f' * 64
            attempts.clear()
            with self.assertRaisesRegex(ValueError, 'panel key rejected'):
                console.call({'operation': 'summary'})
            self.assertEqual(len(attempts), 2)
        finally:
            try:
                srv1.shutdown(); srv1.server_close(); t1.join()
            except Exception:
                pass
            if srv2 is not None:
                srv2.shutdown(); srv2.server_close(); t2.join()

    def test_lifecycle_ops_evict_bridge_cache(self):
        self.agent.targets = [
            {'name': 'main', 'compose_file': 'compose.yaml'},
            {'name': 'second', 'compose_file': 'compose.profile.yaml', 'env_file': '.env.second'},
        ]
        self.agent.start = lambda recover=False: True
        console = p.Console(self.agent, m.atomic_json)

        def seed():
            with console._bridge_lock:
                console._bridge_cache['main'] = {'host': '127.0.0.1', 'port': 8787, 'panel_key': 'a' * 64, 'ops': None, 'read_ops': None, 'ops_probed': True}
                console._bridge_cache['second'] = {'host': '127.0.0.1', 'port': 8788, 'panel_key': 'b' * 64, 'ops': None, 'read_ops': None, 'ops_probed': True}

        seed()
        console.call({'operation': 'stop', 'target': 'main'})
        self.assertNotIn('main', console._bridge_cache)
        self.assertIn('second', console._bridge_cache)

        seed()
        console.call({'operation': 'start', 'target': 'main'})
        self.assertNotIn('main', console._bridge_cache)
        self.assertIn('second', console._bridge_cache)

        seed()
        console.call({'operation': 'deploy'})
        self.assertEqual(console._bridge_cache, {})

        seed()
        console.call({'operation': 'rollback'})
        self.assertEqual(console._bridge_cache, {})

    @unittest.skipUnless(shutil.which('node'), 'Node needed to run real lib/panel.js server')
    def test_real_node_panel_http_convergence(self):
        root = Path(__file__).parents[1]
        data_dir = self.fixture.root / 'node_bridge_data'
        data_dir.mkdir()
        prof_dir = data_dir / 'profiles' / 'second'
        prof_dir.mkdir(parents=True)
        (prof_dir / 'config.json').write_text(json.dumps({
            'sub2api': {'public_base_url': 'http://mirasim-second:8787'},
            'listen': {'port': 8787},
        }), encoding='utf-8')
        (prof_dir / 'setting.json').write_text('{}', encoding='utf-8')

        cfg_path = data_dir / 'config.json'
        key_path = data_dir / '.panel-key'
        initial_key = '9' * 64
        key_path.write_text(initial_key + '\n', encoding='utf-8')
        disk_cfg = {
            'backend': 'relay',
            'listen': {'host': '127.0.0.1', 'port': 8787},
            'bridge_secret': 'inf-secret',
            'relay': {'setting_json': str(data_dir / 'setting.json')},
            'sub2api': {'account_name': 'node-real-main', 'public_base_url': 'http://127.0.0.1:8787', 'group_ids': [1]},
            'forward': {'max_concurrency': 2, 'kimi_max_concurrency': 1, 'replay_buffer_mb': 64},
            'constraints': {'disabled_models': [], 'model_fallback': 'observe', 'kimi_default_effort': 'low', 'gpt_default_effort': 'high'},
            'quota': {'enabled': False},
            'membership': {'enabled': False},
            'window_keeper': {'enabled': False},
        }
        cfg_path.write_text(json.dumps(disk_cfg, indent=2), encoding='utf-8')
        (data_dir / 'setting.json').write_text('{}', encoding='utf-8')

        node_script = (
            "const http = require('node:http');"
            "const b = require('./mirasim-bridge');"
            "const panel = require('./lib/panel');"
            "const cfg = b.deepMerge(b.deepMerge({}, b.DEFAULT_CONFIG), JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')));"
            "cfg._config_path = process.argv[1];"
            "const ctx = b.newAccountCtx('main');"
            "const srv = http.createServer((req, res) => {"
            "  if (req.url.startsWith('/__panel/')) return panel.handle(req, res, cfg, ctx);"
            "  res.writeHead(404); res.end();"
            "});"
            "srv.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ port: srv.address().port })));"
        )
        proc = subprocess.Popen(
            ['node', '-e', node_script, str(cfg_path)],
            cwd=str(root),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            ready_line = proc.stdout.readline().strip()
            if not ready_line:
                self.fail(f'Node server failed to start: {proc.stderr.read()}')
            node_port = json.loads(ready_line)['port']

            def fake_run(args, timeout=180):
                if args[:2] == ['docker', 'compose'] and args[-3:] == ['ps', '-q', 'bridge']:
                    return 'f' * 64
                if args[:2] == ['docker', 'inspect']:
                    return json.dumps({
                        'State': {'Running': True},
                        'Config': {'Env': ['MIRASIM_CONFIG=/data/config.json', f'MIRASIM_LISTEN_PORT={node_port}']},
                        'Mounts': [{'Destination': '/data', 'Source': str(data_dir)}],
                        'HostConfig': {'NetworkMode': 'host'},
                        'NetworkSettings': {},
                    })
                return ''

            self.agent.run = fake_run
            console = p.Console(self.agent, m.atomic_json)

            # Verify /__panel/_ops enforces POST + X-Panel-Key auth directly on lib/panel.js
            c_bad = HTTPConnection('127.0.0.1', node_port, timeout=3)
            c_bad.request('POST', '/__panel/_ops', '{}', {'Content-Type': 'application/json', 'X-Panel-Key': '0' * 64})
            self.assertEqual(c_bad.getresponse().status, 403)
            c_bad.close()

            c_get = HTTPConnection('127.0.0.1', node_port, timeout=3)
            c_get.request('GET', '/__panel/_ops', headers={'X-Panel-Key': initial_key})
            self.assertEqual(c_get.getresponse().status, 405)
            c_get.close()

            c_ok = HTTPConnection('127.0.0.1', node_port, timeout=3)
            c_ok.request('POST', '/__panel/_ops', '{}', {'Content-Type': 'application/json', 'X-Panel-Key': initial_key})
            r_ok = c_ok.getresponse()
            self.assertEqual(r_ok.status, 200)
            ops_meta = json.loads(r_ok.read())
            c_ok.close()
            self.assertTrue(ops_meta['ok'])
            self.assertIn('summary', ops_meta['operations'])
            self.assertNotIn('profile/info', ops_meta['operations'])
            self.assertEqual(set(ops_meta['read_operations']), p.FALLBACK_READ_OPS)

            summary = console.call({'operation': 'summary'})
            self.assertEqual(summary['account_name'], 'node-real-main')
            self.assertIn('summary', console._bridge_cache['main']['ops'])
            self.assertNotIn('profile/info', console._bridge_cache['main']['ops'])

            # Mutation via Python HTTP -> real Node lib/panel.js -> disk config.json
            saved = console.call({'operation': 'model', 'data': {'id': 'gpt-test', 'enabled': False}})
            self.assertTrue(saved['saved'])
            self.assertIn('gpt-test', json.loads(cfg_path.read_text(encoding='utf-8'))['constraints']['disabled_models'])

            # Unknown op & host-internal op rejected without hitting Node
            with self.assertRaisesRegex(ValueError, 'Unknown operation'):
                console.call({'operation': 'shell'})
            with self.assertRaisesRegex(ValueError, 'Unknown operation'):
                console.call({'operation': 'profile/info', 'data': {'profile': 'second'}})

            # Console.bridge('profile/info') still works against real lib/panel.js
            info = console.bridge(console.target('main'), 'profile/info', {'profile': 'second'})
            self.assertEqual(info['port'], 8787)

            # Rotate .panel-key on disk with future mtime so Node stat-cache invalidates cleanly
            rotated_key = '8' * 64
            tmp_key = data_dir / '.panel-key.new'
            tmp_key.write_text(rotated_key + '\n', encoding='utf-8')
            future = time.time() + 5
            os.utime(tmp_key, (future, future))
            tmp_key.replace(key_path)

            res_after_rotate = console.call({'operation': 'summary'})
            self.assertEqual(res_after_rotate['account_name'], 'node-real-main')
            self.assertEqual(console._bridge_cache['main']['panel_key'], rotated_key)
            console.close()
        finally:
            try:
                proc.kill()
            except OSError:
                pass
            proc.wait(timeout=5)
            proc.stdout.close()
            proc.stderr.close()

    def test_panel_host_imports_and_serves_without_manifest_after_legacy_upgrade(self):
        # Simulates the first upgrade hop from a <= v0.11.0 deploy-agent, which copies
        # deploy-agent.py, panel-host.py and web/* into /opt/mirasim-deploy WITHOUT manifest.json.
        root = Path(__file__).parents[1]
        expected_manifest = json.loads((root / 'manifest.json').read_text(encoding='utf-8'))
        expected_assets = {route: tuple(spec) for route, spec in expected_manifest['panel_assets'].items()}

        with tempfile.TemporaryDirectory(prefix='mirasim-legacy-opt-') as opt_tmp:
            opt_dir = Path(opt_tmp) / 'opt'
            opt_dir.mkdir()
            shutil.copyfile(root / 'scripts/panel-host.py', opt_dir / 'panel-host.py')
            shutil.copytree(root / 'web', opt_dir / 'web')
            # Add non-allowlisted / dot files to verify the fallback ignores them.
            (opt_dir / 'web' / '.secret').write_text('no', encoding='utf-8')
            (opt_dir / 'web' / 'notes.txt').write_text('no', encoding='utf-8')
            self.assertFalse((opt_dir / 'manifest.json').exists())
            self.assertFalse((opt_dir.parent / 'manifest.json').exists())

            legacy_spec = importlib.util.spec_from_file_location('panel_host_legacy_hop', opt_dir / 'panel-host.py')
            legacy_mod = importlib.util.module_from_spec(legacy_spec)
            legacy_spec.loader.exec_module(legacy_mod)

            self.assertEqual(legacy_mod.ASSETS, expected_assets)
            self.assertNotIn('/panel/.secret', legacy_mod.ASSETS)
            self.assertNotIn('/panel/notes.txt', legacy_mod.ASSETS)

            cls = legacy_mod.handler(self.agent, 'a' * 64, m.handler(self.agent, 'b' * 64), m.atomic_json)
            server = ThreadingHTTPServer(('127.0.0.1', 0), cls)
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                c = HTTPConnection('127.0.0.1', server.server_port, timeout=3)
                c.request('GET', '/panel')
                r = c.getresponse()
                body = r.read().decode('utf-8')
                c.close()
                self.assertEqual(r.status, 200)
                self.assertIn('data-mode="host"', body)

                c2 = HTTPConnection('127.0.0.1', server.server_port, timeout=3)
                c2.request('GET', '/panel/app.js')
                r2 = c2.getresponse()
                r2.read()
                c2.close()
                self.assertEqual(r2.status, 200)
                self.assertIn('text/javascript', r2.getheader('Content-Type') or '')
            finally:
                server.shutdown()
                server.server_close()
                thread.join()

    def test_bridge_http_pool_reuses_keepalive_and_recovers_from_stale_socket(self):
        accepted = []
        close_after_reply = {'flag': False}

        class KeepAliveHandler(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, *_):
                pass

            def do_POST(self):
                length = int(self.headers.get('Content-Length', '0'))
                self.rfile.read(length)
                if self.path == '/__panel/_ops':
                    payload = json.dumps({'ok': True, 'operations': ['summary'], 'read_operations': ['summary']}).encode('utf-8')
                else:
                    payload = json.dumps({'ok': True, 'conns': len(accepted)}).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(payload)))
                if close_after_reply['flag']:
                    self.send_header('Connection', 'close')
                    self.close_connection = True
                else:
                    self.send_header('Connection', 'keep-alive')
                self.end_headers()
                self.wfile.write(payload)

        class CountingServer(ThreadingHTTPServer):
            def get_request(self):
                sock, addr = super().get_request()
                accepted.append(sock)
                return sock, addr

        server = CountingServer(('127.0.0.1', 0), KeepAliveHandler)
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            console = p.Console(self.agent, m.atomic_json)
            endpoint = {'host': '127.0.0.1', 'port': server.server_port, 'panel_key': '7' * 64,
                        'ops': {'summary'}, 'read_ops': {'summary'}, 'ops_probed': True}
            console._bridge_cache['main'] = endpoint

            # Three sequential requests reuse a single keep-alive TCP connection.
            r1 = console.call({'operation': 'summary'})
            r2 = console.call({'operation': 'summary'})
            r3 = console.call({'operation': 'summary'})
            self.assertEqual([r1['conns'], r2['conns'], r3['conns']], [1, 1, 1])

            # Server drops the pooled idle socket; next call transparently reconnects once.
            for sock in list(accepted):
                try:
                    sock.shutdown(2)
                except OSError:
                    pass
                try:
                    sock.close()
                except OSError:
                    pass
            time.sleep(0.05)
            r4 = console.call({'operation': 'summary'})
            self.assertTrue(r4['ok'])
            self.assertEqual(len(accepted), 2)

            # Evicting cache closes idle pooled sockets cleanly.
            console.evict_bridge_cache('main')
            self.assertEqual(console._http_pools, {})
        finally:
            server.shutdown()
            server.server_close()
            thread.join()
