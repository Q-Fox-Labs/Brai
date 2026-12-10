# ABOUTME: Bind an explicit development request to one original private Telegram message.
# ABOUTME: Project selection never comes from generated text, a path, or a model tool argument.
import asyncio
import hashlib
import json
import re
import secrets
import sqlite3
import stat
from pathlib import Path

from .ipc import MAX_FRAME, Peer, RpcError, peer_uid


RUNNER_SOCKET = Path('/run/brai-dev-creator-development/runner.sock')


def parse_request(text):
    if not isinstance(text, str):
        return None
    match = re.fullmatch(r'Разработка[ \t]+((?ai:brai|admin))[ \t]*(?::|\r?\n)[ \t\r\n]*(.+)',
                         text, re.IGNORECASE | re.DOTALL)
    if not match or not match[2].strip():
        return None
    return {'project': match[1].lower(), 'task': match[2].strip()}


def original_request(event, profile):
    message = getattr(event, 'raw_message', None)
    author = getattr(message, 'from_user', None)
    chat = getattr(message, 'chat', None)
    if (getattr(chat, 'type', None) != 'private' or getattr(author, 'is_bot', True)
            or str(getattr(author, 'id', None)) != str(profile['telegramId'])
            or getattr(chat, 'id', None) != getattr(author, 'id', None)
            or str(getattr(message, 'message_id', None)) != str(event.message_id)):
        return None
    if any(getattr(message, field, None) for field in (
            'forward_origin', 'forward_date', 'is_automatic_forward', 'edit_date',
            'via_bot', 'sender_chat', 'business_connection_id', 'sender_business_bot')):
        return None
    # A reply can contain a quote. Only the author's own plain text is eligible.
    text = getattr(message, 'text', None)
    if not parse_request(text):
        return None
    # Telegram offsets use UTF-16. The header consists only of BMP characters.
    end = re.search(r'[:\n]', text).end()
    for entity in getattr(message, 'entities', ()) or ():
        if entity.offset < end and entity.type in ('blockquote', 'expandable_blockquote', 'code', 'pre'):
            return None
    return text


def bind_request(text, profile, message_id, chat_id):
    request = parse_request(text)
    generation = profile.get('generation')
    if (not request or profile.get('role') != 'creator' or type(generation) is not int
            or generation < 0 or not isinstance(message_id, str)
            or not re.fullmatch(r'[1-9][0-9]*', message_id)):
        return None
    owner = (profile['userId'], profile['profileId'], generation)
    # A redelivery of the same Telegram message identifies the same request.
    source = json.dumps([profile['userId'], str(chat_id), message_id], separators=(',', ':'))
    return owner, {**request, 'requestId': hashlib.sha256(source.encode()).hexdigest()}


def prepared_request(turn, profile):
    bound = turn.get('development') if turn and turn.get('privateChat') else None
    if (not bound or profile.get('role') != 'creator'
            or bound[0] != (profile['userId'], profile['profileId'], profile['generation'])):
        raise PermissionError('Creator development request unavailable')
    return {'state': 'prepared', **bound[1]}


class DevelopmentGrants:
    """Keep the assignment private until the running Codex thread proves its current authority."""

    def __init__(self, path):
        self.db = sqlite3.connect(path)
        self.db.row_factory = sqlite3.Row
        self.db.execute('PRAGMA synchronous = FULL')
        self.db.execute('PRAGMA secure_delete = ON')
        self.db.execute("""CREATE TABLE IF NOT EXISTS grants (
            request_id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, uid INTEGER NOT NULL,
            owner TEXT NOT NULL, profile TEXT NOT NULL, generation INTEGER NOT NULL,
            telegram TEXT NOT NULL, project TEXT NOT NULL, digest TEXT NOT NULL, task TEXT, thread TEXT)""")

    def issue(self, uid, profile, telegram, request):
        digest = hashlib.sha256(request['task'].encode()).hexdigest()
        binding = (uid, profile['userId'], profile['profileId'], profile['generation'],
                   telegram, request['project'], digest)
        with self.db:
            self.db.execute("""INSERT INTO grants VALUES (?,?,?,?,?,?,?,?,?,?,NULL)
                ON CONFLICT(request_id) DO NOTHING""",
                (request['requestId'], secrets.token_hex(32), *binding, request['task']))
            row = self.db.execute('SELECT * FROM grants WHERE request_id=?', (request['requestId'],)).fetchone()
            if tuple(row[k] for k in ('uid','owner','profile','generation','telegram','project','digest')) != binding:
                raise PermissionError('Development grant changed')
        return {'project':request['project'], 'requestId':request['requestId'], 'claimToken':row['token']}

    def lookup(self, token):
        row = self.db.execute('SELECT * FROM grants WHERE token=?', (token,)).fetchone()
        if row is None or row['task'] is None:
            raise PermissionError('Development grant unavailable')
        return row

    def claim(self, token, thread):
        with self.db:
            change = self.db.execute("""UPDATE grants SET thread=? WHERE token=? AND task IS NOT NULL
                AND (thread IS NULL OR thread=?)""", (thread, token, thread))
            if change.rowcount != 1:
                raise PermissionError('Development grant unavailable')
            return {'task': self.lookup(token)['task']}

    def delivered(self, token, thread):
        with self.db:
            change = self.db.execute('UPDATE grants SET task=NULL WHERE token=? AND thread=?', (token, thread))
            if change.rowcount != 1:
                raise PermissionError('Development grant unavailable')
        return {'delivered':True}


def runner_installed():
    """The socket is created by systemd under a root-owned directory."""
    try:
        directory = RUNNER_SOCKET.parent.lstat()
        sock = RUNNER_SOCKET.lstat()
    except FileNotFoundError:
        return False
    return (stat.S_ISDIR(directory.st_mode) and directory.st_uid == 0
            and not directory.st_mode & 0o022 and stat.S_ISSOCK(sock.st_mode)
            and sock.st_uid == 0 and not sock.st_mode & 0o077)


async def _runner_call(request, authorize, operation, payload=None):
    if not runner_installed():
        raise ConnectionError('Development runner unavailable')
    reader, writer = await asyncio.open_unix_connection(str(RUNNER_SOCKET), limit=MAX_FRAME + 1)
    # For a systemd listening socket Linux reports the credentials of its creator.
    if peer_uid(writer) != 0:
        writer.close()
        await writer.wait_closed()
        raise PermissionError('Development runner unavailable')

    async def recheck(project, requestId):
        if project != request['project'] or requestId != request['requestId']:
            raise PermissionError('Development request changed')
        await authorize()
        return {'allowed': True}

    peer = Peer(reader, writer, {'development.recheck': recheck})
    receive = asyncio.create_task(peer.run())
    try:
        binding = {key: request[key] for key in ('project', 'claimToken', 'requestId')}
        result = await peer.call(operation, {**binding, **(payload or {})})
    except RpcError as error:
        if error.code == -32003:
            raise PermissionError('Development request denied') from error
        if payload is not None and error.code == -32602:
            raise ValueError('Development interaction changed') from error
        raise
    except (TimeoutError, ConnectionError):
        result = {'state': 'outcome_unknown'}
    finally:
        writer.close()
        await asyncio.gather(receive, return_exceptions=True)
    return result


async def runner_request(request, authorize, *, operation='development.start'):
    result = await _runner_call(request, authorize, operation)
    await authorize()
    if result == {'state': 'outcome_unknown'}:
        return {**result, 'requestId': request['requestId']}
    if (not isinstance(result, dict) or set(result) != {'state', 'threadId'}
            or result['state'] != 'started' or not isinstance(result['threadId'], str)
            or not re.fullmatch(r'thr_[A-Za-z0-9_-]+', result['threadId'])):
        raise ValueError('Invalid development receipt')
    return {**result, 'project': request['project'], 'requestId': request['requestId']}


async def runner_interaction(request, authorize, *, operation, payload):
    if operation not in ('development.pending', 'development.resolve'):
        raise ValueError('Invalid development operation')
    result = await _runner_call(request, authorize, operation, payload)
    if isinstance(result, dict):
        if operation == 'development.pending':
            await authorize()
            if result.get('state') in ('finished', 'outcome_unknown') and set(result) == {'state'}:
                return result
            if (result.get('state') == 'pending' and set(result) == {'state', 'interactions'}
                    and isinstance(result['interactions'], list)):
                return result
        elif result.get('state') in ('accepted', 'outcome_unknown'):
            return {'state': result['state']}
    # Once a resolve call crossed the socket, a malformed reply has an uncertain outcome.
    return {'state': 'outcome_unknown'}
