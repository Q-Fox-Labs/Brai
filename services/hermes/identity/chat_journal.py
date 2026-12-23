# ABOUTME: Сохраняет фактические сообщения Telegram отдельно для каждого личного профиля.
# ABOUTME: Читает только допущенные updates и успешные Bot API receipts; не импортирует ответы модели.
from contextlib import closing, contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
from functools import wraps
import inspect
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import sqlite3
import stat
import time
import uuid
from types import SimpleNamespace

from .ordinary_admission import group_chat_id, message_thread

_scope = ContextVar('brai_telegram_journal_scope', default=None)
_log = logging.getLogger(__name__)
_METHODS = ('send_message', 'edit_message_text', 'edit_message_caption', 'edit_message_reply_markup', 'send_photo',
            'send_audio', 'send_voice', 'send_video', 'send_video_note', 'send_animation', 'send_document',
            'send_media_group', 'send_sticker', 'send_location', 'send_venue', 'send_contact',
            'send_poll', 'send_dice', 'delete_message', 'do_api_request')


def _stamp(value):
    return value.astimezone(timezone.utc).isoformat() if isinstance(value, datetime) else None



def _message(value):
    """Преобразовать raw Bot API receipt без использования отправленного запроса."""
    if not isinstance(value, dict):
        return value
    if isinstance(value.get('result'), dict):
        value = value['result']
    if not value.get('message_id') or not isinstance(value.get('chat'), dict):
        return None
    data = dict(value)
    data['chat'] = SimpleNamespace(**data['chat'])
    for key in ('date', 'edit_date'):
        if type(data.get(key)) in (int, float):
            data[key] = datetime.fromtimestamp(data[key], timezone.utc)
    return SimpleNamespace(**data)


def _presentation(message, entities):
    """Сохранить поля отображения, подтверждённые Telegram."""
    result = {}
    if entities:
        result['entities'] = []
        for entity in entities:
            data = entity if isinstance(entity, dict) else entity.to_dict()
            visible = {key: data[key] for key in ('type', 'offset', 'length', 'url', 'language') if key in data}
            if data.get('type') == 'text_mention':
                user_id = _field(data.get('user'), 'id')
                if type(user_id) is int and user_id > 0:
                    visible['userId'] = str(user_id)
            result['entities'].append(visible)
    group = getattr(message, 'media_group_id', None)
    if isinstance(group, str) and group:
        result['mediaGroupId'] = group
    extra = getattr(message, 'api_kwargs', None) or {}
    if (getattr(message, 'show_caption_above_media', None) or extra.get('show_caption_above_media')) is True:
        result['captionAboveMedia'] = True
    if getattr(message, 'has_media_spoiler', None) is True:
        result['mediaSpoiler'] = True
    replied = getattr(message, 'reply_to_message', None)
    replied_id = _field(replied, 'message_id')
    if type(replied_id) is int and replied_id > 0:
        result['replyToId'] = str(replied_id)
    keyboard = _field(getattr(message, 'reply_markup', None), 'inline_keyboard')
    if keyboard:
        result['buttons'] = [[{'text': _field(button, 'text'), 'url': _field(button, 'url')}
                              for button in row if isinstance(_field(button, 'text'), str)] for row in keyboard]
    for kind, fields in (
        ('poll', ('question', 'total_voter_count', 'is_closed')),
        ('contact', ('first_name', 'last_name', 'phone_number')),
        ('venue', ('title', 'address')), ('location', ('latitude', 'longitude')),
        ('dice', ('emoji', 'value')),
    ):
        value = getattr(message, kind, None)
        if value:
            summary = {'kind': kind, **{key: _field(value, key) for key in fields}}
            if kind == 'poll':
                summary['options'] = [{'text': _field(option, 'text'), 'votes': _field(option, 'voter_count')}
                                      for option in _field(value, 'options') or ()]
            if kind == 'venue':
                location = _field(value, 'location')
                summary.update(latitude=_field(location, 'latitude'), longitude=_field(location, 'longitude'))
            result['summary'] = summary
            break
    return result


def _field(value, key):
    return value.get(key) if isinstance(value, dict) else getattr(value, key, None)


class IdentityJournal:
    """Хранить точный Telegram payload в каталоге доверенного ingress, без доступа worker."""
    def __init__(self, root):
        self.root = Path(root)
        if not self.root.is_absolute():
            raise ValueError('INVALID_JOURNAL_ROOT')
        self.routes = {}
        self.generation = None
        self.restore = None

    def database(self, profile):
        """Открыть только UUID профиля из broker; UID не принимает модель."""
        ident = profile['profileId']
        if str(uuid.UUID(ident)) != ident:
            raise ValueError('INVALID_PROFILE_ID')
        directory = self.root / ident
        for path in (self.root, directory):
            path.mkdir(mode=0o700, parents=False, exist_ok=True)
            meta = path.lstat()
            if not stat.S_ISDIR(meta.st_mode) or meta.st_uid != os.geteuid() or meta.st_mode & 0o077:
                raise ValueError('INVALID_JOURNAL_DIRECTORY')
        path = directory / 'telegram.sqlite3'
        fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            meta = os.fstat(fd)
            if not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.geteuid() or meta.st_nlink != 1 or meta.st_mode & 0o077:
                raise ValueError('INVALID_JOURNAL_FILE')
        finally:
            os.close(fd)
        db = sqlite3.connect(path)
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA journal_mode=WAL')
        db.execute('PRAGMA busy_timeout=1000')
        db.execute('PRAGMA synchronous=FULL')
        db.executescript("""
            CREATE TABLE IF NOT EXISTS messages(
              id INTEGER PRIMARY KEY AUTOINCREMENT, chat TEXT NOT NULL, thread TEXT NOT NULL,
              telegram_id TEXT NOT NULL, direction TEXT NOT NULL, name TEXT NOT NULL,
              username TEXT NOT NULL, text TEXT NOT NULL, at TEXT, edited TEXT,
              kind TEXT NOT NULL, attachments TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
              rich TEXT NOT NULL DEFAULT 'null', presentation TEXT NOT NULL DEFAULT '{}', UNIQUE(chat,telegram_id));
            CREATE TABLE IF NOT EXISTS changes(seq INTEGER PRIMARY KEY AUTOINCREMENT, message INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS chat_pauses(
              chat TEXT NOT NULL, thread TEXT NOT NULL, paused INTEGER NOT NULL,
              generation INTEGER NOT NULL, recovery_blocked INTEGER NOT NULL,
              discard_through INTEGER NOT NULL DEFAULT 0, resume_after INTEGER NOT NULL DEFAULT 0,
              PRIMARY KEY(chat,thread));
            CREATE TABLE IF NOT EXISTS chat_admissions(
              chat TEXT NOT NULL, thread TEXT NOT NULL, message_id TEXT NOT NULL,
              generation INTEGER NOT NULL, allowed INTEGER NOT NULL,
              PRIMARY KEY(chat,thread,message_id));
            CREATE TABLE IF NOT EXISTS chat_presentations(
              chat TEXT NOT NULL, thread TEXT NOT NULL, message_id TEXT NOT NULL,
              generation INTEGER NOT NULL, PRIMARY KEY(chat,thread,message_id));
            CREATE TABLE IF NOT EXISTS operator_pause_audit(
              operation_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, payload TEXT NOT NULL,
              receipt TEXT NOT NULL, occurred_at TEXT NOT NULL);
        """)
        columns = {row[1] for row in db.execute('PRAGMA table_info(messages)')}
        if not {'rich', 'presentation'}.issubset(columns):
            with db:
                db.execute('BEGIN IMMEDIATE')
                columns = {row[1] for row in db.execute('PRAGMA table_info(messages)')}
                if 'rich' not in columns:
                    db.execute("ALTER TABLE messages ADD COLUMN rich TEXT NOT NULL DEFAULT 'null'")
                if 'presentation' not in columns:
                    db.execute("ALTER TABLE messages ADD COLUMN presentation TEXT NOT NULL DEFAULT '{}'")
        if 'resume_after' not in {row[1] for row in db.execute('PRAGMA table_info(chat_pauses)')}:
            db.execute('ALTER TABLE chat_pauses ADD COLUMN resume_after INTEGER NOT NULL DEFAULT 0')
            db.commit()
        return db

    def replied_message(self, profile, route, message_id):
        """Вернуть только сохранённое сообщение этого профиля в точном маршруте."""
        chat, thread = route
        thread = '' if str(thread) == '1' else str(thread)
        db = self.database(profile)
        try:
            row = db.execute('SELECT direction,text,kind,attachments,rich FROM messages '
                             'WHERE chat=? AND thread=? AND telegram_id=? AND deleted=0',
                             (str(chat), thread, str(message_id))).fetchone()
            if row is None:
                return None
            return {**dict(row), 'attachments': json.loads(row['attachments'])}
        finally:
            db.close()

    def avatar_output_files(self, profile, route, message_id, *, selected=None):
        """Вернуть файлы выбранного или последнего доставленного сообщения темы."""
        if not str(message_id).isascii() or not str(message_id).isdecimal():
            return []
        chat, thread = route
        thread = '' if str(thread) == '1' else str(thread)
        with closing(self.database(profile)) as db:
            query = 'SELECT telegram_id,direction,attachments,deleted FROM messages WHERE chat=? AND thread=? '
            if selected is not None:
                row = db.execute(query + 'AND telegram_id=?', (str(chat), thread, str(selected))).fetchone()
            else:
                row = db.execute(query + 'AND CAST(telegram_id AS INTEGER) < ? '
                                 'ORDER BY CAST(telegram_id AS INTEGER) DESC LIMIT 1',
                                 (str(chat), thread, int(message_id))).fetchone()
            if row is None or row['direction'] != 'out' or row['deleted']:
                return []
            references = [{'artifactId': item['artifactId'], 'inputMessageId': item.get('inputMessageId')}
                          for item in json.loads(row['attachments'])
                          if isinstance(item, dict) and isinstance(item.get('artifactId'), str)]
            if references:
                prior = db.execute(
                    'SELECT direction,text,deleted FROM messages WHERE chat=? AND thread=? '
                    "AND CAST(telegram_id AS INTEGER) < ? ORDER BY CAST(telegram_id AS INTEGER) DESC LIMIT 1",
                    (str(chat), thread, int(row['telegram_id']))).fetchone()
                if prior and prior['direction'] == 'out' and not prior['deleted']:
                    from .avatar.profile_avatar import AVATAR_PREVIEW_QUESTION
                    if prior['text'] == AVATAR_PREVIEW_QUESTION:
                        for item in references:
                            item['avatarOffer'] = True
                    else:
                        code = re.fullmatch(r'Вот аватар\. Чтобы использовать его в кружочках, '
                                            r'напишите «Поставь аватар ([0-9a-f]{8})»\.', prior['text'])
                        if code:
                            for item in references:
                                if not item['inputMessageId']:
                                    item['legacyApprovalCode'] = code[1]
            return references

    @staticmethod
    def _chat_state(row):
        return {'paused': bool(row['paused']) if row else False,
                'generation': row['generation'] if row else 0,
                'recoveryBlocked': bool(row['recovery_blocked']) if row else False,
                'discardThrough': row['discard_through'] if row else 0,
                'resumeAfter': row['resume_after'] if row else 0}

    def chat_state(self, profile, route):
        """Прочитать устойчивый запрет только из доверенного каталога профиля."""
        db = self.database(profile)
        try:
            return self._chat_state(db.execute('SELECT * FROM chat_pauses WHERE chat=? AND thread=?', route).fetchone())
        finally:
            db.close()

    def presentation_generation(self, profile, route, message_id):
        """Прочитать неизменное поколение создания bot message; дата сообщения не является clicktime."""
        db = self.database(profile)
        try:
            row = db.execute('SELECT generation FROM chat_presentations WHERE chat=? AND thread=? AND message_id=?',
                             (*route, str(message_id))).fetchone()
            return row[0] if row else None
        finally:
            db.close()

    def record_presentation(self, profile, route, message_id, generation):
        """Записать только рождение нового bot message; повтор и edit не омолаживают кнопки."""
        if type(generation) is not int or generation < 0:
            raise ValueError('INVALID_PRESENTATION_GENERATION')
        db = self.database(profile)
        try:
            with db:
                db.execute('INSERT OR IGNORE INTO chat_presentations VALUES(?,?,?,?)',
                           (*route, str(message_id), generation))
        finally:
            db.close()

    def chat_states(self, profile):
        """Передать worker bounded snapshot до native startup и recovery."""
        db = self.database(profile)
        try:
            rows = db.execute('SELECT * FROM chat_pauses ORDER BY chat,thread LIMIT 10001').fetchall()
            if len(rows) > 10000:
                raise ValueError('TOO_MANY_CHAT_PAUSES')
            return [dict(self._chat_state(row), chat=row['chat'], thread=row['thread']) for row in rows]
        finally:
            db.close()

    def _set_chat_pause_in_transaction(self, db, route, paused):
        """Изменить pause внутри уже открытого BEGIN IMMEDIATE."""
        row = db.execute('SELECT * FROM chat_pauses WHERE chat=? AND thread=?', route).fetchone()
        state = self._chat_state(row)
        if row is not None and state['paused'] == paused:
            return state
        cutoff = db.execute("SELECT COALESCE(MAX(CAST(telegram_id AS INTEGER)),0) FROM messages WHERE chat=? AND thread=? AND direction='in'", route).fetchone()[0]
        state.update(paused=paused, generation=state['generation'] + 1, recoveryBlocked=True,
                     discardThrough=max(cutoff, state['discardThrough']),
                     resumeAfter=state['resumeAfter'] if paused else int(time.time()) + 1)
        db.execute('INSERT OR REPLACE INTO chat_pauses VALUES(?,?,?,?,?,?,?)',
                   (*route, int(paused), state['generation'], 1, state['discardThrough'], state['resumeAfter']))
        return state

    def set_chat_pause(self, profile, route, paused):
        """Commit запрет до отмены worker; повтор не меняет generation."""
        if type(paused) is not bool:
            raise ValueError('INVALID_PAUSE')
        db = self.database(profile)
        try:
            with db:
                db.execute('BEGIN IMMEDIATE')
                return self._set_chat_pause_in_transaction(db, route, paused)
        finally:
            db.close()

    def _operator_pause_readback(self, db, profile, operation_id, fingerprint):
        row = db.execute('SELECT * FROM operator_pause_audit WHERE operation_id=?', (operation_id,)).fetchone()
        if row is None or row['fingerprint'] != fingerprint:
            raise ValueError('OPERATOR_READBACK_MISMATCH')
        payload, receipt = json.loads(row['payload']), json.loads(row['receipt'])
        if (payload['actor'] != 'os:root' or receipt['actor'] != 'os:root'
                or receipt['auditId'] != operation_id or receipt['operationId'] != operation_id
                or receipt['userId'] != profile['userId'] or receipt['profileId'] != profile['profileId']
                or payload['binding']['userId'] != profile['userId'] or payload['binding']['profileId'] != profile['profileId']
                or receipt['workerUid'] != payload['binding']['workerUid']
                or (receipt['chat'], receipt['thread']) != (payload['chat'], payload['thread'])
                or type(receipt['generation']) is not int or receipt['generation'] < 1):
            raise ValueError('OPERATOR_READBACK_MISMATCH')
        state = self._chat_state(db.execute('SELECT * FROM chat_pauses WHERE chat=? AND thread=?',
                                           (receipt['chat'], receipt['thread'])).fetchone())
        if not state['paused'] or state['generation'] != receipt['generation']:
            # AIDEV-NOTE: Replay старого operationId не отменяет последующий явный resume.
            raise ValueError('OPERATOR_READBACK_MISMATCH')
        return {**receipt, 'verified': True}

    def verify_operator_pause(self, profile, operation_id, fingerprint):
        """Проверить commit новым соединением; ошибка не подтверждает отсутствие записи."""
        db = self.database(profile)
        try:
            return self._operator_pause_readback(db, profile, operation_id, fingerprint)
        finally:
            db.close()

    def seed_operator_pause(self, profile, route, operation_id, fingerprint, payload):
        """Helper-only: атомарно записать pause и отдельный Root audit после strict checks/drop UID.

        Сетевого порта нет. Root authority проверяет pause_preseed до сброса UID;
        ingress владеет только записью в своём журнале, без Auth impersonation.
        """
        encoded = json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
        if (payload.get('actor') != 'os:root' or payload.get('operationId') != operation_id
                or payload.get('binding', {}).get('userId') != profile['userId']
                or payload.get('binding', {}).get('profileId') != profile['profileId']
                or (payload.get('chat'), payload.get('thread')) != tuple(route)
                or hashlib.sha256(encoded.encode('utf-8')).hexdigest() != fingerprint):
            raise ValueError('INVALID_OPERATOR_PAUSE')
        db = self.database(profile)
        try:
            with db:
                db.execute('BEGIN IMMEDIATE')
                previous = db.execute('SELECT fingerprint,payload FROM operator_pause_audit WHERE operation_id=?',
                                      (operation_id,)).fetchone()
                if previous is not None:
                    if previous['fingerprint'] != fingerprint or previous['payload'] != encoded:
                        raise ValueError('OPERATOR_OPERATION_CONFLICT')
                    self._operator_pause_readback(db, profile, operation_id, fingerprint)
                else:
                    state = self._set_chat_pause_in_transaction(db, route, True)
                    receipt = {'status': 'paused', 'actor': 'os:root', 'auditId': operation_id,
                               'operationId': operation_id, 'userId': profile['userId'],
                               'profileId': profile['profileId'], 'workerUid': payload['binding']['workerUid'],
                               'chat': route[0], 'thread': route[1], 'generation': state['generation']}
                    db.execute('INSERT INTO operator_pause_audit VALUES(?,?,?,?,?)',
                               (operation_id, fingerprint, encoded,
                                json.dumps(receipt, sort_keys=True, separators=(',', ':')),
                                datetime.now(timezone.utc).isoformat()))
        finally:
            db.close()
        return self.verify_operator_pause(profile, operation_id, fingerprint)

    def chat_admission(self, profile, route, message_id):
        """Не допустить старый input после pause/resume, включая подготовку."""
        db = self.database(profile)
        try:
            state = self._chat_state(db.execute('SELECT * FROM chat_pauses WHERE chat=? AND thread=?', route).fetchone())
            row = db.execute('SELECT generation,allowed FROM chat_admissions WHERE chat=? AND thread=? AND message_id=?',
                             (*route, str(message_id))).fetchone()
            return (not state['paused'] and (row is None or row['allowed'] and row['generation'] == state['generation'])
                    and (not str(message_id).isdecimal() or int(message_id) > state['discardThrough']))
        finally:
            db.close()

    def chat_started(self, profile, route, generation):
        """Новый принятый input разрешает recovery только своей generation."""
        db = self.database(profile)
        try:
            with db:
                db.execute('UPDATE chat_pauses SET recovery_blocked=0 WHERE chat=? AND thread=? AND generation=? AND paused=0',
                           (*route, generation))
        finally:
            db.close()

    def incoming(self, profile, message, chat, user):
        """Записать оригинал до ASR, обёрток и объединения native очередями."""
        if not group_chat_id(chat.id):
            self.routes[str(chat.id)] = profile
        route = (str(chat.id), message_thread(chat, message))
        if route[1] == '1':
            route = (route[0], '')
        db = self.database(profile)
        try:
            with db:
                db.execute('BEGIN IMMEDIATE')
                state = self._chat_state(db.execute('SELECT * FROM chat_pauses WHERE chat=? AND thread=?', route).fetchone())
                date = getattr(message, 'date', None)
                fresh = not state['resumeAfter'] or isinstance(date, datetime) and date.timestamp() >= state['resumeAfter']
                db.execute('INSERT OR IGNORE INTO chat_admissions VALUES(?,?,?,?,?)',
                           (*route, str(message.message_id), state['generation'], int(not state['paused'] and fresh)))
        finally:
            db.close()
        self.save(profile, message, 'in', getattr(user, 'full_name', '') or '',
                  getattr(user, 'username', '') or '')

    def record_topic_title(self, profile, route, title, *, at=None):
        """Сохранить подтверждённое название; время 0 добавляет только исходную подпись."""
        if not route[1] or not isinstance(title, str) or not title.strip():
            return
        with closing(self.database(profile)) as db, db:
            # AIDEV-NOTE: Транспортный журнал использует database() с отдельной фиксированной схемой.
            db.execute("""CREATE TABLE IF NOT EXISTS chat_topics(
                chat TEXT NOT NULL, thread TEXT NOT NULL, title TEXT NOT NULL, updated REAL NOT NULL,
                PRIMARY KEY(chat,thread))""")
            db.execute("""INSERT INTO chat_topics(chat,thread,title,updated) VALUES (?,?,?,?)
                ON CONFLICT(chat,thread) DO UPDATE SET title=excluded.title, updated=excluded.updated
                WHERE excluded.updated >= chat_topics.updated AND excluded.updated > 0""",
                (*route, title, time.time() if at is None else at))

    def save(self, profile, message, direction, name='Brai', username='', refs=()):
        """Записать фактический text/caption, включая пробелы и пустую правку."""
        chat = str(message.chat.id)
        mid = str(message.message_id)
        thread = message_thread(message.chat, message)
        active = _scope.get()
        if not thread and direction == 'out' and active and active[0] is self and active[1]['profileId'] == profile['profileId']:
            thread = active[4]
        if thread == '1':
            thread = ''
        created = getattr(message, 'forum_topic_created', None)
        edited = getattr(message, 'forum_topic_edited', None)
        event = edited if edited is not None else created
        if event is not None and direction == 'in':
            topic = getattr(message, 'message_thread_id', None) or (message.message_id if created is not None else None)
            date = getattr(message, 'date', None)
            if type(topic) is int and topic > 1:
                thread = str(topic)
                self.record_topic_title(profile, (chat, thread), getattr(event, 'name', None),
                                        at=date.timestamp() if isinstance(date, datetime) else None)
        kind = next((key for key in ('photo', 'voice', 'audio', 'video', 'video_note', 'animation', 'document',
                                     'sticker', 'venue', 'location', 'contact', 'poll', 'dice')
                     if getattr(message, key, None)), 'text')
        text = getattr(message, 'text', None)
        entities_field = 'entities' if text is not None else 'caption_entities'
        if text is None:
            text = getattr(message, 'caption', None)
        if not isinstance(text, str):
            text = ''
        rich = getattr(message, 'rich_message', None) or (getattr(message, 'api_kwargs', None) or {}).get('rich_message')
        if callable(getattr(rich, 'to_dict', None)):
            rich = rich.to_dict()
        if rich is not None:
            kind = 'rich'
        presentation = _presentation(message, getattr(message, entities_field, None))
        db = self.database(profile)
        try:
            with db:
                db.execute('BEGIN IMMEDIATE')
                old = db.execute('SELECT * FROM messages WHERE chat=? AND telegram_id=?', (chat, mid)).fetchone()
                if old and old['deleted']:
                    return
                if old and old['thread']:
                    thread = old['thread']
                if old and 'mediaGroupId' not in presentation:
                    group = json.loads(old['presentation']).get('mediaGroupId')
                    if group:
                        presentation['mediaGroupId'] = group
                attachments = list(refs) or (json.loads(old['attachments']) if old else [])
                values = (chat, thread, mid, direction, name, username, text, _stamp(getattr(message, 'date', None)),
                          _stamp(getattr(message, 'edit_date', None)), kind,
                          json.dumps(attachments, ensure_ascii=False, separators=(',', ':')), 0,
                          json.dumps(rich, ensure_ascii=False, separators=(',', ':')),
                          json.dumps(presentation, ensure_ascii=False, separators=(',', ':'), sort_keys=True))
                fields = ('chat', 'thread', 'telegram_id', 'direction', 'name', 'username', 'text',
                          'at', 'edited', 'kind', 'attachments', 'deleted', 'rich', 'presentation')
                if old and old['edited'] and (not values[8] or old['edited'] > values[8]):
                    return
                if old and all(old[key] == value for key, value in zip(fields, values)):
                    return
                if old:
                    db.execute('UPDATE messages SET ' + ','.join(key + '=?' for key in fields) + ' WHERE id=?',
                               (*values, old['id']))
                    row = old['id']
                else:
                    row = db.execute('INSERT INTO messages(' + ','.join(fields) + ') VALUES(' +
                                     ','.join('?' for _ in fields) + ')', values).lastrowid
                db.execute('INSERT INTO changes(message) VALUES(?)', (row,))
        finally:
            db.close()

    def delete(self, profile, chat, mid):
        """Сохранить tombstone только после подтверждённого Bot API удаления."""
        db = self.database(profile)
        try:
            with db:
                row = db.execute('SELECT id FROM messages WHERE chat=? AND telegram_id=? AND deleted=0',
                                 (str(chat), str(mid))).fetchone()
                if row:
                    db.execute("UPDATE messages SET deleted=1,text='',attachments='[]',rich='null',presentation='{}' WHERE id=?", (row['id'],))
                    db.execute('INSERT INTO changes(message) VALUES(?)', (row['id'],))
        finally:
            db.close()

    @contextmanager
    def scope(self, profile, files=(), thread='', *, input_message_id=None):
        """Связать receipt с проверенным владельцем и упорядоченными готовыми файлами."""
        token = _scope.set((self, profile, [item['file'] for item in files], set(), str(thread or ''), input_message_id))
        try:
            yield
        finally:
            _scope.reset(token)

    def install(self, bot):
        """Наблюдать успешные публичные методы только этого Bot; вернуть восстановление."""
        if self.restore is not None:
            self.restore()
        generation = object()
        self.generation = generation
        cls, installed = type(bot), {}
        for method in _METHODS:
            original = getattr(cls, method, None)
            if original is None:
                continue
            signature = inspect.signature(original)

            @wraps(original)
            async def wrapped(instance, *args, __original=original, __signature=signature, __method=method, **kwargs):
                result = await __original(instance, *args, **kwargs)
                if instance is not bot or self.generation is not generation:
                    return result
                try:
                    values = __signature.bind(instance, *args, **kwargs).arguments
                    active = _scope.get()
                    endpoint = (__method if __method != 'do_api_request' else str(values.get('endpoint') or (args[0] if args else ''))).replace('_', '').casefold()
                    if __method == 'do_api_request':
                        values = values.get('api_kwargs') or {}
                    messages = result if isinstance(result, (list, tuple)) else [result]
                    for raw in messages:
                        message = _message(raw)
                        chat = str(getattr(getattr(message, 'chat', None), 'id', None) or values.get('chat_id') or '')
                        profile = active[1] if active and active[0] is self else self.routes.get(chat)
                        if profile is None:
                            continue
                        if endpoint == 'deletemessage':
                            if result is True:
                                self.delete(profile, chat, values.get('message_id'))
                            continue
                        if not getattr(message, 'message_id', None):
                            continue
                        refs = []
                        media = any(getattr(message, key, None) for key in
                                    ('photo', 'voice', 'audio', 'video', 'video_note', 'animation', 'document'))
                        if media and not endpoint.startswith('edit') and active and active[0] is self and active[2]:
                            key = (chat, str(message.message_id))
                            if key not in active[3]:
                                file = active[2].pop(0)
                                refs = [{**file, 'inputMessageId': active[5]}] if active[5] else [file]
                                active[3].add(key)
                        self.save(profile, message, 'out', refs=refs)
                except Exception:
                    _log.warning('BRAI_TELEGRAM_JOURNAL_WRITE_FAILED')
                return result

            installed[method] = (original, wrapped, method in cls.__dict__)
            setattr(cls, method, wrapped)

        def restore():
            if self.generation is generation:
                self.generation = None
            for name, (original, wrapped, owned) in installed.items():
                if cls.__dict__.get(name) is wrapped:
                    if owned:
                        setattr(cls, name, original)
                    else:
                        delattr(cls, name)
        self.restore = restore
        return restore
