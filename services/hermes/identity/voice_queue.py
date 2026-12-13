# ABOUTME: Готовит аудио до допуска в native и сохраняет сбои в личном журнале.
# ABOUTME: Повтор будит существующая очередь Telegram после проверки автора и поколения чата.
import asyncio
from datetime import datetime, timezone
import json
import logging
import os
from pathlib import Path
import shlex
import tempfile
import time
import uuid

from .delivery_journal import canonical
from .tool_client import broker_call
from .transcribe import VoiceCancelled, transcribe_audio

logger = logging.getLogger(__name__)


def has_audio(event):
    """Выбрать входы с реальным вложением, включая звуковые документы."""
    return bool(isinstance(event, dict) and event.get('identity_inputs') and
                (event.get('message_type') in ('voice', 'audio') or
                 any(isinstance(t, str) and t.startswith('audio/') for t in event.get('media_types') or [])))


def profile_model(profile):
    """Читать селектор защищённой команды профиля без запуска команды."""
    stt = profile.get('stt', {})
    provider = stt.get('providers', {}).get('brai_local_ai', {})
    if stt.get('enabled') is not True or stt.get('provider') != 'brai_local_ai':
        return None
    args = shlex.split(provider['command'])
    return {key: args[args.index(flag) + 1] for flag, key in
            (('--model-id', 'modelId'), ('--revision', 'revision'), ('--profile-id', 'profileId'))}


class VoiceQueue:
    """Один планировщик на процесс профиля. SQLite переживает смену процесса."""

    def __init__(self, journal, *, call=broker_call, recognize=transcribe_audio, model=None):
        self.model = model
        self.journal, self.call, self.recognize = journal, call, recognize
        self.active = {}
        self.delivery = None
        with journal.open() as db:
            db.execute('''CREATE TABLE IF NOT EXISTS voice_jobs (
                id TEXT PRIMARY KEY, digest TEXT NOT NULL, clips TEXT, ready TEXT,
                failures INTEGER NOT NULL DEFAULT 0, due REAL NOT NULL DEFAULT 0,
                report TEXT, case_id TEXT)''')

            columns = {r[1] for r in db.execute('PRAGMA table_info(voice_jobs)')}
            if 'route' not in columns:
                db.execute('ALTER TABLE voice_jobs ADD COLUMN route TEXT')
            if 'cancelled' not in columns:
                db.execute('ALTER TABLE voice_jobs ADD COLUMN cancelled INTEGER NOT NULL DEFAULT 0')
            db.execute('''CREATE TABLE IF NOT EXISTS voice_incidents (
                id TEXT PRIMARY KEY, report TEXT NOT NULL, case_id TEXT)''')

    def cancelled(self, ident, digest=None):
        with self.journal.open() as db:
            row = db.execute('SELECT cancelled,digest FROM voice_jobs WHERE id=?', (ident,)).fetchone()
            if row and digest is not None and row[1] != digest:
                raise ValueError('DELIVERY_INPUT_CONFLICT')
            return bool(row and row[0])

    def cancel(self, *, ident=None, route=None):
        """Запретить следующие вызовы и принятие позднего текста до возврата из RPC."""
        if (ident is None) == (route is None):
            raise ValueError('VOICE_CANCELLATION_TARGET_REQUIRED')
        with self.journal.open() as db:
            changed = db.execute("""UPDATE voice_jobs SET cancelled=1, ready=NULL, due=0
                WHERE (id=? OR route=?) AND cancelled=0
                AND NOT EXISTS (SELECT 1 FROM input_deliveries WHERE input_deliveries.id=voice_jobs.id)""",
                (ident, canonical(route) if route is not None else None)).rowcount
        return bool(changed)

    def waiting(self, ident, digest):
        """Не скачивать повторно вложение, пока исполнитель занят или ожидает повтора."""
        with self.journal.open() as db:
            row = db.execute('SELECT digest,due FROM voice_jobs WHERE id=?', (ident,)).fetchone()
        if row and row[0] != digest:
            raise ValueError('DELIVERY_INPUT_CONFLICT')
        return ident in self.active or bool(row and row[1] > time.time())

    async def prepare(self, message, ident, digest, route=None):
        """Сохранить исходные артефакты и разрешить ход только с полной расшифровкой."""
        import brai_files
        self.journal.identity(ident, digest)
        if self.waiting(ident, digest):
            return False
        with self.journal.open() as db:
            db.execute('INSERT OR IGNORE INTO voice_jobs(id,digest,route) VALUES(?,?,?)',
                       (ident, digest, canonical(route)))
        if self.cancelled(ident):
            return False
        message._brai_durable_voice = True
        try:
            await brai_files.accept_event(message, admit=False)
            clips = {op: path for path, op in message._brai_voice_operations.items()
                     if path in message._brai_audio_paths or len(message.media_urls) == 1}
            if not clips:
                raise ValueError('INVALID_AUDIO_ARTIFACT')
            binding = canonical(sorted(clips))
            with self.journal.open() as db:
                previous, ready, stopped = db.execute(
                    'SELECT clips,ready,cancelled FROM voice_jobs WHERE id=?', (ident,)).fetchone()
                if stopped:
                    return False
                if previous and previous != binding:
                    raise ValueError('VOICE_INPUT_CHANGED')
                if ready is not None:
                    message._brai_voice_texts = json.loads(ready)
                    return True
                db.execute('UPDATE voice_jobs SET clips=? WHERE id=?', (binding, ident))
        except Exception as exc:
            self._failed(ident, 'publication', exc)
            return False
        self.active[ident] = asyncio.create_task(self._run(ident, clips))
        return False

    def _observe(self, method, params, **kwargs):
        value = self.call(method, params, **kwargs)
        if method not in ('tools.call', 'voice.call') or params.get('name') not in ('transcription_request_submit', 'transcription_request_get'):
            return value
        record = value.get('request') if isinstance(value, dict) else None
        if not isinstance(record, dict) or record.get('externalIncident') is not True:
            return value
        code = record.get('externalFailure')
        if code not in ('GROQ_QUOTA', 'GROQ_REJECTED', 'GROQ_UNAVAILABLE',
                        'GROQ_INVALID_RESULT', 'EXTERNAL_ROUTE_UNAVAILABLE'):
            return value
        ident = str(uuid.UUID(record['requestId']))
        report = {'request_id': ident, 'observation': {
            'title': 'Недоступна расшифровка через Groq', 'component_id': 'transcription',
            'operation': 'groq_first', 'error_code': code, 'run_id': ident,
            'expected': 'Получить текст голосового сообщения от Groq.',
            'observed': 'Внешняя расшифровка не дала результата. Выбран локальный резерв.'}}
        with self.journal.open() as db:
            db.execute('INSERT OR IGNORE INTO voice_incidents(id, report) VALUES(?, ?)', (ident, canonical(report)))
        return value

    def _recognize(self, ident, clips):
        def checked_call(method, params, **kwargs):
            if self.cancelled(ident):
                raise VoiceCancelled('CANCELLED')
            if method == 'tools.call' and params['name'].startswith('transcription_'):
                method = 'voice.call'
            result = self._observe(method, params, **kwargs)
            if self.cancelled(ident):
                raise VoiceCancelled('CANCELLED')
            return result

        texts = {}
        workspace = Path(os.environ['HERMES_HOME']) / 'workspace'
        with tempfile.TemporaryDirectory(dir=workspace) as tmp:
            for op, path in clips.items():
                output = Path(tmp) / op
                self.recognize(path, output, self.model, call=checked_call, operation_id=op,
                               report_incidents=True)
                texts[op] = output.read_text(encoding='utf-8')
        return canonical(texts)

    async def _run(self, ident, clips):
        try:
            texts = await asyncio.to_thread(self._recognize, ident, clips)
            with self.journal.open() as db:
                db.execute('UPDATE voice_jobs SET ready=?,due=0 WHERE id=? AND cancelled=0', (texts, ident))
        except VoiceCancelled:
            self.cancel(ident=ident)
        except Exception as exc:
            if not self.cancelled(ident):
                self._failed(ident, 'transcription', exc)
        finally:
            self.active.pop(ident, None)
            self.flush()

    def _failed(self, ident, stage, exc):
        code = getattr(exc, 'voice_code', None) or ('DEADLINE_EXCEEDED' if isinstance(exc, TimeoutError)
                else 'DEPENDENCY_UNAVAILABLE' if isinstance(exc, ConnectionError) else 'VOICE_PREPARATION_FAILED')
        report = {'request_id': str(uuid.uuid4()), 'observation': {
            'title': 'Сбой подготовки голосового сообщения', 'component_id': 'hermes',
            'operation': stage, 'run_id': ident, 'error_code': code,
            'expected': 'Получить полный текст до передачи сообщения агенту.',
            'observed': 'Попытка не дала текста. Вход сохранён для повтора.',
            'client_occurred_at': datetime.now(timezone.utc).isoformat()}}
        with self.journal.open() as db:
            # AIDEV-NOTE: Нарастающая пауза в секундах. Срока жизни задания нет.
            db.execute('''UPDATE voice_jobs SET failures=failures+1,due=?+failures+1,
                        report=coalesce(report,?) WHERE id=?''', (time.time(), canonical(report), ident))
        logger.warning('voice_attempt_failed stage=%s code=%s id=%s', stage, code, ident)
        if ident not in self.active:
            self.flush()

    def flush(self):
        """Доставлять отчёты независимо от готовности голоса и отправки ответа."""
        if self.delivery is None or self.delivery.done():
            self.delivery = asyncio.create_task(asyncio.to_thread(self._send_reports))

    def _send_reports(self):
        with self.journal.open() as db:
            rows = db.execute('''SELECT id,report,0 FROM voice_jobs WHERE report IS NOT NULL AND case_id IS NULL
                              UNION ALL SELECT id,report,1 FROM voice_incidents WHERE case_id IS NULL''').fetchall()
        for ident, raw, incident in rows:
            try:
                value = self.call('tools.call', {'name': 'bug_hunt_report', 'args': json.loads(raw)})
                case = str(uuid.UUID(value['case_id']))
                if value['request_id'] != json.loads(raw)['request_id']:
                    raise ValueError('REPORT_RECEIPT_MISMATCH')
                with self.journal.open() as db:
                    table = 'voice_incidents' if incident else 'voice_jobs'
                    db.execute(f'UPDATE {table} SET case_id=? WHERE id=? AND report=?', (case, ident, raw))
            except Exception:
                logger.warning('voice_report_pending id=%s', ident)
