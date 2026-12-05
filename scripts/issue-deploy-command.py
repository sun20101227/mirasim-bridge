#!/usr/bin/env python3
"""Publish one short-lived command to the dedicated GitHub control branch."""
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import time
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

_MAX_API_RESPONSE_BYTES = 1024 * 1024


class _GitHubHTTPSRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        u = urlsplit(newurl)
        if (u.scheme != 'https' or u.hostname != 'api.github.com'
                or u.port not in (None, 443) or '@' in u.netloc
                or u.username is not None or u.password is not None):
            raise ValueError('Refusing redirect outside https://api.github.com')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _valid_github_repo(repository):
    if not isinstance(repository, str) or not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', repository):
        return False
    return all(seg not in ('.', '..') for seg in repository.split('/'))


def sign_command(command, hmac_key):
    key = (hmac_key or '').strip() if isinstance(hmac_key, str) else ''
    if len(key) < 32:
        raise ValueError('HMAC key must have at least 32 characters')
    canonical = f"{command['id']}:{command['target']}:{command['action']}:{command['issued_at']}:{command['expires_at']}".encode('utf-8')
    return hmac.new(key.encode('utf-8'), canonical, hashlib.sha256).hexdigest()


def make_command(target, action, now=None, hmac_key=None):
    if not isinstance(target, str) or not re.fullmatch(r'[a-z][a-z0-9_-]{0,39}', target):
        raise ValueError('Invalid target')
    if action not in ('deploy', 'rollback'):
        raise ValueError('Invalid action')
    if now is not None and (type(now) is not int or now < 1):
        raise ValueError('Invalid timestamp')
    if hmac_key is not None and not isinstance(hmac_key, str):
        raise ValueError('Invalid HMAC key')
    now = int(time.time()) if now is None else now
    command = {'id': secrets.token_hex(16), 'target': target, 'action': action,
               'issued_at': now, 'expires_at': now + 900}
    if hmac_key and hmac_key.strip():
        command['sig'] = sign_command(command, hmac_key)
    return command


def publish(repository, token, target, action, hmac_key=None):
    if not _valid_github_repo(repository):
        raise ValueError('Invalid repository')
    if not isinstance(token, str) or not token.strip() or any(ord(c) <= 0x20 or ord(c) == 0x7f for c in token):
        raise ValueError('Invalid GitHub token')
    command = make_command(target, action, hmac_key=hmac_key)
    opener = build_opener(_GitHubHTTPSRedirects())

    def api(path, data=None, method=None):
        request = Request('https://api.github.com/repos/' + repository + '/' + path,
                          data=json.dumps(data).encode('utf-8') if data is not None else None,
                          method=method,
                          headers={'Authorization': 'Bearer ' + token, 'Accept': 'application/vnd.github+json',
                                   'Content-Type': 'application/json', 'User-Agent': 'mirasim-bridge-issuer',
                                   'X-GitHub-Api-Version': '2022-11-28'})
        with opener.open(request, timeout=30) as response:
            raw = response.read(_MAX_API_RESPONSE_BYTES + 1)
        if len(raw) > _MAX_API_RESPONSE_BYTES:
            raise ValueError('GitHub API response too large')
        return json.loads(raw.decode('utf-8'))

    try:
        api('git/ref/heads/deploy-control')
    except HTTPError as exc:
        if exc.code != 404:
            raise
        source = api('git/ref/heads/main')['object']['sha']
        api('git/refs', {'ref': 'refs/heads/deploy-control', 'sha': source})
    path = 'contents/remote-control/' + target + '.json'
    content = base64.b64encode((json.dumps(command, indent=2) + '\n').encode('utf-8')).decode('ascii')
    payload = {'message': 'Request ' + action + ' for ' + target, 'branch': 'deploy-control', 'content': content}
    try:
        payload['sha'] = api(path + '?ref=deploy-control')['sha']
    except HTTPError as exc:
        if exc.code != 404:
            raise
    api(path, payload, 'PUT')
    print(json.dumps(command))
    print('Published only. This does not confirm the server received or completed the command.')


if __name__ == '__main__':
    try:
        publish(os.environ['GITHUB_REPOSITORY'], os.environ['GH_TOKEN'],
                os.environ['DEPLOY_TARGET'], os.environ['DEPLOY_ACTION'],
                hmac_key=os.environ.get('DEPLOY_COMMAND_HMAC_KEY'))
    except HTTPError as exc:
        print(f'Command publication failed: HTTPError status={exc.code}')
        raise SystemExit(1)
    except Exception as exc:
        print('Command publication failed:', type(exc).__name__)
        raise SystemExit(1)
