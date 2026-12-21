# ABOUTME: Проверяет личный STT через broker без настоящей модели и Telegram.
# ABOUTME: Проверяет контракт Transcription, связь квитанции с файлом и отсутствие output при отказе.
import json
from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import shlex
import sqlite3
import sys
import subprocess
import tempfile
import unittest
import wave
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from identity.profiles import stt_config
from identity.audio_parts import PREPARE_TIMEOUT, RATE, audio_info, audio_parts
from identity.transcribe import PART_TIMEOUT, main, transcribe_audio, transcribe_file

MODEL = {'modelId': 'selected-model', 'revision': 'selected-revision', 'profileId': 'selected-profile'}
AID = '11111111-1111-4111-8111-111111111111'
RID = '22222222-2222-4222-8222-222222222222'
REQUESTED_MODEL = {'route': 'groq_first', 'selection': 'required', 'modelId': MODEL['modelId']}


def submitted(args, *, state='succeeded'):
    # Полный закрытый PublicRequestView без внутренних owner/asset/selector полей.
    finished = state == 'succeeded'
    return {'request': {'requestId': RID, 'requestedModel': args.get('requestedModel', REQUESTED_MODEL),
                        'actualModel': MODEL if finished else None, 'taskState': state,
                        'resultState': 'available' if finished else 'not_ready', 'revision': 1,
                        'errorCode': None, 'createdAt': '2026-11-25T00:00:00Z',
                        'updatedAt': '2026-11-25T00:00:00Z'}}


def recognized(text):
    return {'state': 'available', 'result': {'requestId': RID, 'actualModel': MODEL, 'text': text,
                                             'segments': None}}


class TranscriptionTests(unittest.TestCase):
    """Проверить результат command provider и его границы."""

    def test_manual_command_can_invoke_the_default_without_a_selector(self):
        argv = ['transcribe', '--input', '/workspace/video.mp4', '--output', '/workspace/result.txt']
        with patch.object(sys, 'argv', argv), patch('identity.transcribe.transcribe_audio') as transcribe:
            self.assertEqual(main(), 0)
        transcribe.assert_called_once_with('/workspace/video.mp4', '/workspace/result.txt', None, operation_id=None)

    def test_command_keeps_the_native_selector(self):
        argv = ['transcribe', '--input', '/workspace/voice.ogg', '--output', '/workspace/result.txt']
        native_args = argv + ['--model-id', MODEL['modelId'], '--revision', MODEL['revision'],
                              '--profile-id', MODEL['profileId'], '--operation-id', 'a' * 64]
        with patch('identity.transcribe.transcribe_audio') as transcribe, patch('identity.transcribe.broker_call') as call:
            with patch.object(sys, 'argv', native_args):
                self.assertEqual(main(), 0)
            call.assert_not_called()
            transcribe.assert_called_once_with('/workspace/voice.ogg', '/workspace/result.txt', MODEL, operation_id='a' * 64)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.source = Path(self.temp.name) / 'voice.ogg'
        self.source.write_bytes(b'OggSfixture')
        self.output = Path(self.temp.name) / 'transcript.txt'
        self.calls = []

    def call(self, method, params, **kwargs):
        self.calls.append((method, params, kwargs))
        if method == 'files.publish':
            return {'artifactId': AID, 'mimeType': 'audio/ogg'}
        if params['name'] == 'transcription_request_submit':
            return submitted(params['args'])
        self.assertEqual(params, {'name': 'transcription_result_get', 'args': {'requestId': RID}})
        return recognized('Проверка голоса.\nТочные слова.')

    def test_exact_text_and_ids_without_owner_credentials_or_repeat(self):
        transcribe_file(self.source, self.output, MODEL, call=self.call)
        self.assertEqual(self.output.read_text(), 'Проверка голоса.\nТочные слова.')
        self.assertEqual(self.output.stat().st_mode & 0o777, 0o600)
        self.assertEqual([m for m, _, _ in self.calls], ['files.publish', 'tools.call', 'tools.call'])
        args = self.calls[1][1]['args']
        self.assertEqual(self.calls[1][1]['name'], 'transcription_request_submit')
        self.assertEqual(args['audioArtifactId'], AID)
        self.assertEqual(args['requestedModel'], {'route':'groq_first', 'selection':'required', 'modelId': MODEL['modelId']})
        self.assertIsNotNone(datetime.fromisoformat(args['deadlineAt']).utcoffset())
        self.assertNotIn('ownerId', args)
        self.assertNotIn('token', json.dumps(self.calls))
        self.assertGreater(self.calls[0][2]['timeout'], self.calls[1][2]['timeout'])

    def test_native_ingest_artifact_is_owner_checked_without_another_upload(self):
        source = Path(self.temp.name) / 'results' / AID / 'voice.ogg'
        source.parent.mkdir(parents=True)
        source.write_bytes(b'OggSfixture')
        def fetched(method, params, **kwargs):
            if method == 'files.fetch':
                self.calls.append((method, params, kwargs))
                return {'artifactId': AID, 'mimeType': 'audio/ogg', 'localPath': str(source)}
            return self.call(method, params, **kwargs)
        with patch.dict(os.environ, {'HERMES_HOME': self.temp.name}):
            transcribe_file(source, self.output, MODEL, call=fetched)
        self.assertEqual([m for m, _, _ in self.calls], ['files.fetch', 'tools.call', 'tools.call'])
        self.assertEqual(self.calls[1][1]['args']['audioArtifactId'], AID)

    def test_waits_on_receipt_without_submitting_again(self):
        def running(method, params, **kwargs):
            name = params.get('name')
            if name == 'transcription_request_submit':
                self.calls.append((method, params, kwargs))
                return submitted(params['args'], state='running')
            if name == 'transcription_request_get':
                self.calls.append((method, params, kwargs))
                self.assertEqual(params['args'], {'requestId': RID})
                return submitted(params['args'])
            return self.call(method, params, **kwargs)
        with patch('identity.transcribe.time.sleep'):
            transcribe_file(self.source, self.output, MODEL, call=running)
        self.assertEqual([p['name'] for m, p, _ in self.calls if m == 'tools.call'],
                         ['transcription_request_submit', 'transcription_request_get', 'transcription_result_get'])

    def test_second_explicit_command_can_recognize_the_same_artifact(self):
        for _ in range(2):
            transcribe_file(self.source, self.output, MODEL, call=self.call)
            self.output.unlink()
        submissions = [p['args'] for m, p, _ in self.calls if p.get('name') == 'transcription_request_submit']
        self.assertEqual(len(submissions), 2)
        self.assertNotEqual(submissions[0]['clientIdempotencyKey'], submissions[1]['clientIdempotencyKey'])

    def test_unknown_invoke_never_retries_or_creates_output(self):
        def fail(method, params, **kwargs):
            if method == 'tools.call':
                self.calls.append((method, params, kwargs))
                raise TimeoutError('unknown')
            return self.call(method, params, **kwargs)
        with self.assertRaises(TimeoutError):
            transcribe_file(self.source, self.output, MODEL, call=fail)
        self.assertEqual(len(self.calls), 2)
        self.assertFalse(self.output.exists())

    def test_terminal_service_deadline_has_receipt_and_no_result_or_repeat(self):
        def stopped(method, params, **kwargs):
            if params.get('name') == 'transcription_request_submit':
                self.calls.append((method, params, kwargs))
                result = submitted(params['args'], state='failed')
                result['request']['errorCode'] = 'DEADLINE_EXCEEDED'
                return result
            return self.call(method, params, **kwargs)
        with self.assertLogs('identity.transcribe', level='WARNING') as logs:
            with self.assertRaisesRegex(ValueError, 'TRANSCRIPTION_REQUEST_NOT_COMPLETED'):
                transcribe_file(self.source, self.output, MODEL, call=stopped)
        self.assertIn(RID, logs.output[0])
        self.assertIn('DEADLINE_EXCEEDED', logs.output[0])
        self.assertEqual(len(self.calls), 2)
        self.assertFalse(self.output.exists())

    def test_mismatched_response_and_broker_denial_never_create_output(self):
        for field, value in [('requestId', 'wrong'), ('actualModel', {}),
                             ('text', ''), ('text', ' '), ('text', None)]:
            def changed(method, params, **kwargs):
                result = self.call(method, params, **kwargs)
                if params.get('name') == 'transcription_result_get':
                    result['result'][field] = value
                return result
            with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                transcribe_file(self.source, self.output, MODEL, call=changed)
            self.assertFalse(self.output.exists())
        def lost(method, params, **kwargs):
            if params.get('name') == 'transcription_result_get':
                return {'state': 'lost', 'errorCode': 'RESULT_UNAVAILABLE'}
            return self.call(method, params, **kwargs)
        with self.assertRaises(ValueError):
            transcribe_file(self.source, self.output, MODEL, call=lost)
        self.assertFalse(self.output.exists())
        with self.assertRaises(PermissionError):
            transcribe_file(self.source, self.output, MODEL,
                            call=lambda *a, **k: (_ for _ in ()).throw(PermissionError('denied')))
        with self.assertRaises(ValueError):
            transcribe_file(self.source, self.output, MODEL,
                            call=lambda *a, **k: {'artifactId': AID, 'mimeType': 'text/plain'})

    def test_existing_file_and_symlink_are_not_overwritten(self):
        self.output.write_text('keep')
        with self.assertRaises(ValueError):
            transcribe_file(self.source, self.output, MODEL, call=self.call)
        self.assertEqual(self.output.read_text(), 'keep')
        self.output.unlink()
        self.output.symlink_to(self.source)
        with self.assertRaises(ValueError):
            transcribe_file(self.source, self.output, MODEL, call=self.call)
        self.assertEqual(self.calls, [])
        self.assertEqual(self.source.read_bytes(), b'OggSfixture')

    def test_shared_deadline_prevents_invoke_after_slow_publication(self):
        with patch('identity.transcribe.time.monotonic', side_effect=[0, 0, 181]):
            with self.assertRaises(TimeoutError):
                transcribe_file(self.source, self.output, MODEL, call=self.call)
        self.assertEqual([m for m, _, _ in self.calls], ['files.publish'])

    def test_native_command_uses_explicit_selector_and_no_stt_defaults(self):
        self.assertEqual(stt_config(None), {'enabled': False})
        cfg = stt_config(MODEL)
        self.assertTrue(cfg['enabled'])
        self.assertEqual(cfg['provider'], 'brai_local_ai')
        provider = cfg['providers']['brai_local_ai']
        argv = shlex.split(provider['command'])
        self.assertIn('identity.transcribe', argv)
        for flag, key in [('model-id', 'modelId'), ('revision', 'revision'), ('profile-id', 'profileId')]:
            self.assertEqual(argv[argv.index('--' + flag) + 1], MODEL[key])
        self.assertEqual(provider['timeout'], 200)
        self.assertFalse(provider['normalize'])
        with self.assertRaises(ValueError):
            stt_config({'modelId': 'incomplete'})


class AudioPartTests(unittest.TestCase):
    """Проверить реальные декодеры, порядок и отсутствие частичного output."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name)
        (self.home / 'workspace').mkdir()
        self.output = self.home / 'transcript.txt'

    def make_audio(self, filename, seconds):
        source = self.home / filename
        subprocess.run(['/usr/bin/ffmpeg', '-nostdin', '-v', 'error', '-f', 'lavfi',
                        '-i', 'anullsrc=r=16000:cl=mono', '-t', str(seconds), str(source)],
                       check=True)
        return source

    def test_ogg_telegram_duration_is_cut_without_losing_frames(self):
        source = self.make_audio('long.ogg', 516)
        duration, _ = audio_info(source)
        original = source.read_bytes()
        with tempfile.TemporaryDirectory() as directory:
            lengths = []
            for part in audio_parts(source, Path(directory), duration):
                with wave.open(str(part), 'rb') as stream:
                    self.assertEqual(stream.getframerate(), RATE)
                    lengths.append(stream.getnframes())
            self.assertEqual(list(Path(directory).iterdir()), [])
        self.assertEqual(sum(lengths), 516 * RATE)
        self.assertEqual(len(lengths), 4)
        self.assertTrue(all(length <= 170 * RATE for length in lengths))
        self.assertEqual(source.read_bytes(), original)

    def test_telegram_single_part_waits_for_slow_recognition(self):
        source = self.home / 'diary.wav'
        with wave.open(str(source), 'wb') as wav:
            wav.setparams((2, 2, 48000, 0, 'NONE', 'not compressed'))
            for _ in range(120):
                wav.writeframesraw(bytes(48000 * 2 * 2))
        self.assertGreater(source.stat().st_size, 20 * 1024 ** 2)
        elapsed = 0
        submissions = []

        def advance(seconds):
            nonlocal elapsed
            elapsed += seconds

        def call(method, params, **kwargs):
            if method == 'files.publish':
                self.assertEqual(params['path'], str(source))
                return {'artifactId': AID, 'mimeType': 'audio/wav'}
            if params['name'] == 'transcription_request_submit':
                submissions.append(params['args'])
                deadline = datetime.fromisoformat(params['args']['deadlineAt'])
                self.assertGreater((deadline - datetime.now(timezone.utc)).total_seconds(), 386)
                return submitted(params['args'], state='accepted')
            if params['name'] == 'transcription_request_get':
                self.assertEqual(params['args'], {'requestId': RID})
                return submitted(params['args'], state='running' if elapsed < 386 else 'succeeded')
            self.assertEqual(params, {'name': 'transcription_result_get', 'args': {'requestId': RID}})
            return recognized('Запись дневника')

        with patch.dict(os.environ, {'HERMES_HOME': str(self.home)}), patch('identity.transcribe.time') as clock:
            clock.monotonic.side_effect = lambda: elapsed
            clock.sleep.side_effect = advance
            transcribe_audio(source, self.output, MODEL, call=call, operation_id='a' * 64)
        self.assertEqual(len(submissions), 1)
        self.assertEqual(elapsed, 386)
        self.assertEqual(self.output.read_text(), 'Запись дневника')

    def test_telegram_replays_lost_submission_and_keeps_text_at_deadline(self):
        """Продолжить с той же квитанцией и не запрашивать уже полученный текст."""
        source = self.make_audio('voice.ogg', 33)
        operation = 'c' * 64
        submissions = []
        events = []

        def call(method, params, **kwargs):
            events.append(method if method == 'files.publish' else params['name'])
            if method == 'files.publish':
                return {'artifactId': AID, 'mimeType': 'audio/ogg'}
            if params['name'] == 'transcription_request_submit':
                submissions.append(params['args'])
                if len(submissions) == 1:
                    raise ConnectionError('lost submit receipt')
                return submitted(params['args'])
            self.assertEqual(params, {'name': 'transcription_result_get', 'args': {'requestId': RID}})
            clock.monotonic.return_value = PART_TIMEOUT
            return recognized('Получено на границе срока')

        with patch.dict(os.environ, {'HERMES_HOME': str(self.home)}), patch('identity.transcribe.time') as clock:
            clock.monotonic.return_value = 0
            with self.assertRaises(ConnectionError):
                transcribe_audio(source, self.output, MODEL, call=call, operation_id=operation)
            self.assertFalse(self.output.exists())
            transcribe_audio(source, self.output, MODEL, call=call, operation_id=operation)
            other = self.home / 'after-restart.txt'
            transcribe_audio(source, other, MODEL, call=call, operation_id=operation)
        self.assertEqual(events, ['files.publish', 'transcription_request_submit',
                                  'transcription_request_submit', 'transcription_result_get'])
        self.assertEqual(submissions[0], submissions[1])
        self.assertEqual(self.output.read_text(), 'Получено на границе срока')
        self.assertEqual(other.read_bytes(), self.output.read_bytes())

    def test_lost_submit_keeps_original_reporting_flag_after_restore(self):
        import shutil
        source = self.make_audio('restore.wav', 1)
        operation = '9' * 64
        submissions = []

        def respond(method, params, **kwargs):
            if method == 'files.publish':
                return {'artifactId': AID, 'mimeType': 'audio/wav'}
            if params['name'] == 'transcription_request_submit':
                submissions.append(params['args'])
                if len(submissions) == 1:
                    raise ConnectionError()
                return submitted(params['args'])
            return recognized('готово')

        with patch.dict(os.environ, HERMES_HOME=str(self.home)):
            with self.assertRaises(ConnectionError):
                transcribe_audio(source, self.output, MODEL, call=respond, operation_id=operation)
        checkpoint, = (self.home / 'workspace' / '.stt-progress').glob('*.sqlite3')
        with sqlite3.connect(checkpoint) as db:
            db.execute('ALTER TABLE parts DROP COLUMN report')
        restored = self.home / 'restored'
        shutil.copytree(self.home / 'workspace', restored / 'workspace')
        recovered = restored / 'copy.wav'
        shutil.copyfile(source, recovered)
        with patch.dict(os.environ, HERMES_HOME=str(restored)):
            transcribe_audio(recovered, self.output, MODEL, call=respond, operation_id=operation, report_incidents=True)
        self.assertEqual(submissions, [submissions[0]] * 2)
        self.assertNotIn('reportIncident', submissions[1]['requestedModel'])

    def test_v3_lost_submit_is_reconciled_after_switching_to_v4(self):
        from identity.transcribe import V3_MODEL
        source = self.make_audio('migration.wav', 1)
        operation = '8' * 64
        submissions = []

        def respond(method, params, **kwargs):
            if method == 'files.publish':
                return {'artifactId': AID, 'mimeType': 'audio/wav'}
            if params['name'] == 'transcription_request_submit':
                submissions.append(params['args'])
                if len(submissions) == 1:
                    raise ConnectionError()
                value = submitted(params['args'])
                value['request']['actualModel'] = V3_MODEL
                return value
            result = recognized('готово')
            result['result']['actualModel'] = V3_MODEL
            return result

        with patch.dict(os.environ, HERMES_HOME=str(self.home)):
            with self.assertRaises(ConnectionError):
                transcribe_audio(source, self.output, V3_MODEL, call=respond, operation_id=operation)
            checkpoint, = (self.home / 'workspace' / '.stt-progress').glob('*.sqlite3')
            with sqlite3.connect(checkpoint) as db:
                db.execute('UPDATE job SET model=NULL')
                db.execute('ALTER TABLE parts DROP COLUMN route')
                db.execute('ALTER TABLE parts DROP COLUMN selector')
            submissions[0]['requestedModel']['route'] = 'local'
            transcribe_audio(source, self.output, {**MODEL, 'modelId':'gigaam-v4-ctc'},
                             call=respond, operation_id=operation, report_incidents=True)
            self.assertEqual(self.output.read_text(), 'готово')
            self.assertEqual(submissions, [submissions[0]] * 2)

    def test_resumed_telegram_receipt_keeps_its_original_deadline(self):
        source = self.make_audio('old.wav', 1)
        operation = 'b' * 64
        def interrupted(method, params, **kwargs):
            if method == 'files.publish':
                return {'artifactId': AID, 'mimeType': 'audio/wav'}
            if params['name'] == 'transcription_request_submit':
                return submitted(params['args'], state='running')
            raise ConnectionError('interrupted poll')

        with patch.dict(os.environ, {'HERMES_HOME': str(self.home)}), patch('identity.transcribe.time.sleep'):
            with self.assertRaises(ConnectionError):
                transcribe_audio(source, self.output, MODEL, call=interrupted, operation_id=operation)
            checkpoint, = (self.home / 'workspace' / '.stt-progress').glob('*.sqlite3')
            for seconds in (90, -1):
                deadline = datetime.now(timezone.utc) + timedelta(seconds=seconds)
                with sqlite3.connect(checkpoint) as db:
                    db.execute('UPDATE parts SET deadline=?', (deadline.isoformat(),))
                reads = []
                def running(method, params, **kwargs):
                    self.assertEqual(params, {'name': 'transcription_request_get', 'args': {'requestId': RID}})
                    self.assertFalse(reads, 'polling continued past the saved deadline')
                    reads.append(kwargs)
                    if seconds > 0:
                        self.assertLessEqual(kwargs['timeout'], seconds)
                        raise TimeoutError()
                    return submitted(params['args'], state='running')
                with self.assertRaises(TimeoutError):
                    transcribe_audio(source, self.output, MODEL, call=running, operation_id=operation)
                self.assertEqual(len(reads), 1)
                self.assertFalse(self.output.exists())
            def completed(method, params, **kwargs):
                self.assertEqual(params['args'], {'requestId': RID})
                if params['name'] == 'transcription_request_get':
                    return submitted(params['args'])
                self.assertEqual(params['name'], 'transcription_result_get')
                return recognized('Готово')
            transcribe_audio(source, self.output, MODEL, call=completed, operation_id=operation)
            self.assertEqual(self.output.read_text(), 'Готово')

    def test_long_audio_combines_results_and_stops_on_failed_part(self):
        source = self.make_audio('long.ogg', 181)
        for failed in (False, True):
            attempts = []
            paths = []
            def call(method, params, **kwargs):
                if method == 'files.publish':
                    path = Path(params['path'])
                    paths.append(path)
                    self.assertTrue(path.is_file())
                    self.assertTrue(path.is_relative_to(self.home / 'workspace'))
                    aid = '11111111-1111-4111-8111-' + f'{len(paths):012d}'
                    return {'artifactId': aid, 'mimeType': 'audio/wav'}
                self.assertGreater(kwargs['timeout'], PART_TIMEOUT - 10)
                if params['name'] == 'transcription_request_submit':
                    args = params['args']
                    attempts.append(args['clientIdempotencyKey'])
                    if failed and len(attempts) == 2:
                        raise TimeoutError('unknown')
                    return submitted(args)
                self.assertEqual(params, {'name': 'transcription_result_get', 'args': {'requestId': RID}})
                return recognized(f'Часть {len(attempts)}')
            with patch.dict(os.environ, {'HERMES_HOME': str(self.home)}):
                if failed:
                    with self.assertRaises(TimeoutError):
                        transcribe_audio(source, self.output, MODEL, call=call)
                    self.assertFalse(self.output.exists())
                else:
                    transcribe_audio(source, self.output, MODEL, call=call)
                    self.assertEqual(self.output.read_text(), 'Часть 1\nЧасть 2')
                    self.output.unlink()
            self.assertEqual(len(set(attempts)), 2)
            self.assertEqual(len(paths), 2)
            workspace = self.home / 'workspace'
            self.assertEqual(list(workspace.glob('.stt-*')), [workspace / '.stt-progress'])
            self.assertEqual(len(list((workspace / '.stt-progress').glob('*.sqlite3'))), int(failed))

    def test_manual_default_pins_the_selector_and_resumes_a_short_file(self):
        source = self.make_audio('short-manual.ogg', 1)
        events = []
        current_model = MODEL
        submissions = []

        def call(method, params, **kwargs):
            if method == 'files.publish':
                events.append(method)
                return {'artifactId': AID, 'mimeType': 'audio/ogg'}
            action, args = params['name'], params['args']
            events.append(action)
            if action == 'transcription_settings_get':
                self.assertEqual(args, {})
                return {'settings': {'defaultLocalModel': current_model}}
            if action == 'transcription_request_submit':
                submissions.append(args)
                if len(submissions) == 1:
                    raise ConnectionError('Lost acceptance receipt')
                return submitted(args)
            self.assertEqual(action, 'transcription_result_get')
            return recognized('Сохранённый текст')

        with patch.dict(os.environ, {'HERMES_HOME': str(self.home)}):
            with self.assertRaisesRegex(ConnectionError, 'Lost acceptance receipt'):
                transcribe_audio(source, self.output, None, call=call)
            current_model = None
            self.assertFalse(self.output.exists())
            transcribe_audio(source, self.output, None, call=call)
        self.assertEqual(self.output.read_text(), 'Сохранённый текст')
        self.assertEqual(submissions[0], submissions[1])
        self.assertEqual(events.count('files.publish'), 1)
        self.assertEqual(events.count('transcription_settings_get'), 1)

    def test_manual_command_stops_when_transcription_has_no_default(self):
        source = self.make_audio('no-default.ogg', 1)
        with patch.dict(os.environ, {'HERMES_HOME': str(self.home)}), \
                patch('identity.transcribe.broker_call', return_value={'settings': {'defaultLocalModel': None}}) as call:
            with self.assertRaisesRegex(ValueError, 'MODEL_UNAVAILABLE'):
                transcribe_audio(source, self.output, None, call=call)
        call.assert_called_once_with('tools.call', {'name': 'transcription_settings_get', 'args': {}})
        self.assertFalse(self.output.exists())

    def test_long_audio_resumes_confirmed_parts_and_reconciles_the_same_request(self):
        source = self.make_audio('resume.ogg', 181)
        ids = ['22222222-2222-4222-8222-000000000001', '22222222-2222-4222-8222-000000000002']
        for lost_submit in (False, True):
            requests = {}
            artifact_ids = []
            submitted_count = []
            fetched = []
            failed = False

            def call(method, params, **kwargs):
                nonlocal failed
                if method == 'files.publish':
                    artifact = '11111111-1111-4111-8111-' + f'{len(artifact_ids) + 1:012d}'
                    artifact_ids.append(artifact)
                    return {'artifactId': artifact, 'mimeType': 'audio/wav'}
                action, args = params['name'], params['args']
                if action == 'transcription_request_submit':
                    key = args['clientIdempotencyKey']
                    if key in requests:
                        record, original = requests[key]
                        self.assertEqual(args, original)
                    else:
                        record = submitted(args)
                        record['request']['requestId'] = ids[len(requests)]
                        requests[key] = record, args
                    submitted_count.append(record['request']['requestId'])
                    if lost_submit and record['request']['requestId'] == ids[1] and not failed:
                        failed = True
                        raise ConnectionError('Lost acceptance receipt')
                    return record
                if action == 'transcription_request_get':
                    return next(record for record, _ in requests.values()
                                if record['request']['requestId'] == args['requestId'])
                self.assertEqual(action, 'transcription_result_get')
                ident = args['requestId']
                fetched.append(ident)
                if not lost_submit and ident == ids[1] and not failed:
                    failed = True
                    raise ConnectionError('Lost result receipt')
                result = recognized('Часть ' + str(ids.index(ident) + 1))
                result['result']['requestId'] = ident
                return result

            with self.subTest(lost_submit=lost_submit), patch.dict(os.environ, {'HERMES_HOME': str(self.home)}):
                with self.assertRaises(ConnectionError):
                    transcribe_audio(source, self.output, MODEL, call=call)
                self.assertFalse(self.output.exists())
                transcribe_audio(source, self.output, MODEL, call=call)
                self.assertEqual(self.output.read_text(), 'Часть 1\nЧасть 2')
                self.output.unlink()
                self.assertEqual(len(artifact_ids), 2)
                self.assertEqual(fetched.count(ids[0]), 1)
                self.assertEqual(submitted_count, ids + ([ids[1]] if lost_submit else []))

    def test_aac_document_uses_normalized_wav_and_short_ogg_reuses_original(self):
        for name in ('voice.ogg', 'document.aac', 'album.m4a', 'recording.webm'):
            source = self.make_audio(name, 2)
            paths = []
            def call(method, params, **kwargs):
                if method == 'files.publish':
                    path = Path(params['path'])
                    paths.append(path)
                    return {'artifactId': AID, 'mimeType': 'audio/ogg' if path == source else 'audio/wav'}
                if params['name'] == 'transcription_request_submit':
                    return submitted(params['args'])
                return recognized('Готово')
            with self.subTest(name=name), patch.dict(os.environ, {'HERMES_HOME': str(self.home)}):
                transcribe_audio(source, self.output, MODEL, call=call)
                self.assertEqual(self.output.read_text(), 'Готово')
                self.assertEqual(paths[0] == source, name == 'voice.ogg')
                self.output.unlink()


class ManagedVoiceSettingsTests(unittest.TestCase):
    def test_accepted_command_reports_managed_stt_and_overrides_tool_config(self):
        from pathlib import Path
        import sys
        from types import ModuleType
        from unittest.mock import patch
        from identity import native_policy

        speech = ModuleType('speech.transcription')
        speech.transcriber = ModuleType('speech.transcription.transcriber')
        speech.transcriber._load_stt_config = lambda: {'enabled': False}
        expected = {'enabled': True, 'provider': 'brai_local_ai',
                    'providers': {'brai_local_ai': {'type': 'command'}}}
        with patch.object(Path, 'is_file', return_value=True), patch.object(
                native_policy, 'protected_config', return_value={'stt': expected}), patch.dict(
                sys.modules, {'speech.transcription': speech}):
            self.assertTrue(native_policy.install_managed_stt(Path('/operator/profile-config.json')))
            loaded = speech.transcriber._load_stt_config()
            self.assertGreater(loaded['providers']['brai_local_ai'].pop('timeout'), PREPARE_TIMEOUT)
            self.assertEqual(loaded, expected)
            self.assertEqual(speech.transcriber.transcribe_audio_local_fallback('voice.ogg'),
                             {'success': False, 'error': 'TRANSCRIPTION_UNAVAILABLE'})
            loaded['enabled'] = False
            self.assertTrue(speech.transcriber._load_stt_config()['enabled'])

    def test_native_foreground_and_pending_paths_accept_audio_documents(self):
        from types import SimpleNamespace
        from identity.native_policy import install_telegram_audio_input

        def classify(event, prepared):
            return ['photo'], [], ['track'], ['webm', 'video']

        runner = SimpleNamespace(_classify_inbound_media=classify, _pending_event_audio_paths=lambda event: [])
        install_telegram_audio_input(runner, 'telegram')
        telegram = SimpleNamespace(source=SimpleNamespace(platform='telegram'),
                                   media_urls=['track', 'webm', 'video'],
                                   _brai_audio_paths={'webm'})
        other = SimpleNamespace(source=SimpleNamespace(platform='other'))
        self.assertEqual(runner._classify_inbound_media(telegram, False), (['photo'], ['track', 'webm'], [], ['video']))
        self.assertEqual(runner._classify_inbound_media(telegram, True), (['photo'], [], [], ['video']))
        self.assertEqual(runner._pending_event_audio_paths(telegram), ['track', 'webm'])
        self.assertEqual(runner._classify_inbound_media(other, False), classify(other, False))
        self.assertEqual(runner._pending_event_audio_paths(other), [])

    def test_unconfigured_profile_does_not_enable_managed_stt(self):
        from unittest.mock import patch
        from identity import native_policy

        with patch.object(Path, 'is_file', return_value=True), patch.object(
                native_policy, 'protected_config', return_value={'stt': {'enabled': False}}):
            self.assertFalse(native_policy.install_managed_stt(Path('/operator/profile-config.json')))



if __name__ == '__main__':
    unittest.main()
