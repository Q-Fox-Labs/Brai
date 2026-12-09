# ABOUTME: Сохраняет исключительное владение входами Telegram и квитанции Приёма.
# ABOUTME: Использует действующий durable transport SQLite без смены старой таблицы.
from contextlib import contextmanager
import json
import os
import re

from .update_inbox import canonical


class IntakeIngressStore:
    def __init__(self, transport):
        self.transport = transport
        with self.open() as db:
            db.execute('''CREATE TABLE IF NOT EXISTS intake_telegram_route (
                bot_id TEXT NOT NULL, update_id TEXT NOT NULL, route TEXT NOT NULL CHECK(route IN ('legacy','intake')),
                PRIMARY KEY(bot_id,update_id))''')
            db.execute('''CREATE TABLE IF NOT EXISTS intake_telegram_event (
                event_id TEXT PRIMARY KEY, wire TEXT NOT NULL, native TEXT NOT NULL, ack TEXT)''')
            db.execute('''CREATE TABLE IF NOT EXISTS intake_telegram_bound_wire (event_id TEXT PRIMARY KEY)''')
            db.execute('''CREATE TABLE IF NOT EXISTS intake_telegram_update (
                bot_id TEXT NOT NULL, update_id TEXT NOT NULL, event_id TEXT NOT NULL,
                PRIMARY KEY(bot_id,update_id))''')
            db.execute('''CREATE TABLE IF NOT EXISTS intake_telegram_file (
                file_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, size INTEGER NOT NULL)''')
            db.execute('''CREATE TABLE IF NOT EXISTS intake_telegram_album (
                material_id TEXT NOT NULL, revision INTEGER NOT NULL, event_id TEXT NOT NULL UNIQUE,
                PRIMARY KEY(material_id,revision))''')
            db.execute('''CREATE TABLE IF NOT EXISTS intake_telegram_album_item (
                material_id TEXT NOT NULL, item_id TEXT NOT NULL, PRIMARY KEY(material_id,item_id))''')
            db.execute('''CREATE TABLE IF NOT EXISTS intake_hermes_job (
                operation_id TEXT PRIMARY KEY, delivery_id TEXT NOT NULL UNIQUE, wire TEXT NOT NULL,
                result TEXT, ack TEXT)''')
        self.transport._sync()

    @contextmanager
    def open(self):
        db = self.transport._open()
        try:
            with db:
                yield db
        finally:
            db.close()

    @staticmethod
    def _event(row):
        return tuple(json.loads(row[key]) if row[key] is not None else None for key in ('wire', 'native', 'ack'))

    def saved_event(self, event_id):
        with self.open() as db:
            row = db.execute('SELECT * FROM intake_telegram_event WHERE event_id=?', (event_id,)).fetchone()
            return self._event(row) if row else None

    def split_updates(self, bot_id, update_ids):
        with self.open() as db:
            values = [db.execute('''SELECT event_id FROM intake_telegram_update WHERE bot_id=? AND update_id=?''',
                                 (bot_id, str(ident))).fetchone() for ident in update_ids]
            return ([ident for ident, value in zip(update_ids, values) if value is None],
                    list(dict.fromkeys(value[0] for value in values if value is not None)))

    def album_revision(self, material_id):
        with self.open() as db:
            return db.execute('SELECT COALESCE(MAX(revision),0) FROM intake_telegram_album WHERE material_id=?',
                              (material_id,)).fetchone()[0] + 1

    def stage(self, event, native, files):
        ref = event['data']['sourceRef']
        with self.open() as db:
            db.execute('BEGIN IMMEDIATE')
            if ref.get('mediaGroupId') is not None:
                material, revision = (event['data'][key] for key in ('materialId', 'revision'))
                expected = db.execute('SELECT COALESCE(MAX(revision),0)+1 FROM intake_telegram_album WHERE material_id=?',
                                      (material,)).fetchone()[0]
                if expected != revision:
                    raise PermissionError('Intake album revision changed')
                db.execute('INSERT INTO intake_telegram_album VALUES(?,?,?)', (material, revision, event['eventId']))
                db.executemany('INSERT INTO intake_telegram_album_item VALUES(?,?)',
                               [(material, item['itemId']) for item in native['files']])
            db.execute('INSERT INTO intake_telegram_event VALUES(?,?,?,NULL)',
                       (event['eventId'], canonical(event), canonical(native)))
            for ident in ref['telegramUpdateIds']:
                cur = db.execute('''UPDATE release_transport SET state='handled'
                    WHERE bot_id=? AND update_id=? AND state='captured' AND EXISTS (
                        SELECT 1 FROM intake_telegram_route r WHERE r.bot_id=release_transport.bot_id
                        AND r.update_id=release_transport.update_id AND r.route='intake')''', (ref['botId'], ident))
                if cur.rowcount != 1:
                    raise PermissionError('Intake does not own Telegram update')
                db.execute('INSERT INTO intake_telegram_update VALUES(?,?,?)', (ref['botId'], ident, event['eventId']))
            db.executemany('INSERT INTO intake_telegram_file VALUES(?,?,?)',
                           [(ident, event['eventId'], size) for ident, size in files.items()])

    def earlier_album_pending(self, event, *, require_jobs=False):
        data = event['data']
        if data['revision'] == 1:
            return False
        with self.open() as db:
            if require_jobs:
                return db.execute('''SELECT 1 FROM intake_telegram_album a
                    LEFT JOIN intake_hermes_job j ON json_extract(j.wire,'$.event.eventId')=a.event_id
                    WHERE a.material_id=? AND a.revision<? AND (j.ack IS NULL) LIMIT 1''',
                    (data['materialId'], data['revision'])).fetchone() is not None
            return db.execute('''SELECT 1 FROM intake_telegram_album a
                JOIN intake_telegram_event e ON e.event_id=a.event_id
                WHERE a.material_id=? AND a.revision<? AND e.ack IS NULL LIMIT 1''',
                (data['materialId'], data['revision'])).fetchone() is not None

    def pending_events(self):
        with self.open() as db:
            rows = db.execute('SELECT event_id FROM intake_telegram_event WHERE ack IS NULL ORDER BY rowid').fetchall()
            return [row[0] for row in rows]

    def finish_event(self, event_id, ack):
        with self.open() as db:
            db.execute('UPDATE intake_telegram_event SET ack=? WHERE event_id=? AND ack IS NULL',
                       (canonical(ack), event_id))

    def bound_wire(self, event_id):
        with self.open() as db:
            row = db.execute('''SELECT e.wire FROM intake_telegram_event e
                JOIN intake_telegram_bound_wire b USING(event_id) WHERE e.event_id=?''', (event_id,)).fetchone()
            return json.loads(row[0]) if row else None

    def bind_wire(self, event):
        event_id = event['eventId']
        value = canonical(event)
        with self.open() as db:
            db.execute('BEGIN IMMEDIATE')
            stored = db.execute('SELECT wire,ack FROM intake_telegram_event WHERE event_id=?', (event_id,)).fetchone()
            if stored is None:
                raise ValueError('Intake wire unavailable')
            sealed = db.execute('SELECT 1 FROM intake_telegram_bound_wire WHERE event_id=?', (event_id,)).fetchone()
            if sealed or stored['ack'] is not None:
                return json.loads(stored['wire'])
            db.execute('UPDATE intake_telegram_event SET wire=? WHERE event_id=?', (value, event_id))
            db.execute('INSERT INTO intake_telegram_bound_wire VALUES(?)', (event_id,))
            return event

    def file(self, file_id):
        with self.open() as db:
            row = db.execute('SELECT event_id,size FROM intake_telegram_file WHERE file_id=?', (file_id,)).fetchone()
            return tuple(row) if row else None

    def release_completed_files(self, directory, operation_id=None):
        """Убрать копии загрузки после подтверждённой успешной обработки их Артефактов."""
        with self.open() as db:
            if operation_id is None and not db.execute('SELECT 1 FROM intake_telegram_file LIMIT 1').fetchone():
                return
            # После рестарта сверяем предыдущие квитанции один раз, обычно читаем одно задание по PK.
            query = """SELECT f.file_id FROM intake_hermes_job j
                JOIN json_each(j.wire,'$.event.data.attachments') a
                JOIN intake_telegram_file f ON f.file_id=json_extract(a.value,'$.fileId')
                    AND f.event_id=json_extract(j.wire,'$.event.eventId')
                WHERE j.ack IS NOT NULL AND json_extract(j.result,'$.data.outcome')='succeeded'"""
            files = (db.execute(query) if operation_id is None else
                     db.execute(query + ' AND j.operation_id=?', (operation_id,))).fetchall()
            if not files:
                return
            # Сначала удаляем байты: после сбоя оставшаяся запись позволяет завершить уборку.
            folder = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                for (file_id,) in files:
                    if not re.fullmatch(r'[0-9a-f]{64}', file_id):
                        raise ValueError('Invalid staged file identity')
                    try:
                        os.unlink(file_id, dir_fd=folder)
                    except FileNotFoundError:
                        pass
                os.fsync(folder)
            finally:
                os.close(folder)
            db.executemany('DELETE FROM intake_telegram_file WHERE file_id=?', files)

    def register_job(self, delivery_id, job):
        wire = canonical(job)
        with self.open() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT delivery_id,wire FROM intake_hermes_job WHERE operation_id=?',
                             (job['operationId'],)).fetchone()
            if row is not None:
                if tuple(row) != (delivery_id, wire):
                    raise PermissionError('Intake job input changed')
                return
            db.execute('INSERT INTO intake_hermes_job VALUES(?,?,?,NULL,NULL)',
                       (job['operationId'], delivery_id, wire))

    def job_context(self, delivery_id):
        with self.open() as db:
            row = db.execute('SELECT wire FROM intake_hermes_job WHERE delivery_id=?', (delivery_id,)).fetchone()
            return json.loads(row['wire']) if row else None

    def pending_jobs(self):
        with self.open() as db:
            rows = db.execute('SELECT wire,result FROM intake_hermes_job WHERE ack IS NULL ORDER BY rowid').fetchall()
            return [(json.loads(row['wire']), json.loads(row['result']) if row['result'] else None) for row in rows]

    def save_result(self, operation_id, event):
        value = canonical(event)
        with self.open() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT result FROM intake_hermes_job WHERE operation_id=?', (operation_id,)).fetchone()
            if row is None or row['result'] is not None and row['result'] != value:
                raise PermissionError('Intake result changed')
            db.execute('UPDATE intake_hermes_job SET result=? WHERE operation_id=?', (value, operation_id))

    def finish_job(self, operation_id, ack):
        with self.open() as db:
            db.execute('UPDATE intake_hermes_job SET ack=? WHERE operation_id=? AND result IS NOT NULL AND ack IS NULL',
                       (canonical(ack), operation_id))
