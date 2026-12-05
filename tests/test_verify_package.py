import hashlib
import importlib.util
from pathlib import Path
import tempfile
import unittest
import zipfile


def _load_verify_package():
    script = Path(__file__).resolve().parents[1] / 'scripts' / 'verify-package.py'
    spec = importlib.util.spec_from_file_location('verify_package', script)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


vp = _load_verify_package()


def _build_archive(root, entries):
    archive = root / 'bundle.zip'
    lines = []
    with zipfile.ZipFile(archive, 'w') as zf:
        for rel, data in entries.items():
            zf.writestr('mirasim-bridge/' + rel, data)
            lines.append(hashlib.sha256(data).hexdigest() + '  ' + rel)
        zf.writestr('mirasim-bridge/SHA256SUMS', ('\n'.join(lines) + '\n').encode('utf-8'))
    return archive


class VerifyPackageTests(unittest.TestCase):
    def test_valid_archive_with_env_example_passes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'README.md').write_bytes(b'hello\r\n')
            (root / '.env.example').write_bytes(b'PORT=8787\n')
            archive = _build_archive(root, {
                'README.md': b'hello\n',
                '.env.example': b'PORT=8787\n',
            })
            vp.verify(archive, root=root)

    def test_rejects_dot_dotdot_and_malformed_path_segments(self):
        bad_paths = [
            './config.json',
            './README.md',
            'lib/./a.js',
            '../secret.txt',
            'lib/../config.json',
            '/etc/passwd',
            'lib//a.js',
            'lib\\a.js',
            'C:/config.json',
            'README.md/',
        ]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'README.md').write_bytes(b'ok\n')
            for bad in bad_paths:
                archive = _build_archive(root, {bad: b'ok\n'})
                with self.subTest(path=bad):
                    with self.assertRaisesRegex(ValueError, 'Invalid archive path'):
                        vp.verify(archive, root=root)

    def test_rejects_forbidden_sensitive_paths_and_extensions(self):
        forbidden = [
            'private/setting.json',
            'profiles/work/config.json',
            'profiles/default.json',
            'dist/mirasim-bridge-0.11.3-source.zip',
            'sub/dist/output.txt',
            '.panel-key',
            'nested/.panel-key',
            '.env',
            '.env.local',
            '.env.production',
            'nested/.env.example',
            'deploy.key',
            'keys/hmac.KEY',
            'requests.log',
            'logs/requests.log',
            'timeline.jsonl',
            'data/timeline.jsonl',
            'config.json',
            'setting.json',
            'state.json',
            'backup.previous.json',
            'vendor/cc.wasm',
        ]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for rel in forbidden:
                archive = _build_archive(root, {rel: b'secret\n'})
                with self.subTest(path=rel):
                    with self.assertRaisesRegex(ValueError, 'Private or proprietary file'):
                        vp.verify(archive, root=root)


if __name__ == '__main__':
    unittest.main()
