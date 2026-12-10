# ABOUTME: Хранит подтверждённые ingress маршруты и принадлежность сообщений.
# ABOUTME: Не сохраняет текст, callback data, ключи или историю пользователя.
"""Локальный журнал транспортных прав переживает перезапуск ingress."""
import json
import os
from pathlib import Path
import sqlite3
import stat


class RouteLedger:
    """Права связаны со всей актуальной UID/Auth привязкой, а не только chat ID."""
    def __init__(self, path=':memory:'):
        if path != ':memory:':
            path = Path(path)
            parent = path.parent.lstat()
            if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.getuid() or parent.st_mode & 0o022:
                raise PermissionError('Unprotected route directory')
            fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
            try:
                info = os.fstat(fd)
                if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                        or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600):
                    raise PermissionError('Unprotected route ledger')
            finally:
                os.close(fd)
        self.db = sqlite3.connect(str(path), isolation_level=None, timeout=3)
        self.db.execute('PRAGMA journal_mode=DELETE')
        self.db.execute('PRAGMA synchronous=FULL')
        self.db.execute('CREATE TABLE IF NOT EXISTS routes (owner TEXT, chat TEXT, thread TEXT, metadata TEXT NOT NULL, PRIMARY KEY(owner,chat,thread))')
        self.db.execute('CREATE TABLE IF NOT EXISTS messages (owner TEXT, chat TEXT, thread TEXT, message TEXT, outgoing INTEGER NOT NULL, PRIMARY KEY(owner,chat,thread,message,outgoing))')
        self.db.execute('CREATE TABLE IF NOT EXISTS topic_names (bot TEXT, chat TEXT, thread TEXT, owner TEXT, state TEXT NOT NULL, PRIMARY KEY(bot,chat,thread))')
        self.db.execute('CREATE TABLE IF NOT EXISTS avatar_welcome (owner TEXT, chat TEXT, PRIMARY KEY(owner,chat))')
        self.db.execute('CREATE TABLE IF NOT EXISTS project_file_delivery '
                        '(operation TEXT PRIMARY KEY, state TEXT NOT NULL, message TEXT)')

    @staticmethod
    def owner(profile):
        """Смена binding автоматически лишает новый профиль прежних транспортных прав."""
        return json.dumps([profile['uid'], profile['userId'], profile.get('profileId'),
                           str(profile.get('authorTelegramId', profile['telegramId']))], separators=(',', ':'))

    def admit(self, profile, route, metadata, message_id=None):
        """Запомнить маршрут после broker ingress.admit либо доверенного createForumTopic."""
        self.db.execute('INSERT OR REPLACE INTO routes VALUES (?,?,?,?)',
            (self.owner(profile), *route, json.dumps(metadata, sort_keys=True)))
        if message_id:
            self.record(profile, route, message_id, outgoing=False)

    def metadata(self, profile, route):
        row = self.db.execute('SELECT metadata FROM routes WHERE owner=? AND chat=? AND thread=?',
                              (self.owner(profile), *route)).fetchone()
        return json.loads(row[0]) if row else None

    def record(self, profile, route, message_id, outgoing=True):
        """Записать только подтверждённый Telegram message ID."""
        if not str(message_id).isdecimal() or int(message_id) <= 0:
            raise ValueError('Invalid Telegram message receipt')
        self.db.execute('INSERT OR IGNORE INTO messages VALUES (?,?,?,?,?)',
            (self.owner(profile), *route, str(message_id), int(outgoing)))

    def owns(self, profile, route, message_id, outgoing=None):
        values = (self.owner(profile), *route, str(message_id))
        query = 'SELECT 1 FROM messages WHERE owner=? AND chat=? AND thread=? AND message=?'
        if outgoing is not None:
            query += ' AND outgoing=?'
            values += (int(outgoing),)
        return self.db.execute(query, values).fetchone() is not None

    def welcome_claimed(self, profile, chat):
        """Узнать, начиналась ли сетевая отправка первого кружочка этой привязке."""
        return self.db.execute('SELECT 1 FROM avatar_welcome WHERE owner=? AND chat=?',
                               (self.owner(profile), chat)).fetchone() is not None

    def claim_welcome(self, profile, chat):
        """Однократно зарезервировать отправку перед сетью, включая неизвестный исход."""
        return self.db.execute('INSERT OR IGNORE INTO avatar_welcome VALUES (?,?)',
                               (self.owner(profile), chat)).rowcount == 1

    def project_file_receipt(self, operation):
        row = self.db.execute('SELECT state,message FROM project_file_delivery WHERE operation=?',
                              (operation,)).fetchone()
        if row is None:
            return None
        state, message = row
        return {'status': state, **({'messageId': message} if message is not None else {})}

    def claim_project_file_delivery(self, operation):
        return self.db.execute("INSERT OR IGNORE INTO project_file_delivery VALUES (?,'outcome_unknown',NULL)",
                               (operation,)).rowcount == 1

    def finish_project_file_delivery(self, operation, state, message=None):
        self.db.execute("UPDATE project_file_delivery SET state=?,message=? WHERE operation=? AND state='outcome_unknown'",
                        (state, message, operation))

    def stage_topic_name(self, route, owner):
        """Учитывать подтверждённое Telegram создание только один раз."""
        self.db.execute("INSERT OR IGNORE INTO topic_names VALUES (?,?,?,?,'pending')",
                        (*route, owner))

    def claim_topic_name(self, route, owner):
        """Первое сообщение подтверждённого владельца занимает попытку."""
        return self.db.execute("UPDATE topic_names SET state='claimed' "
            "WHERE bot=? AND chat=? AND thread=? AND owner=? AND state='pending'",
            (*route, owner)).rowcount == 1

    def topic_name_current(self, route, owner):
        """Проверить, что подтверждённая ручная правка не отменила попытку."""
        return self.db.execute("SELECT 1 FROM topic_names WHERE bot=? AND chat=? AND thread=? "
            "AND owner=? AND state='claimed'", (*route, owner)).fetchone() is not None

    def change_topic_name_state(self, route, owner, previous, state):
        """Записать исход попытки, сохраняя более новую отмену."""
        self.db.execute("UPDATE topic_names SET state=? WHERE bot=? AND chat=? AND thread=? AND owner=? AND state=?",
                        (state, *route, owner, previous))

    def cancel_topic_name(self, route):
        """Сохранить отмену, в том числе доставленную раньше события создания."""
        self.db.execute("INSERT INTO topic_names VALUES (?,?,?,NULL,'cancelled') "
                        "ON CONFLICT(bot,chat,thread) DO UPDATE SET state='cancelled' "
                        "WHERE topic_names.state IN ('pending','claimed')", route)

    def close(self):
        self.db.close()
