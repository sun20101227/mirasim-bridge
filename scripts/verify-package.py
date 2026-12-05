#!/usr/bin/env python3
"""Check release integrity against source bytes, including binary assets."""
import hashlib
from pathlib import Path
import sys
import zipfile

FORBIDDEN_DIRS = frozenset({'private', 'profiles', 'dist'})
FORBIDDEN_NAMES = frozenset({
    'config.json',
    'setting.json',
    'setting.previous.json',
    '.env',
    'state.json',
    '.panel-key',
    'requests.log',
    'timeline.jsonl',
})
FORBIDDEN_SUFFIXES = ('.previous.json', '.wasm', '.key')


def _is_valid_relative_path(relative):
    if not relative or '\\' in relative or '\x00' in relative:
        return False
    parts = relative.split('/')
    if any(part in ('', '.', '..') for part in parts):
        return False
    if ':' in parts[0]:
        return False
    return True


def _is_forbidden_path(relative):
    parts = relative.split('/')
    lower_parts = [part.lower() for part in parts]
    lower_base = lower_parts[-1]
    if lower_parts[0] in FORBIDDEN_DIRS or any(part in FORBIDDEN_DIRS for part in lower_parts[:-1]):
        return True
    if lower_base in FORBIDDEN_NAMES:
        return True
    if lower_base.startswith('.env.') and relative != '.env.example':
        return True
    if any(lower_base.endswith(suffix) for suffix in FORBIDDEN_SUFFIXES):
        return True
    return False


def verify(archive, root=None):
    root_dir = Path(root).resolve() if root is not None else Path(__file__).resolve().parents[1]
    with zipfile.ZipFile(archive) as bundle:
        names = bundle.namelist()
        if len(names) != len(set(names)):
            raise ValueError('Duplicate archive entries')
        sums = bundle.read('mirasim-bridge/SHA256SUMS').decode('utf-8')
        listed = set()
        for line in sums.splitlines():
            digest, relative = line.split('  ', 1)
            if not _is_valid_relative_path(relative):
                raise ValueError('Invalid archive path')
            if _is_forbidden_path(relative):
                raise ValueError('Private or proprietary file in source archive: ' + relative)
            name = 'mirasim-bridge/' + relative
            if name in listed:
                raise ValueError('Duplicate manifest entry: ' + relative)
            data = bundle.read(name)
            if hashlib.sha256(data).hexdigest() != digest:
                raise ValueError('Hash mismatch: ' + relative)
            source_path = (root_dir / relative).resolve()
            try:
                source_path.relative_to(root_dir)
            except ValueError:
                raise ValueError('Invalid archive path')
            original = source_path.read_bytes()
            # Binary assets are compared byte for byte; text is normalised the same way
            # package.ps1 writes it (BOM stripped, CRLF folded).
            binary = relative.endswith('.png')
            expected = original if binary else original.decode('utf-8-sig').replace('\r\n', '\n').encode('utf-8')
            if data != expected:
                raise ValueError('Source bytes differ: ' + relative)
            listed.add(name)
        if set(names) != listed | {'mirasim-bridge/SHA256SUMS'}:
            raise ValueError('Unlisted archive file')
    print('Source archive hashes, binary assets and file list verified')


if __name__ == '__main__':
    verify(sys.argv[1])
