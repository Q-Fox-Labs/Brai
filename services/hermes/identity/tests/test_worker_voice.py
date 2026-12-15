# ABOUTME: Проверяет возврат Telegram STT после отказа модели и потери квитанции Bug Hunt.
# ABOUTME: Использует настоящий личный журнал и команду распознавания с тестовыми портами.
import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import uuid
import wave

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from identity.delivery_journal import DeliveryJournal
from identity.voice_queue import VoiceQueue
from files.native import transcribe_voice_once


class VoiceRecovery(unittest.IsolatedAsyncioTestCase):
    async def test_restart_after_terminal_failure_and_unknown_report(self):
        """Два запуска worker возвращают один текст и одну заявку без повторного submit живой попытки."""
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            (home / 'workspace').mkdir()
            source = home / 'test.wav'
            with wave.open(str(source), 'wb') as audio:
                audio.setparams((1, 2, 16000, 0, 'NONE', ''))
                audio.writeframes(bytes(33 * 32000))
            ident, digest, op = '1'*64, '2'*64, '3'*64
            model = {'modelId': 'local', 'profileId': 'profile', 'revision': 'test'}
            requests, reports, cases = [], [], {}
            first, second = str(uuid.uuid4()), str(uuid.uuid4())
            artifact = str(uuid.uuid4())

            async def accept(event, admit):
                self.assertFalse(admit)
                event._brai_voice_operations = {str(source): op}
                event._brai_audio_paths = {str(source)}

            def call(method, params, **kwargs):
                if method == 'files.publish':
                    return {'artifactId': artifact, 'mimeType': 'audio/wav'}
                action, args = params['name'], params['args']
                if action == 'transcription_settings_get':
                    return {'settings': {'defaultLocalModel': model}}
                if action == 'transcription_request_submit':
                    requests.append(args)
                    failed = len(requests) == 1
                    return {'request': {'requestId': first if failed else second,
                            'requestedModel': args['requestedModel'], 'actualModel': None if failed else model,
                            'taskState': 'failed' if failed else 'succeeded', 'errorCode': 'DEADLINE_EXCEEDED'}}
                if action == 'transcription_result_get':
                    self.assertEqual(args['requestId'], second)
                    return {'state': 'available', 'result': {'requestId': second, 'actualModel': model, 'text': 'Готово'}}
                self.assertEqual(action, 'bug_hunt_report')
                reports.append(args)
                case = cases.setdefault(args['request_id'], str(uuid.uuid4()))
                if len(reports) == 1:
                    raise ConnectionError()
                return {'case_id': case, 'request_id': args['request_id']}

            def reopen():
                return VoiceQueue(DeliveryJournal(home / 'identity-delivery.sqlite3', 'owner'), call=call)

            with patch.dict(os.environ, HERMES_HOME=directory), patch.dict(sys.modules, brai_files=SimpleNamespace(accept_event=accept)):
                event = SimpleNamespace(media_urls=[str(source)])
                queue = reopen()
                self.assertFalse(await queue.prepare(event, ident, digest))
                self.assertTrue(queue.waiting(ident, digest))
                await queue.active[ident]
                await queue.delivery
                queue = reopen()
                with queue.journal.open() as db:
                    self.assertEqual(db.execute('SELECT failures,case_id FROM voice_jobs').fetchone(), (1, None))
                    db.execute('UPDATE voice_jobs SET due=0')
                self.assertFalse(await queue.prepare(event, ident, digest))
                await queue.active[ident]
                await queue.delivery
                queue = reopen()
                self.assertTrue(await queue.prepare(event, ident, digest))
                self.assertEqual(await transcribe_voice_once(event, str(source), None), ('Готово', '"Готово"'))
                queue.flush()
                await queue.delivery
                queue.flush()
                await queue.delivery
                with self.assertRaises(ValueError):
                    queue.waiting(ident, '4' * 64)
                self.assertEqual(len(requests), 2)
                self.assertNotEqual(requests[0]['clientIdempotencyKey'], requests[1]['clientIdempotencyKey'])
                self.assertEqual(requests[0]['audioArtifactId'], requests[1]['audioArtifactId'])
                self.assertEqual(len(cases), 1)
                self.assertEqual(reports, [reports[0]] * 2)
                self.assertNotIn('Готово', json.dumps(reports, ensure_ascii=False))
                self.assertEqual(reports[0]['observation']['error_code'], 'DEADLINE_EXCEEDED')

    async def test_provider_outage_survives_restart_and_ack_loss(self):
        """При успешном резерве первый отказ тоже получает квитанцию Bug Hunt."""
        from identity.profiles import stt_config
        from identity.voice_queue import profile_model
        model = {'modelId':'gigaam-v4-ctc', 'revision':'test', 'profileId':'gigaam_pytorch'}
        self.assertEqual(profile_model({'stt':stt_config(model)}), model)
        reports = []
        request = {'externalIncident':True, 'externalFailure':'GROQ_QUOTA', 'requestId':str(uuid.uuid4())}

        def call(method, params, **kwargs):
            if params['name'] == 'bug_hunt_report':
                reports.append(params['args'])
                if len(reports) == 1:
                    raise ConnectionError()
                return {'case_id':str(uuid.uuid4()), 'request_id':params['args']['request_id']}
            return {'request':request}

        with tempfile.TemporaryDirectory() as directory:
            for _ in range(3):
                journal = DeliveryJournal(Path(directory) / 'identity-delivery.sqlite3', 'owner')
                queue = VoiceQueue(journal, call=call)
                queue._observe('tools.call', {'name':'transcription_request_get'})
                queue.flush()
                await queue.delivery
            self.assertEqual(len(reports), 2)
            self.assertEqual(reports[0], reports[1])
            self.assertEqual(reports[0]['observation']['error_code'], 'GROQ_QUOTA')

    async def test_cancelled_request_and_chat_pause_block_replay_and_late_success(self):
        from identity.transcribe import VoiceCancelled
        from threading import Event
        for pause in [False, True]:
            with tempfile.TemporaryDirectory() as directory:
                home = Path(directory)
                (home / 'workspace').mkdir()
                journal = DeliveryJournal(home / 'delivery.sqlite3', 'owner')
                started, release = Event(), Event()
                ident, digest = '5'*64, '6'*64

                async def accept(event, admit):
                    self.assertTrue(event._brai_durable_voice)
                    event._brai_voice_operations = {'file':'a'*64}
                    event._brai_audio_paths = {'file'}

                def recognize(path, output, model, **kwargs):
                    if not pause:
                        raise VoiceCancelled('CANCELLED')
                    started.set()
                    release.wait()
                    output.write_text('late')

                with patch.dict(os.environ, HERMES_HOME=directory), patch.dict(sys.modules, brai_files=SimpleNamespace(accept_event=accept)):
                    event = SimpleNamespace(media_urls=['file'])
                    queue = VoiceQueue(journal, recognize=recognize)
                    await queue.prepare(event, ident, digest, ('42',''))
                    if pause:
                        await asyncio.to_thread(started.wait)
                        try:
                            self.assertFalse(queue.cancel(route=('43','')))
                            self.assertTrue(queue.cancel(route=('42','')))
                        finally:
                            release.set()
                    await queue.active[ident]
                    await queue.delivery
                    queue = VoiceQueue(journal)
                    self.assertTrue(queue.cancelled(ident, digest))
                    self.assertFalse(await queue.prepare(event, ident, digest))
                    self.assertFalse(queue.active)
                    with journal.open() as db:
                        self.assertEqual(db.execute('SELECT ready,report,failures FROM voice_jobs').fetchone(), (None,None,0))
