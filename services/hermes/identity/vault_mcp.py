"""BB stdio connector. The launcher supplies one private, revocable Brai binding."""
import json
import os
from pathlib import Path
import stat
import sys

if __package__:
    from .tool_client import MAX_FRAME, VAULT_TOOLS, broker_call
else:
    from tool_client import MAX_FRAME, VAULT_TOOLS, broker_call



def private_binding():
    path = Path(os.environ['BRAI_VAULT_CONNECTION'])
    if not path.is_absolute():
        raise PermissionError('Absolute connection path required')
    for parent in path.parents:
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, os.getuid()) or info.st_mode & 0o022:
            raise PermissionError('Untrusted connection directory')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as f:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid not in (0, os.getuid())
                or info.st_mode & 0o077 or info.st_size > MAX_FRAME):
            raise PermissionError('Private vault connection required')
        value = json.load(f)
    if set(value) != {'socket', 'grant', 'token'} or not os.path.isabs(value['socket']):
        raise ValueError('Invalid vault connection')
    return value


def handle(method, params):
    if method == 'initialize':
        version = params.get('protocolVersion')
        if version not in ('2024-11-05', '2025-03-26', '2025-06-18'):
            version = '2024-11-05'
        return {'protocolVersion': version, 'capabilities': {'tools': {}},
                'serverInfo': {'name': 'brai-profile-vault', 'version': '1'}}
    if method == 'ping':
        return {}
    if method == 'tools/list':
        return {'tools': [entry['tool'] for entry in VAULT_TOOLS.values()]}
    if method != 'tools/call' or params.get('name') not in VAULT_TOOLS:
        raise ValueError('Unknown vault operation')
    action = VAULT_TOOLS[params['name']]['action']
    value = private_binding()
    result = broker_call('vault.delegate', {'action': action, 'arguments': params.get('arguments', {}),
                                            'grant': value['grant'], 'token': value['token']}, path=value['socket'])
    return {'content': [{'type': 'text', 'text': json.dumps(result, ensure_ascii=False)}],
            'structuredContent': result}


def main():
    while line := sys.stdin.buffer.readline(MAX_FRAME + 1):
        if len(line) > MAX_FRAME or not line.endswith(b'\n'):
            return
        request_id = None
        try:
            request = json.loads(line)
            if not isinstance(request, dict) or request.get('jsonrpc') != '2.0':
                raise ValueError
            if 'id' not in request:
                continue
            request_id = request['id']
            out = {'result': handle(request['method'], request.get('params', {}))}
        except Exception:
            out = {'error': {'code': -32603, 'message': 'Vault request unavailable'}}
        print(json.dumps({'jsonrpc': '2.0', 'id': request_id, **out}, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
