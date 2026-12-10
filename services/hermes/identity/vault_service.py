"""Managed Hermes Vault. Start under a dedicated UID with a private persistent state directory."""
import argparse
import asyncio
import json
import os
from pathlib import Path
import stat
import uuid

from .ipc import MAX_FRAME, peer_uid
from .vault_bridge import account_description, validate_action, validate_steps


def private_root(path):
    root = Path(path)
    if not root.is_absolute() or root.resolve(strict=True) != root:
        raise PermissionError('Invalid vault root')
    info = root.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise PermissionError('Private service directory required')
    return root


def store_for(root, profile_id):
    from agent.vault_store import VaultStore
    if not isinstance(profile_id, str) or str(uuid.UUID(profile_id)) != profile_id:
        raise ValueError('Invalid profile')
    directory = root / profile_id
    directory.mkdir(mode=0o700, exist_ok=True)
    return VaultStore(private_root(directory))


def handle(root, request):
    if not isinstance(request, dict) or set(request) != {'profileId', 'action', 'arguments'}:
        raise ValueError('Invalid vault request')
    action, args = request['action'], request['arguments']
    # Only the protected management process can provision login secrets. Neither
    # profile_call nor delegated_call admits this operation through the agent broker.
    if action == 'enroll':
        if not isinstance(args, dict) or set(args) != {'label', 'origin', 'identifier_type', 'identifier', 'secret', 'login_steps'}:
            raise ValueError('Invalid account')
        if (not isinstance(args['secret'], dict) or set(args['secret']) - {'password', 'otp_secret'}
                or any(not isinstance(v, str) for v in args['secret'].values())
                or not all(isinstance(args[key], str) and args[key].strip()
                           for key in ('label', 'origin', 'identifier', 'identifier_type'))):
            raise ValueError('Invalid account')
        validate_steps(args['login_steps'])
        store = store_for(root, request['profileId'])
        meta = store.add_item('login', args['label'], {**args['secret'], 'identifier': args['identifier'],
                              'identifier_type': args['identifier_type']}, args['origin'], login_steps=args['login_steps'])
        return {'account': account_description(meta)}
    validate_action(action, args)
    store = store_for(root, request['profileId'])
    if action == 'list':
        return {'accounts': [account_description(meta) for meta in store.list_items() if meta.kind == 'login']}
    if action == 'remember':
        meta = store.add_item('login', args['label'], {'identifier_type': args['identifier_type'],
                              'identifier': args['identifier']}, args['origin'], login_steps=args['login_steps'],
                              reuse_login=True)
        return {'account': account_description(meta)}
    if action == 'forget':
        return {'removed': store.remove_item(args['handle'])}
    return {'account': account_description(store.update_login_steps(args['handle'], args['login_steps']))}


async def serve(socket_path, state):
    if os.getuid() == 0:
        raise PermissionError('Dedicated non-root service user required')
    root = private_root(state)
    private_root(socket_path.parent)
    if socket_path.exists() or socket_path.is_symlink():
        info = socket_path.lstat()
        if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid():
            raise PermissionError('Unsafe vault socket')
        # systemd serializes service instances. Never replace a running listener.
        try:
            _, client = await asyncio.open_unix_connection(socket_path)
        except ConnectionRefusedError:
            socket_path.unlink()
        else:
            client.close()
            await client.wait_closed()
            raise RuntimeError('Vault service running')

    async def connection(reader, writer):
        try:
            if peer_uid(writer) != 0:
                raise PermissionError
            line = await reader.readline()
            if not line.endswith(b'\n') or len(line) > MAX_FRAME:
                raise ValueError
            result = await asyncio.to_thread(handle, root, json.loads(line))
            response = json.dumps({'result': result}, ensure_ascii=False).encode()
            if len(response) + 1 > MAX_FRAME:
                raise ValueError
        except Exception:
            response = b'{"error":"vault_operation_unavailable"}'
        try:
            writer.write(response + b'\n')
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    server = await asyncio.start_unix_server(connection, socket_path, limit=MAX_FRAME + 1)
    os.chmod(socket_path, 0o600)
    async with server:
        await server.serve_forever()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--socket', type=Path, required=True)
    parser.add_argument('--state', type=Path, required=True)
    args = parser.parse_args()
    asyncio.run(serve(args.socket, args.state))
