# ABOUTME: Доставляет выбранную версию личного файла проекта в исходный чат Telegram.
"""Передаёт ingress временный read-only FD после проверки текущего хода."""
import asyncio
from contextlib import suppress
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import stat

from .ipc import Peer, RpcError, peer_uid
from .storage_cleanup import context
from .storage_project_file import open_selected, selection as selected_path


ALLOWED_ROLES = ('user', 'creator', 'admin')
PORT = 'storage.project-file'
OPEN_METHOD = 'ingress.open-project-file'
DELIVERY_METHOD = 'storage.send-project-file'
GRANT = 'projectFileGrant'


def selection(params):
    selected_path(params)
    if len(params['id']) > 4096:
        raise ValueError('Invalid project file selection')


def ticket_valid(ticket):
    return isinstance(ticket, str) and re.fullmatch('[A-Za-z0-9_-]{43}', ticket) is not None


async def authorize(broker, uid, turn, profile):
    if profile.get('role') not in ALLOWED_ROLES or not turn or broker.turns.get(uid) is not turn:
        raise PermissionError('No active personal project file request')
    binding = context(profile, turn)
    current = await broker.resolve(turn['telegramId'], require_generation=True)
    if (current['uid'] != uid or broker.turns.get(uid) is not turn
            or context(current, turn) != binding):
        raise PermissionError('Project file authorization changed')


def metadata_valid(metadata, version):
    filename = metadata.get('filename')
    return (metadata.get('version') == version and isinstance(filename, str) and bool(filename)
            and filename not in ('.', '..') and not any(char in filename for char in '/\\\0\r\n')
            and type(metadata.get('sizeBytes')) is int and metadata['sizeBytes'] >= 0)


async def ingress_send(config, target, request):
    reader, writer = await asyncio.wait_for(asyncio.open_unix_connection(target, limit=32768), 3)
    peer = Peer(reader, writer, {})
    task = asyncio.create_task(peer.run())
    try:
        if peer_uid(writer) != config['ingressUid']:
            raise PermissionError('Unexpected ingress UID')
        try:
            result = await peer.call(PORT, request, timeout=None)
        except RpcError as error:
            return {'status': 'unavailable' if error.code == -32601 else 'outcome_unknown'}
        except OSError:
            return {'status': 'outcome_unknown'}
        if not isinstance(result, dict):
            return {'status': 'outcome_unknown'}
        status = result.get('status')
        if status in ('unavailable', 'rejected', 'outcome_unknown'):
            return {'status': status}
        message = result.get('messageId')
        if status == 'sent' and isinstance(message, str) and re.fullmatch('[1-9][0-9]{0,19}', message):
            return {'status': 'sent', 'messageId': message}
        return {'status': 'outcome_unknown'}
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        writer.close()
        with suppress(ConnectionError):
            await writer.wait_closed()


def ingress_path(config, load_protected):
    path = load_protected(config['controlConfigPath']).get('ingressControlSocket')
    if not isinstance(path, str) or not Path(path).is_absolute():
        raise PermissionError('Ingress control unavailable')
    target = Path(path).lstat()
    parent = Path(path).parent.lstat()
    if (parent.st_uid != 0 or parent.st_mode & 0o007 or not stat.S_ISDIR(parent.st_mode)
            or not stat.S_ISSOCK(target.st_mode) or target.st_uid != config['ingressUid']
            or stat.S_IMODE(target.st_mode) != 0o600):
        raise PermissionError('Untrusted ingress control socket')
    return path


async def request(broker, uid, profile, turn, params, load_protected):
    try:
        from ..files.telegram_limits import TELEGRAM_DOCUMENT_MAX_BYTES
    except ImportError:
        from files.telegram_limits import TELEGRAM_DOCUMENT_MAX_BYTES

    await authorize(broker, uid, turn, profile)
    if GRANT in turn:
        return {'status': 'busy'}
    grant = {'ticket': secrets.token_urlsafe(32), 'profile': profile}
    turn[GRANT] = grant
    try:
        async with open_selected(broker, uid, profile, params) as (fd, metadata):
            if not metadata_valid(metadata, params['version']):
                raise ValueError('Unexpected project file metadata')
            await authorize(broker, uid, turn, profile)
            files = {'filename': metadata['filename'], 'sizeBytes': metadata['sizeBytes'],
                     'version': params['version'], 'mimeType': 'application/octet-stream'}
            if files['sizeBytes'] > TELEGRAM_DOCUMENT_MAX_BYTES:
                return {'status': 'too_large', **files, 'limitBytes': TELEGRAM_DOCUMENT_MAX_BYTES,
                        'reason': 'CHANNEL_FILE_TOO_LARGE'}
            grant.update(fd=fd, metadata=files)
            operation = hashlib.sha256(json.dumps([
                uid, profile['userId'], profile['profileId'], turn['chatId'], turn.get('threadId'),
                turn['inputId'], params['id'], params['version'],
            ], ensure_ascii=True, separators=(',', ':')).encode()).hexdigest()
            result = await ingress_send(broker.config, ingress_path(broker.config, load_protected), {
                'uid': uid, 'ticket': grant['ticket'], 'operation': operation,
                'userId': profile['userId'], 'profileId': profile['profileId'],
                'role': profile['role'], 'generation': profile['generation'],
                'turnId': turn['turnId'], 'inputId': turn['inputId'],
                'chat': turn['chatId'], 'thread': str(turn.get('threadId') or ''),
                'message': turn['messageId'], 'version': params['version'],
            })
            return {**files, **result}
    except FileNotFoundError:
        return {'status': 'refresh_catalog' if 'fd' not in grant else 'unavailable'}
    except OSError as error:
        if error.errno == errno.ESTALE:
            return {'status': 'refresh_catalog'}
        raise
    finally:
        turn.pop(GRANT, None)


async def open_granted(broker, peer, params):
    if peer != broker.config['ingressUid']:
        raise PermissionError('Ingress required')
    uid = params['uid']
    turn = broker.turns.get(uid)
    grant = turn.get(GRANT) if turn else None
    if (not grant or 'fd' not in grant or params['ticket'] != grant['ticket']
            or params['turnId'] != turn['turnId'] or params['inputId'] != turn['inputId']):
        raise PermissionError('Project file grant unavailable')
    await authorize(broker, uid, turn, grant['profile'])
    if turn.get(GRANT) is not grant or grant.get('opened'):
        # The file sender can collect a grant only once, including after a lost reply.
        raise PermissionError('Project file grant consumed')
    grant['opened'] = True
    return grant['metadata'], os.dup(grant['fd'])
