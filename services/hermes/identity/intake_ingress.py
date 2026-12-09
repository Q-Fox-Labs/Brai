# ABOUTME: Передаёт авторизованный Telegram batch в Приём и исполняет только принятое задание.
# ABOUTME: Использует устойчивый входной журнал и owner-bound native duplex.
import asyncio
import base64
from datetime import datetime, timezone
import hashlib
import json
import logging
import mimetypes
import os
from pathlib import Path
import re
import stat
import sqlite3
from tempfile import NamedTemporaryFile
from types import SimpleNamespace

from .intake_ingress_store import IntakeIngressStore
from .ipc import MAX_FRAME, Peer, RpcError, peer_uid
from .ordinary_admission import command_name, group_chat_id, message_thread
from .transport_inbox import TRANSPORT_PROFILE, VOICE_RETRY_BASE
from .update_inbox import canonical, number

_LOG = logging.getLogger(__name__)
_BINDING = ('uid', 'profileId', 'userId', 'telegramId', 'authorTelegramId', 'role', 'generation')
_MEDIA = {'photo': 'image/jpeg', 'audio': 'audio/mpeg', 'voice': 'audio/ogg',
          'video': 'video/mp4', 'animation': 'video/mp4', 'video_note': 'video/mp4',
          'sticker': 'image/webp', 'document': 'application/octet-stream'}


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def timestamp(value):
    if isinstance(value, str):
        value = datetime.fromisoformat(value)
    if isinstance(value, (int, float)):
        value = datetime.fromtimestamp(value, timezone.utc)
    if not isinstance(value, datetime) or value.tzinfo is None:
        raise ValueError('Telegram date unavailable')
    return value.astimezone(timezone.utc).isoformat().replace('+00:00', 'Z')


def current_timestamp():
    return timestamp(datetime.now(timezone.utc))


def sound_route(ref):
    chat, thread = ref['chatId'], ref['threadId'] or ''
    return str(chat), '' if thread == '1' else str(thread)


def _native_binding(auth, uid):
    return (uid, auth['profileId'], auth['userId'], auth['actorTelegramId'],
            auth['authorTelegramId'], auth['role'], auth['generation'])


class IntakeIngress:
    """Владеет outbox PTB и результатом job, а запуском владеет worker journal."""
    def __init__(self, resolver, *, credentials_ref, mode, result_source='hermes_result'):
        if mode not in ('prepared', 'active') or not isinstance(credentials_ref, str) or not credentials_ref:
            raise ValueError('Intake gateway configuration unavailable')
        self.resolver = resolver
        self.mode, self.credentials_ref = mode, credentials_ref
        self.mirror = resolver.mirror
        self.store = IntakeIngressStore(self.mirror.transport)
        self.root = self.mirror.transport.journal.root / TRANSPORT_PROFILE['profileId'] / 'intake-files'
        self.root.mkdir(mode=0o700, exist_ok=True)
        info = self.root.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise PermissionError('Unprotected Intake file storage')
        self.mirror.transport._sync()
        self.result_source = result_source
        self.peer = None
        self.server = None
        self.socket_path = None
        self.socket_identity = None
        self.route_lock = asyncio.Lock()
        self.pump_lock = asyncio.Lock()
        self.reconcile_files = True

    @property
    def bot_id(self):
        return number(self.resolver.adapter._bot.id, 'BOT')

    async def status(self):
        if (self.server is None or not self.server.is_serving() or self.resolver.closed
                or (self.mode == 'active' and not self.mirror.hydrated)):
            raise ConnectionError('Intake gateway unavailable')
        return {'ready': True, 'botId': self.bot_id, 'credentialsRef': self.credentials_ref, 'mode': self.mode}

    @staticmethod
    def ordinary(update):
        message = getattr(update, 'message', None)
        if message is None:
            return False
        text = getattr(message, 'text', None)
        return (command_name(text) is None and bool(isinstance(text, str) and text.strip()
            or any(getattr(message, name, None) for name in (*_MEDIA, 'location', 'venue'))))

    async def call(self, method, params):
        if self.peer is None:
            raise ConnectionError('Intake bridge unavailable')
        return await self.peer.call(method, params)

    async def publish(self, event):
        ack = await self.call('publish', {'event': event})
        if (not isinstance(ack, dict) or not isinstance(ack.get('stream'), str)
                or not ack['stream'] or type(ack.get('seq')) is not int or ack['seq'] <= 0
                or type(ack.get('duplicate')) is not bool):
            raise ConnectionError('JetStream acknowledgement unavailable')
        return ack

    async def check_delivery(self, params):
        return await self.call('delivery.check', params)

    async def deliver(self, **job):
        port = getattr(self.resolver, 'intake_egress', None)
        if port is None:
            raise ConnectionError('Intake egress unavailable')
        return await port.submit(**job)

    async def describe_image(self, **job):
        from .intake_vision import forward_image
        return await forward_image(self, **job)

    async def summarize_material(self, **job):
        from .intake_vision import forward_summary
        return await forward_summary(self, **job)

    async def serve(self, path, bridge_uid, bridge_gid):
        """Только отдельный системный UID bridge получает доступ к IPC."""
        path = Path(path)
        if not path.is_absolute() or path != path.resolve():
            raise PermissionError('Invalid Intake bridge socket')
        for parent in path.parents:
            info = parent.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, os.geteuid()) or info.st_mode & 0o022:
                raise PermissionError('Unprotected Intake bridge directory')
        if path.exists():
            info = path.lstat()
            if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.geteuid():
                raise PermissionError('Unexpected Intake bridge socket')
            try:
                _, probe = await asyncio.open_unix_connection(path)
            except ConnectionRefusedError:
                if not os.path.samestat(info, path.lstat()):
                    raise PermissionError('Intake bridge socket changed') from None
                path.unlink()
            else:
                probe.close()
                await probe.wait_closed()
                raise RuntimeError('Intake bridge socket active')

        async def accept(reader, writer):
            peer = None
            try:
                if peer_uid(writer) != bridge_uid or self.peer is not None:
                    return
                peer = Peer(reader, writer, {'hermes.submit': self.submit, 'deliver.submit': self.deliver,
                                             'file.read': self.file_read,
                                             'intake.status': self.status,
                                             'understanding.describe-image': self.describe_image,
                                             'understanding.summarize-material': self.summarize_material})
                self.peer = peer
                await peer.run()
            finally:
                if peer is not None and self.peer is peer:
                    self.peer = None
                writer.close()
                await writer.wait_closed()

        self.server = await asyncio.start_unix_server(accept, path=str(path), limit=MAX_FRAME + 1)
        self.socket_path, self.socket_identity = path, path.lstat()
        try:
            os.chown(path, -1, bridge_gid)
            os.chmod(path, 0o660)
            async with self.server:
                await self.server.serve_forever()
        finally:
            if self.peer is not None:
                self.peer.writer.close()
                await self.peer.writer.wait_closed()
            if path.exists() and os.path.samestat(self.socket_identity, path.lstat()):
                path.unlink()

    async def authorize_event(self, event):
        ref = event['data']['sourceRef']
        auth = ref['auth']
        authors = {'message.incoming': ('human', auth['actorTelegramId']), 'message.outgoing': ('agent', self.bot_id)}
        author = event['data']['author']
        if (event['ownerId'] != auth['userId'] or ref['botId'] != self.bot_id
                or (author.get('kind'), author.get('id')) != authors.get(event.get('type'))):
            raise PermissionError('Intake owner changed')
        fresh = await self.mirror.resolve(auth['actorTelegramId'])
        profile = fresh.get('profile') if isinstance(fresh, dict) and fresh.get('state') == 'known' else None
        if (not isinstance(profile, dict) or type(profile.get('uid')) is not int or profile['uid'] <= 0
                or tuple(profile.get(key) for key in _BINDING) != _native_binding(auth, profile['uid'])):
            raise PermissionError('Intake Auth binding changed')
        route = sound_route(ref)
        if not group_chat_id(route[0]) and route[0] != auth['actorTelegramId']:
            raise PermissionError('Intake chat owner changed')
        state = await asyncio.to_thread(self.resolver.journal.chat_state, profile, route)
        if state['paused'] or state['generation'] != ref['chatGeneration']:
            raise PermissionError('Intake chat admission changed')
        return profile

    def _stage_file(self, source, file_id):
        path = Path(source)
        if not path.is_absolute() or path.resolve(strict=True) != path:
            raise PermissionError('Untrusted Telegram media path')
        destination = self.root / file_id
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        temporary = None
        try:
            original = os.fstat(fd)
            if not stat.S_ISREG(original.st_mode) or original.st_uid != os.geteuid():
                raise PermissionError('Untrusted Telegram media file')
            size, sha = 0, hashlib.sha256()
            with NamedTemporaryFile(dir=self.root, delete=False) as out, os.fdopen(fd, 'rb', closefd=False) as incoming:
                temporary = Path(out.name)
                for chunk in iter(lambda: incoming.read(MAX_FRAME), b''):
                    out.write(chunk)
                    sha.update(chunk)
                    size += len(chunk)
                current = os.fstat(fd)
                if (current.st_size, current.st_mtime_ns, current.st_ctime_ns) != (
                        original.st_size, original.st_mtime_ns, original.st_ctime_ns) or size != original.st_size:
                    raise ValueError('Telegram media changed during capture')
                os.fchmod(out.fileno(), 0o400)
                out.flush()
                os.fsync(out.fileno())
            os.replace(temporary, destination)
            folder = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                os.fsync(folder)
            finally:
                os.close(folder)
            return size, sha.hexdigest()
        finally:
            os.close(fd)
            if temporary is not None:
                temporary.unlink(missing_ok=True)

    def _read_file(self, file_id, size, offset, length):
        fd = os.open(self.root / file_id, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_size != size
                    or info.st_uid != os.geteuid() or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o400):
                raise PermissionError('Intake media changed')
            chunk = os.pread(fd, length, offset)
            if len(chunk) != min(length, size - offset):
                raise OSError('Intake media read failed')
            return {'chunk': base64.b64encode(chunk).decode('ascii'), 'size': size, 'eof': offset + len(chunk) == size}
        finally:
            os.close(fd)

    async def file_read(self, fileId, ownerId, offset, length):
        if (not isinstance(fileId, str) or not re.fullmatch(r'[0-9a-f]{64}', fileId)
                or type(offset) is not int or offset < 0 or type(length) is not int
                or not 0 < length <= (MAX_FRAME - 1024) * 3 // 4):
            raise ValueError('Invalid Intake media request')
        entry = await asyncio.to_thread(self.store.file, fileId)
        if entry is None:
            raise PermissionError('Unknown Intake file')
        event_id, size = entry
        saved = await asyncio.to_thread(self.store.saved_event, event_id)
        if saved is None or ownerId != saved[0]['ownerId'] or offset > size:
            raise PermissionError('Intake media owner changed')
        await self.authorize_event(saved[0])
        return await asyncio.to_thread(self._read_file, fileId, size, offset, length)

    def _freeze(self, event, binding, update_ids):
        uid, profile_id, user_id, actor, author, role, generation = binding
        if role not in ('creator', 'admin', 'user', 'guest') or type(generation) is not int or generation < 0:
            raise PermissionError('Invalid Intake role binding')
        bot_id = self.bot_id
        rows = [self.mirror.transport.observe(bot_id, ident) for ident in update_ids]
        raw = [json.loads(row['payload'])['message'] for row in rows]
        chat_id = str(event.source.chat_id)
        thread = str(getattr(event.source, 'thread_id', None) or '')
        if (any(str(item.get('chat', {}).get('id')) != chat_id
                or str(item.get('from', {}).get('id')) != actor
                or message_thread(SimpleNamespace(**item['chat']), SimpleNamespace(**item)) != thread for item in raw)
                or any(tuple(json.loads(row['binding'])['profile'].get(key) for key in _BINDING) != binding for row in rows)):
            raise PermissionError('Intake source batch changed')
        message_id = str(event.message_id)
        primary = next((item for item in raw if str(item.get('message_id')) == message_id), None)
        if primary is None:
            if not all(item.get('media_group_id') for item in raw):
                raise PermissionError('Intake batch anchor missing')
            primary = raw[-1]
            message_id = str(primary['message_id'])
        profile = json.loads(rows[0]['binding'])['profile']
        ref = {'botId': bot_id, 'chatId': chat_id, 'threadId': thread or None, 'telegramMessageId': message_id,
               'telegramUpdateIds': [str(ident) for ident in update_ids],
               'telegramMessageIds': [str(item['message_id']) for item in raw],
               'phase': 'guest' if role == 'guest' else 'personal',
               'auth': {'userId': user_id, 'profileId': profile_id, 'actorTelegramId': actor,
                        'authorTelegramId': author, 'role': role, 'generation': generation}}
        if primary.get('media_group_id'):
            ref['mediaGroupId'] = str(primary['media_group_id'])
            if any(str(item.get('media_group_id')) != ref['mediaGroupId'] for item in raw):
                raise PermissionError('Intake album group changed')
        reply = primary.get('reply_to_message')
        if isinstance(reply, dict) and reply.get('message_id') is not None:
            ref['telegramReplyToMessageId'] = str(reply['message_id'])
        local = self.mirror.inbox.observe(profile, bot_id, update_ids[0])
        ref['chatGeneration'] = local['chat_generation']
        if any(self.mirror.inbox.observe(profile, bot_id, ident)['chat_generation'] != ref['chatGeneration']
               for ident in update_ids):
            raise PermissionError('Intake batch chat generation changed')
        conversation = f'telegram/{bot_id}/{chat_id}/{thread or "main"}'
        if 'mediaGroupId' in ref:
            material_id = f"{conversation}/album/{digest([profile_id, actor, ref['mediaGroupId']])}"
            revision = self.store.album_revision(material_id)
            event_id = f'{material_id}/r/{revision}'
            text = '\n'.join(dict.fromkeys(item['caption'] for item in raw if item.get('caption')))
        else:
            material_id = event_id = f'{conversation}/{message_id}/{digest([user_id, update_ids])}'
            revision = 1
            parts = []
            for item in raw:
                for key in ('text', 'caption', 'venue', 'location'):
                    value = item.get(key)
                    if isinstance(value, str) or (key in ('venue', 'location') and isinstance(value, dict)):
                        parts.append(value if isinstance(value, str) else canonical({key: value}))
                        break
            text = '\n'.join(parts)
        sender = primary['from']
        author_name = ' '.join(sender[key] for key in ('first_name', 'last_name') if isinstance(sender.get(key), str)).strip()
        incoming_author = {'kind': 'human', 'id': actor}
        if author_name:
            incoming_author['name'] = author_name
        if sender.get('username'):
            incoming_author['username'] = sender['username']
        incoming_data = {'materialId': material_id, 'revision': revision, 'conversationId': conversation,
                         'replyToMessageId': None, 'author': incoming_author,
                         'sourceRef': ref, 'text': text or None, 'attachments': []}
        incoming = {'version': 1, 'eventId': event_id, 'source': 'telegram', 'type': 'message.incoming',
                    'occurredAt': timestamp(primary['date']), 'correlationId': conversation, 'causationId': None,
                    'ownerId': user_id, 'data': incoming_data}
        fields = {}
        for key in ('text', 'message_id', 'user_name', 'reply_to_message_id', 'reply_to_text',
                    'media_text_inlined', 'reply_expected'):
            value = getattr(event, key, None)
            if value is not None:
                fields[key] = value
        fields['message_id'] = message_id
        fields['text'] = text if 'mediaGroupId' in ref else event.text or ''
        if 'mediaGroupId' in ref:
            for key in ('reply_to_message_id', 'reply_to_text', 'media_text_inlined'):
                fields.pop(key, None)
        native = {'source': event.source.to_dict(), 'fields': fields, 'raw': primary, 'files': [],
                  'messageType': getattr(event.message_type, 'value', event.message_type), 'uid': uid}
        files = {}
        raw_by_message = {str(item['message_id']): item for item in raw}
        inputs = getattr(event, '_brai_identity_inputs', [])
        expected_paths = getattr(event, 'media_urls', []) or []
        if len(expected_paths) != len(inputs):
            raise PermissionError('Incomplete Telegram attachment set')
        for index, item in enumerate(inputs):
            raw_item = raw_by_message.get(item['itemId'].split(':', 1)[0])
            if raw_item is None and 'mediaGroupId' in ref:
                continue
            if raw_item is None:
                raise PermissionError('Intake attachment update unavailable')
            kind = next((kind for kind in _MEDIA if raw_item.get(kind)), None)
            if kind is None or item['path'] != expected_paths[index]:
                raise PermissionError('Intake unsupported attachment provenance')
            descriptor = raw_item[kind] if isinstance(raw_item[kind], dict) else {}
            mime = descriptor.get('mime_type') or _MEDIA[kind]
            name = item.get('filename') or descriptor.get('file_name') or 'telegram' + (mimetypes.guess_extension(mime) or '.bin')
            if (not isinstance(name, str) or not name or Path(name).name != name or name in ('.', '..')
                    or re.search(r'[\\\x00-\x1f\x7f]', name) or len(name.encode()) > 255):
                name = 'telegram' + (mimetypes.guess_extension(mime) or '.bin')
            opaque = digest([event_id, item['itemId'], index])
            size, sha = self._stage_file(item['path'], opaque)
            files[opaque] = size
            attachment = {'fileId': opaque, 'filename': name, 'mimeType': mime}
            if isinstance(raw_item.get('caption'), str):
                attachment['caption'] = raw_item['caption']
            incoming_data['attachments'].append(attachment)
            native['files'].append({'fileId': opaque, 'sha256': sha, 'itemId': item['itemId'],
                                    'caption': item.get('caption'), 'groupId': ref.get('mediaGroupId') or item.get('groupId')})
        if not files and any(any(item.get(kind) for kind in _MEDIA) for item in raw):
            raise ValueError('Telegram attachment bytes unavailable')
        return incoming, native, files

    async def route(self, event, bridge):
        """Вернуть True только для ordinary ingress, включая повтор без нового native хода."""
        if command_name(getattr(getattr(event, 'raw_message', None), 'text', None)) is not None:
            return False
        ids = getattr(event, '_brai_release_updates', None)
        if (not isinstance(ids, list) or not ids or any(type(ident) is not int or ident < 0 for ident in ids)
                or len(set(ids)) != len(ids)):
            raise ValueError('Invalid Intake Telegram batch')
        if all(ident >= VOICE_RETRY_BASE for ident in ids):
            return False
        routes = set(await asyncio.gather(*(asyncio.to_thread(self.mirror.transport.intake_route, self.bot_id, ident)
                                            for ident in ids)))
        if routes == {'legacy'}:
            return False
        if routes != {'intake'}:
            raise PermissionError('Intake batch crosses route ownership')
        if not all(f'{self.bot_id}:{ident}' in self.mirror.auto_inputs for ident in ids):
            raise PermissionError('Intake Telegram input was not admitted')
        binding = getattr(event, '_brai_release_binding', None)
        if not isinstance(binding, tuple) or len(binding) != 7 or binding[:3] != (bridge.worker_uid, bridge.profile_id, bridge.owner):
            raise PermissionError('Invalid Intake route')
        async with self.route_lock:
            new_ids, event_ids = await asyncio.to_thread(self.store.split_updates, self.bot_id, ids)
            if new_ids:
                incoming, native, files = await asyncio.to_thread(self._freeze, event, binding, new_ids)
                await self.authorize_event(incoming)
                await asyncio.to_thread(self.store.stage, incoming, native, files)
                event_ids.append(incoming['eventId'])
            for ident in ids:
                self.mirror.terminal_inputs.add(f'{self.bot_id}:{ident}')
        try:
            for event_id in event_ids:
                await self._publish_saved(event_id)
        except (ConnectionError, TimeoutError, OSError, RpcError, PermissionError):
            _LOG.warning('INTAKE_TELEGRAM_PENDING')
        return True

    async def _publish_saved(self, event_id):
        event, _, ack = await asyncio.to_thread(self.store.saved_event, event_id)
        if ack is not None:
            return
        if await asyncio.to_thread(self.store.earlier_album_pending, event):
            return
        profile = await self.authorize_event(event)
        ref = event['data']['sourceRef']
        await self.call('telegram.ensure', {'ownerId': profile['userId'], 'sourceId': event['source'],
            'sourceRef': {key: ref[key] for key in ('botId', 'chatId', 'threadId')}, 'actorId': ref['auth']['actorTelegramId']})
        event = await self._bind_reply(event)
        ack = await self.publish(event)
        await asyncio.to_thread(self.store.finish_event, event_id, ack)

    async def _bind_reply(self, event):
        frozen = await asyncio.to_thread(self.store.bound_wire, event['eventId'])
        if frozen is not None:
            return frozen
        ref = event['data']['sourceRef']
        previous = ref.get('telegramReplyToMessageId')
        if previous is not None:
            import uuid
            if not str(previous).isdecimal() or not 0 < int(previous) < int(ref['telegramMessageId']):
                raise PermissionError('Invalid previous Telegram message')
            address = {**{key: ref[key] for key in ('botId', 'chatId', 'threadId')}, 'telegramMessageId': previous}
            found = await self.call('telegram.lookup', {'ownerId': event['ownerId'], 'telegram': address})
            if found != {'found': False}:
                if (not isinstance(found, dict) or found.get('ownerId') != event['ownerId'] or found.get('telegram') != address
                        or found.get('direction') not in ('incoming', 'outgoing')
                        or not isinstance(found.get('channelId'), str)
                        or str(uuid.UUID(found['messageId'])) != found['messageId']):
                    raise PermissionError('Invalid prior Inbox message binding')
                event = {**event, 'data': {**event['data'], 'replyToMessageId': found['messageId']}}
        return await asyncio.to_thread(self.store.bind_wire, event)

    async def submit(self, **job):
        event = job.get('event', {})
        saved = await asyncio.to_thread(self.store.saved_event, event.get('eventId'))
        if (saved is None or saved[0] != event or event['type'] != 'message.incoming'
                or job.get('scenario') != 'incoming.v1' or job.get('ownerId') != event['ownerId']):
            raise PermissionError('Intake job has no admitted Telegram event')
        provenance = job.get('provenance')
        operation = job.get('operationId')
        packet = job.get('packetId')
        if (not isinstance(packet, str) or not packet or not isinstance(operation, str)
                or not operation.startswith(packet + '/hermes/') or not operation.removeprefix(packet + '/hermes/').isdecimal()
                or not isinstance(provenance, dict) or provenance.get('packetId') != packet
                or provenance.get('materialId') != event['data']['materialId']
                or provenance.get('revision') != event['data']['revision']
                or provenance.get('inputHash') != digest(event)
                or not isinstance(job.get('inboxRef'), dict) or not job['inboxRef'].get('messageId')):
            raise ValueError('Invalid Intake job identity')
        profile = await self.authorize_event(event)
        if profile['uid'] != saved[1]['uid']:
            raise PermissionError('Intake worker binding changed')
        ref = event['data']['sourceRef']
        context = job.get('context')
        if (not isinstance(context, dict) or context.get('ownerId') != job['ownerId']
                or context.get('packetId') != packet or context.get('sourceId') != event['source']
                or context.get('destination') != {'transport': 'telegram', 'connectionId': context.get('connectionId'),
                                                **{key: ref[key] for key in ('botId', 'chatId', 'threadId')}}):
            raise PermissionError('Intake channel job binding changed')
        files = self._job_files(job, saved[1])
        self._representations(job, files)
        bound = await asyncio.to_thread(self.mirror.inbox.bind_delivery, profile, self.bot_id, ref['telegramUpdateIds'])
        receipt = 'telegram-ingress/' + bound['delivery_id']
        job = {**job, 'receiptRef': receipt, 'workerBinding': bound}
        await asyncio.to_thread(self.store.register_job, bound['delivery_id'], job)
        return {'accepted': True, 'ownerId': job['ownerId'], 'operationId': operation,
                'provenance': provenance, 'receiptRef': receipt}

    @staticmethod
    def _job_files(job, native):
        import uuid
        prepared = (job.get('prepared') or {}).get('attachments') or []
        originals = job['event']['data']['attachments']
        if len(prepared) != len(originals) or len(originals) != len(native['files']):
            raise ValueError('Intake attachment set changed')
        bound = []
        for index, (ready, original, file) in enumerate(zip(prepared, originals, native['files'])):
            if (ready.get('position') != index or ready.get('filename') != original['filename']
                    or ready.get('mimeType') != original['mimeType']
                    or original['fileId'] != file['fileId']):
                raise ValueError('Intake attachment provenance changed')
            artifact = str(uuid.UUID(ready['artifactId']))
            if artifact != ready['artifactId']:
                raise ValueError('Intake artifact identity changed')
            bound.append({**{key: file[key] for key in ('sha256', 'itemId', 'caption', 'groupId')},
                          'artifactId': artifact, 'mimeType': ready['mimeType']})
        return bound

    @staticmethod
    def _representations(job, files):
        if not files:
            return [], []
        prior = job.get('priorResults')
        if not isinstance(prior, list) or len(prior) != 1 or prior[0].get('kind') != 'understand':
            raise ValueError('Intake file representation unavailable')
        result = prior[0].get('result')
        if (not isinstance(result, dict) or result.get('agentReady') is not True
                or result.get('provenance') != job['provenance']
                or (result.get('source') or {}).get('inboxRef') != job['inboxRef']['messageId']):
            raise PermissionError('Intake representation identity changed')
        content, transcribed = [], [False] * len(files)
        labels = {'transcript': 'Расшифровка', 'extracted_text': 'Текст документа',
                  'ocr': 'Распознанный текст', 'image_description': 'Описание изображения'}
        coverage = result.get('coverage')
        if (not isinstance(coverage, list) or len(coverage) != len(files)
                or any(row.get('position') != index or row.get('artifactId') != file['artifactId']
                       or row.get('status') != 'covered' for index, (row, file) in enumerate(zip(coverage, files)))):
            raise ValueError('Intake file representation incomplete')
        for row in result.get('representations', []):
            kind, text = row.get('kind'), row.get('text')
            if kind in labels:
                position = row.get('position')
                if (type(position) is not int or not 0 <= position < len(files)
                        or files[position]['artifactId'] != row.get('artifactId') or not isinstance(text, str)):
                    raise ValueError('Invalid Intake file representation')
                content.append(f"{labels[kind]} [artifactId={files[position]['artifactId']}]:\n{text}")
                if kind == 'transcript':
                    transcribed[position] = True
        return content, transcribed

    async def job_context(self, input_delivery_id):
        return await asyncio.to_thread(self.store.job_context, input_delivery_id)

    def _native_event(self, job, native):
        from gateway.platforms.event import MessageEvent, MessageType
        from gateway.session import SessionSource
        from telegram import Message

        fields = dict(native['fields'])
        fields['timestamp'] = datetime.fromisoformat(job['event']['occurredAt'])
        files = self._job_files(job, native)
        content, transcribed = self._representations(job, files)
        if content:
            fields['text'] = '\n\n'.join(filter(None, (fields.get('text'), *content)))
        if transcribed:
            fields['media_text_inlined'] = transcribed
        source = SessionSource.from_dict(native['source'])
        message_type = native['messageType']
        if message_type == 'video' and len(files) == 1 and files[0]['mimeType'].startswith('audio/'):
            message_type = 'audio'
        event = MessageEvent(source=source, message_type=MessageType(message_type), **fields)
        event.raw_message = Message.de_json(native['raw'], self.resolver.adapter._bot)
        event._brai_release_updates = [int(ident) for ident in job['event']['data']['sourceRef']['telegramUpdateIds']]
        event._brai_intake_job = True
        event._brai_intake_attachments = files
        return event

    async def _dispatch(self, job, profile, bridge, native):
        event = self._native_event(job, native)
        mirror = self.mirror
        keys = [f'{self.bot_id}:{ident}' for ident in event._brai_release_updates]
        ref = job['event']['data']['sourceRef']
        event._brai_release_binding = _native_binding(ref['auth'], profile['uid'])
        registered = []
        try:
            for key in keys:
                if key not in mirror.snapshots:
                    mirror.register_snapshot(key, {'state': 'known', 'profile': profile})
                    registered.append(key)
                mirror.auto_inputs.add(key)
            return await bridge.dispatch(event)
        finally:
            for key in registered:
                mirror._release_snapshot(key)

    async def _run_job(self, job):
        incoming = job['event']
        if await asyncio.to_thread(self.store.earlier_album_pending, incoming, require_jobs=True):
            return None
        profile = await self.authorize_event(incoming)
        if profile['uid'] in self.mirror.tracker.gates:
            return None
        if getattr(self.resolver.release_gate, 'operation', None) is not None:
            return None
        _, native, _ = await asyncio.to_thread(self.store.saved_event, incoming['eventId'])
        bridge = self.resolver._bridge(profile)
        peer = await bridge.connect()
        bound = job['workerBinding']
        state = await peer.call('dispatch.status', {'owner': job['ownerId'], **bound})
        if state.get('state') == 'not_received':
            if getattr(bridge, 'dispatch_inflight', 0) or getattr(bridge, 'known_turns', ()):
                return None
            await self._dispatch(job, profile, bridge, native)
            return None
        if state.get('state') in ('handing_off', 'dispatching', 'interrupted', 'unknown'):
            return 'unknown', {'code': 'NATIVE_OUTCOME_UNKNOWN'}
        receipt = state.get('receipt')
        if state.get('state') in ('accepted', 'completed') and isinstance(receipt, dict) and receipt.get('accepted') is True:
            for ident in incoming['data']['sourceRef']['telegramUpdateIds']:
                observed = await asyncio.to_thread(self.mirror.inbox.observe, profile, self.bot_id, ident)
                if observed['state'] == 'handing_off':
                    await asyncio.to_thread(self.mirror.inbox.markaccepted, profile, self.bot_id, ident, receipt)
        if state.get('state') != 'completed':
            return None
        if getattr(self.resolver, 'intake_egress', None) is None:
            raise ConnectionError('Intake egress unavailable')
        outputs = await peer.call('outbox.flush', {'owner': job['ownerId'], 'input_delivery_id': bound['delivery_id']})
        if outputs.get('unconfirmed') is not False:
            return 'unknown', {'code': 'NATIVE_OUTPUT_UNCONFIRMED'}
        refs = await self.resolver.intake_egress.outputs(bound['delivery_id'])
        return 'succeeded', {'outputs': refs} if refs else {'outputs': [], 'noReply': {'reason': 'no_reply'}}

    def _result(self, job, outcome, details):
        return {'version': 1, 'source': self.result_source, 'type': 'operation.result', 'occurredAt': current_timestamp(),
                'eventId': 'hermes-job/' + digest(job['operationId']), 'ownerId': job['ownerId'],
                'correlationId': job['event']['correlationId'], 'causationId': job['packetId'],
                'data': {'packetId': job['packetId'], 'operationId': job['operationId'], 'outcome': outcome,
                         'result': {**details, **{key: job[key] for key in ('ownerId', 'operationId', 'provenance', 'receiptRef')}}}}

    async def pump(self):
        if self.peer is None or self.pump_lock.locked():
            return
        async with self.pump_lock:
            if self.reconcile_files:
                self.reconcile_files = False
                await self._release_files()
            for ident in await asyncio.to_thread(self.store.pending_events):
                try:
                    await self._publish_saved(ident)
                except Exception:
                    _LOG.warning('INTAKE_TELEGRAM_PUBLISH_PENDING')
            by_owner = {}
            for job, result in await asyncio.to_thread(self.store.pending_jobs):
                by_owner.setdefault(job['ownerId'], []).append((job, result))
            await asyncio.gather(*(self._pump_worker(items) for items in by_owner.values()))

    async def _release_files(self, operation=None):
        try:
            await asyncio.to_thread(self.store.release_completed_files, self.root, operation)
        except (OSError, sqlite3.OperationalError):
            self.reconcile_files = True
            _LOG.warning('INTAKE_STAGED_FILE_CLEANUP_PENDING')

    async def _pump_worker(self, jobs):
        for job, result in jobs:
            try:
                if result is None:
                    try:
                        outcome = await self._run_job(job)
                    except PermissionError:
                        outcome = 'unknown', {'code': 'NATIVE_BINDING_UNAVAILABLE'}
                    if outcome is None:
                        continue
                    result = self._result(job, *outcome)
                    await asyncio.to_thread(self.store.save_result, job['operationId'], result)
                ack = await self.publish(result)
                await asyncio.to_thread(self.store.finish_job, job['operationId'], ack)
                if result['data']['outcome'] == 'succeeded' and job['event']['data']['attachments']:
                    await self._release_files(job['operationId'])
            except Exception:
                _LOG.warning('INTAKE_HERMES_JOB_PENDING')

    def start(self, socket, uid, gid):
        return asyncio.create_task(self.serve(socket, uid, gid))
