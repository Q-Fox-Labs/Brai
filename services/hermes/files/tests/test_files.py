# ABOUTME: Проверяет файловую границу Hermes с настоящими временными файлами и SQLite.
# ABOUTME: Моделирует Artifacts/Bot API без сети, включая перезапуск и неизвестный результат отправки.
import asyncio
import base64
from contextlib import contextmanager
from hashlib import sha256
import json
import mimetypes
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from types import SimpleNamespace, ModuleType
import unittest
from unittest.mock import AsyncMock, Mock, patch
import uuid
import wave

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from files.store import FileStore, FileError, deliver, delivery_plan
from files import native, install


class Backend:
    """Имитация owner-bound publisher с восстановлением байтов из удалённого хранилища."""
    def __init__(self, cache):
        self.cache, self.requests, self.remote, self.calls = cache, {}, {}, []
        self.fail_publish = False
        self.fail_fetch = set()
        self.corrupt = False

    def call(self, method, args, **kwargs):
        self.calls.append((method, dict(args)))
        if method == 'files.publish':
            if self.fail_publish:
                raise RuntimeError('unavailable')
            data, name = Path(args['path']).read_bytes(), Path(args['path']).name
            aid = self.requests.setdefault(args['requestId'], str(uuid.uuid4()))
            if aid in self.remote and self.remote[aid][0] != data:
                raise RuntimeError('request conflict')
            self.remote[aid] = (data, name)
        elif method == 'files.fetch':
            aid = args['artifactId']
            if aid in self.fail_fetch or aid not in self.remote:
                raise RuntimeError('owner/not-ready/unavailable')
            data, name = self.remote[aid]
        else:
            raise AssertionError(method)
        path = self.cache / aid / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data + (b'corrupt' if self.corrupt else b''))
        return {'artifactId': aid, 'filename': name, 'localPath': str(path),
                'mimeType': mimetypes.guess_type(name)[0] or 'application/octet-stream',
                'sizeBytes': len(data), 'sha256': sha256(data).hexdigest()}


class FilesTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp_root = Path(__file__).resolve().parents[4] / 'tmp'
        temp_root.mkdir(exist_ok=True)
        self.temp = tempfile.TemporaryDirectory(dir=temp_root)
        self.root = Path(self.temp.name)
        self._asyncioTestLoop = None
        self.cache = self.root / 'cache'
        self.input = self.root / 'input'
        self.input.mkdir()
        self.backend = Backend(self.cache)
        self.config = {'ownerId': 'owner', 'stateRoot': str(self.root / 'state'),
                       'resultRoot': str(self.cache), 'readRoots': [str(self.input)], 'account': 'instance-1'}
        self.store = native.configure(self.config, self.backend)
        self.source = {'platform': 'telegram', 'account': 'instance-1', 'chat': '1', 'thread': '', 'sender': '2'}

    async def test_quota_refusal_is_terminal_across_restart_and_preserves_user_file(self):
        path = self.input / 'report.txt'
        path.write_bytes(b'report')
        event = self.event('55')
        event.media_urls = [str(path)]
        denied = ConnectionError('quota')
        denied.diagnostic = {'stage': 'control', 'reason': 'OWNER_QUOTA_EXCEEDED'}
        with patch.object(self.backend, 'call', side_effect=denied):
            with self.assertRaisesRegex(FileError, '^OWNER_QUOTA_EXCEEDED$'):
                await native.accept_event(event)
        self.assertEqual(event.metadata['fileSetStatus'], 'incomplete')
        self.assertEqual(path.read_bytes(), b'report')
        native.configure(self.config, self.backend)
        with patch.object(self.backend, 'call', side_effect=AssertionError('unexpected upload')):
            native.store().resume_publications()

    def test_publication_preserves_only_the_confirmed_quota_diagnostic(self):
        unavailable = ConnectionError('Broker rejected request')
        unavailable.diagnostic = {'stage': 'control', 'reason': 'OWNER_QUOTA_EXCEEDED'}
        with patch.object(self.backend, 'call', side_effect=unavailable):
            with self.assertRaisesRegex(FileError, '^OWNER_QUOTA_EXCEEDED$'):
                self.store.call('files.publish', {})
            with self.assertRaisesRegex(FileError, '^ARTIFACTS_UNAVAILABLE$'):
                self.store.call('files.fetch', {})

    def tearDown(self):
        self.temp.cleanup()

    def test_ingress_replay_reuses_finished_publication_after_name_changes(self):
        old = Path(self.file('old'))
        saved = self.store.ingest(self.source, 'replay:0', str(old))
        with self.store.db() as db:
            db.execute('UPDATE items SET artifact=NULL WHERE identity=?', (saved['itemId'],))
        new = self.input / 'Исходное имя.txt'
        new.write_bytes(old.read_bytes())
        old.unlink()

        result = self.store.ingest(self.source, 'replay:0', str(new))

        self.assertEqual(result['file'], saved['file'])
        self.assertEqual(sum(method == 'files.publish' for method, _ in self.backend.calls), 1)

    def test_replied_artifacts_use_exact_source_without_fetching_bytes(self):
        path = self.input / 'photo.png'
        path.write_bytes(b'test image')
        source = {**self.source, 'account': 'instance-1:'}
        selected = self.store.ingest(source, '123:0', str(path), group_id='123')
        self.store.ingest(source, '1234:0', str(path), group_id='1234')
        self.store.ingest({**source, 'chat': '9'}, '123:0', str(path), group_id='123')
        event = SimpleNamespace(source=SimpleNamespace(platform='telegram', profile='',
                                chat_id='1', thread_id='', user_id='2'))
        before = len(self.backend.calls)
        self.assertEqual(native.replied_artifacts(event, '123'), [selected['file']['artifactId']])
        self.assertEqual(len(self.backend.calls), before)
        self.assertEqual(native.replied_artifacts(event, '12'), [])

    def test_schema_creation_rolls_back_on_error_without_weakening_durability(self):
        original = FileStore.db
        @contextmanager
        def failing_schema(store):
            with original(store) as db:
                self.assertEqual(db.execute('PRAGMA synchronous').fetchone()[0], 2)
                db.set_authorizer(lambda action, table, *args:
                    sqlite3.SQLITE_DENY if action == sqlite3.SQLITE_CREATE_TABLE and table == 'deliveries'
                    else sqlite3.SQLITE_OK)
                yield db
        root = self.root / 'failed-schema'
        with patch.object(FileStore, 'db', failing_schema), self.assertRaises(sqlite3.DatabaseError):
            FileStore(root, self.cache, 'owner', self.backend)
        with sqlite3.connect(root / 'files.sqlite') as db:
            tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        self.assertEqual(tables, {'legacy_recovery_review'})
        recovered = FileStore(root, self.cache, 'owner', self.backend)
        with recovered.db() as db:
            self.assertEqual(db.execute('SELECT owner FROM settings').fetchone()[0], 'owner')
            self.assertEqual(db.execute('PRAGMA synchronous').fetchone()[0], 2)

    def test_concurrent_schema_initialization_keeps_one_owner(self):
        from concurrent.futures import ThreadPoolExecutor
        root = self.root / 'concurrent-schema'
        def initialize(owner):
            try:
                FileStore(root, self.cache, owner, self.backend)
                return owner, None
            except FileError as error:
                return owner, str(error)
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(initialize, ['first-owner', 'second-owner']))
        winners = [owner for owner, error in results if error is None]
        self.assertEqual(len(winners), 1)
        self.assertEqual([error for _, error in results if error], ['OWNER_MISMATCH'])
        with sqlite3.connect(root / 'files.sqlite') as db:
            self.assertEqual([row[0] for row in db.execute('SELECT owner FROM settings')], winners)
            self.assertEqual(db.execute('PRAGMA synchronous').fetchone()[0], 2)

    def test_children_do_not_repeat_parent_admission(self):
        from concurrent.futures import ThreadPoolExecutor
        from contextvars import copy_context
        source = SimpleNamespace(platform='telegram', chat_id='chat', thread_id='topic', user_id='alice', profile='dev')
        def child(index):
            agent = SimpleNamespace(session_id=f'child-{index}', ephemeral_system_prompt='owner policy')
            with native.conversation(agent, 'extract'):
                self.assertIsNone(native._inbound.get())
                self.assertIs(native._conversation_source.get(), source)
                self.assertIn(agent._brai_workspace, agent.ephemeral_system_prompt)
                self.assertIn('owner policy', agent.ephemeral_system_prompt)
                workspace = agent._brai_workspace
            self.assertEqual(agent.ephemeral_system_prompt, 'owner policy')
            return workspace
        with patch.object(native, 'commit_inbound') as commit:
            with native.inbound_handoff(source, 'voice'):
                with native.conversation(SimpleNamespace(session_id='parent'), 'assemble'):
                    with ThreadPoolExecutor(max_workers=3) as pool:
                        futures = [pool.submit(copy_context().run, child, i) for i in range(3)]
                        paths = [future.result() for future in futures]
                self.assertIsNotNone(native._inbound.get())
            commit.assert_called_once()
        self.assertEqual(len(set(paths)), 3)
        self.assertIsNone(native._inbound.get())
        self.assertIsNone(native._conversation_source.get())

    def test_runtime_workspace_prompt_restores_after_failure(self):
        agent = SimpleNamespace(session_id='prompt-failure', ephemeral_system_prompt='owner policy')
        with self.assertRaisesRegex(RuntimeError, 'fixture failure'):
            with native.conversation(agent, 'unchanged user text') as message:
                self.assertEqual(message, 'unchanged user text')
                self.assertIn(agent._brai_workspace, agent.ephemeral_system_prompt)
                raise RuntimeError('fixture failure')
        self.assertEqual(agent.ephemeral_system_prompt, 'owner policy')

    def test_reply_mode_survives_restart_and_is_scoped_to_the_conversation(self):
        source = SimpleNamespace(platform='telegram', profile='dev', chat_id='42', thread_id='7', user_id='11')
        agent = SimpleNamespace(session_id='first-session', ephemeral_system_prompt='')
        with patch.object(native, 'commit_inbound'), native.inbound_handoff(source, '1'):
            with native.conversation(agent, 'Включи кружочки'):
                output = native.final_text('[[brai_reply_mode:video_note]]\nГотово', 'turn-1')
            native.result_envelope({'final_response': output}, agent)
        self.assertEqual(output.strip(), 'Готово')
        restarted = FileStore(self.root / 'state', self.cache, 'owner', self.backend, [self.input])
        route = native.source_of(SimpleNamespace(source=source))
        self.assertEqual(restarted.reply_mode(route), 'video_note')
        for changed in ({'thread': '8'}, {'sender': '12'}, {'chat': '43'}, {'account': 'instance-1:other'}):
            self.assertIsNone(restarted.reply_mode({**route, **changed}))
        second = SimpleNamespace(session_id='new-session', ephemeral_system_prompt='')
        with patch.object(native, 'commit_inbound'), native.inbound_handoff(source, '2'):
            with native.conversation(second, 'Следующий вопрос'):
                self.assertIn('Сейчас: кружочек', second.ephemeral_system_prompt)
                output = native.final_text('[[brai_reply_mode:voice]]\nГотово', 'turn-2')
            native.result_envelope({'final_response': output}, second)
        self.assertEqual(restarted.reply_mode(route), 'voice')

    def test_linked_accounts_in_one_group_keep_distinct_reply_modes(self):
        first = SimpleNamespace(platform='telegram', profile='dev', chat_id='-42', thread_id='7',
                                user_id='123', _brai_actor_id='123')
        second = SimpleNamespace(platform='telegram', profile='dev', chat_id='-42', thread_id='7',
                                 user_id='123', _brai_actor_id='456')
        agent = SimpleNamespace(session_id='session', ephemeral_system_prompt='')
        with patch.object(native, 'commit_inbound'), native.inbound_handoff(first, '1'):
            with native.conversation(agent, 'Кружочки'):
                output = native.final_text('[[brai_reply_mode:video_note]]\nГотово', 'turn')
            native.result_envelope({'final_response': output}, agent)
        with patch.object(native, 'commit_inbound'), native.inbound_handoff(second, '2'):
            with native.conversation(agent, 'Вопрос'):
                self.assertIn('Сейчас: определяется историей беседы', agent.ephemeral_system_prompt)
                self.assertNotIn('Сейчас: кружочек', agent.ephemeral_system_prompt)
            native.result_envelope({'final_response': 'Ответ'}, agent)
        with patch.object(native, 'commit_inbound'), native.inbound_handoff(first, '3'):
            with native.conversation(agent, 'Вопрос'):
                self.assertIn('Сейчас: кружочек', agent.ephemeral_system_prompt)
            native.result_envelope({'final_response': 'Ответ'}, agent)

    def test_failed_or_cancelled_turn_does_not_change_reply_mode(self):
        source = SimpleNamespace(platform='telegram', profile='dev', chat_id='42', thread_id='7', user_id='11')
        route = native.source_of(SimpleNamespace(source=source))
        self.store.set_reply_mode(route, 'voice')
        agent = SimpleNamespace(session_id='session', ephemeral_system_prompt='')
        with patch.object(native, 'commit_inbound'), native.inbound_handoff(source, '1'):
            with native.conversation(agent, 'Включи кружочки'):
                output = native.final_text('[[brai_reply_mode:video_note]]\nОтвет', 'turn')
            native.result_envelope({'final_response': output, 'interrupted': True}, agent)
        self.assertEqual(self.store.reply_mode(route), 'voice')
        with patch.object(native, 'commit_inbound'), native.inbound_handoff(source, '2'):
            with self.assertRaises(RuntimeError):
                with native.conversation(agent, 'Включи кружочки'):
                    native.final_text('[[brai_reply_mode:video_note]]\nОтвет', 'turn-2')
                    raise RuntimeError('cancelled')
        self.assertEqual(self.store.reply_mode(route), 'voice')

    def test_one_voice_sample_does_not_change_or_use_persistent_video_mode(self):
        source = SimpleNamespace(platform='telegram', chat_id='42', thread_id='7', user_id='11')
        route = native.source_of(SimpleNamespace(source=source))
        self.store.set_reply_mode(route, 'video_note')
        audio = self.input / 'sample.ogg'
        audio.write_bytes(b'OggS sample')
        agent = SimpleNamespace(session_id='session', ephemeral_system_prompt='')
        with patch.object(native, 'commit_inbound'), native.inbound_handoff(source, '1'):
            with native.conversation(agent, 'Один раз голосом'):
                with patch('files.video_note.render_video_notes') as render:
                    output = native.final_text(f'[[brai_reply_once:voice]]\n[[audio_as_voice]]\nMEDIA:{audio}', 'turn')
                render.assert_not_called()
            native.result_envelope({'final_response': output}, agent)
        self.assertNotIn('brai_reply_once', output)
        self.assertIn('[[audio_as_voice]]', output)
        self.assertEqual(self.store.reply_mode(route), 'video_note')

    def test_failed_video_render_does_not_commit_a_mode_switch(self):
        source = SimpleNamespace(platform='telegram', chat_id='42', thread_id='7', user_id='11')
        route = native.source_of(SimpleNamespace(source=source))
        self.store.set_reply_mode(route, 'voice')
        audio = self.input / 'sample.ogg'
        audio.write_bytes(b'OggS sample')
        agent = SimpleNamespace(session_id='session', ephemeral_system_prompt='')
        with patch.object(native, 'commit_inbound'), native.inbound_handoff(source, '1'):
            with native.conversation(agent, 'Кружочками'):
                with patch('files.video_note.render_video_notes', side_effect=FileError('failed')):
                    output = native.final_text(f'[[brai_reply_mode:video_note]]\n[[audio_as_video_note]]\nMEDIA:{audio}', 'turn', final_output=True)
            result = native.result_envelope({'final_response': str(output) + '\n\nОтвет прервался.'}, agent)
        self.assertTrue(result['brai_attachment_preparation_failed'])
        self.assertEqual(self.store.reply_mode(route), 'voice')

    def test_plain_failure_words_do_not_hide_a_valid_attachment(self):
        path = self.input / 'answer.txt'
        path.write_text('готово')
        answer = native.final_text(f'Не удалось приложить файлы.\nMEDIA:{path}', 'turn')
        result = native.result_envelope({'final_response': answer}, SimpleNamespace(platform='telegram'))
        self.assertNotIn('brai_attachment_preparation_failed', result)
        self.assertEqual(len(result['fileSets'][0]['items']), 1)

    def test_partial_answer_removes_file_controls_and_internal_paths(self):
        partial = 'Часть ответа\n[[brai_reply_mode:voice]]\n[[audio_as_voice]]\nMEDIA:/tmp/private.ogg\nФайл: /srv/private/result.txt'
        result = native.result_envelope({'final_response': 'Ответ прервался.', 'brai_delivered_partial': partial})
        self.assertIn('Часть ответа', result['brai_delivered_partial'])
        for detail in ('[[brai_', '[[audio_', 'MEDIA:', '/tmp/', '/srv/'):
            self.assertNotIn(detail, result['brai_delivered_partial'])
        result = native.result_envelope({'final_response': partial + '\n\n⚠️ Не удалось завершить запрос.',
                                         'brai_delivered_partial': partial, 'brai_partial_in_final': True})
        self.assertIn('Часть ответа', result['final_response'])
        self.assertIn('Не удалось завершить запрос', result['final_response'])
        self.assertNotIn('/srv/', result['final_response'])
        self.assertNotIn('MEDIA:', result['final_response'])
        for fragment in (f'{native._VOICE_ONLY_OPEN}Полный текст{native._VOICE_ONLY_CLOSE}',
                         f'{native._VOICE_ONLY_OPEN}Полный текст[[/brai_voice_only_',
                         'Полный текст[[brai_voice_only_',
                         'Полный текст [[brai_voice_only_\n\nПродолжение'):
            result = native.result_envelope({'final_response': 'Ответ прервался.', 'brai_delivered_partial': fragment})
            self.assertIn('Полный текст', result['brai_delivered_partial'])
            self.assertNotIn('[[', result['brai_delivered_partial'])
        for marker in (native._VOICE_ONLY_OPEN, native._VOICE_ONLY_CLOSE):
            for length in range(2, len(marker)):
                fragment = f'До {marker[:length]}\n\nПосле'
                result = native.result_envelope({'final_response': 'Ответ прервался.', 'brai_delivered_partial': fragment})
                self.assertEqual(result['brai_delivered_partial'], 'До \n\nПосле')

    def test_saved_video_mode_converts_native_voice_tags_and_switches_back(self):
        source = SimpleNamespace(platform='telegram', profile='dev', chat_id='42', thread_id='7', user_id='11')
        route = native.source_of(SimpleNamespace(source=source))
        self.store.set_reply_mode(route, 'video_note')
        audio_a, audio_b, video = (self.input / name for name in ('a.ogg', 'b.ogg', 'note.mp4'))
        audio_a.write_bytes(b'OggS a')
        audio_b.write_bytes(b'OggS b')
        video.write_bytes(b'video')
        artifact = self.store.resolve(str(video), ['test', 'note'])
        agent = SimpleNamespace(session_id='session', ephemeral_system_prompt='')
        with patch.object(native, 'commit_inbound'), native.inbound_handoff(source, '1'):
            with native.conversation(agent, 'Вопрос'):
                with patch('files.video_note.render_video_notes', return_value=[artifact]) as render:
                    output = native.final_text(f'[[audio_as_voice]]\nMEDIA:{audio_a}\nMEDIA:{audio_b}', 'turn')
                self.assertEqual(render.call_count, 2)
            native.result_envelope({'final_response': output}, agent)
        paths = [json.loads(line.removeprefix('MEDIA:')) for line in output.splitlines() if line.startswith('MEDIA:')]
        items, _ = native.output_items(paths)
        self.assertEqual([item['presentation'] for item in items], ['video_note', 'video_note'])
        with patch.object(native, 'commit_inbound'), native.inbound_handoff(source, '2'):
            with native.conversation(agent, 'Теперь голосом'):
                with patch('files.video_note.render_video_notes') as render:
                    output = native.final_text(f'[[brai_reply_mode:voice]]\n[[audio_as_voice]]\nMEDIA:{audio_a}', 'turn-2')
                render.assert_not_called()
            native.result_envelope({'final_response': output}, agent)
        self.assertEqual(self.store.reply_mode(route), 'voice')

    def test_reply_mode_is_preserved_by_profile_backup_and_restore(self):
        source = {'platform': 'telegram', 'account': 'instance-1:dev', 'chat': '42', 'thread': '7', 'sender': '11'}
        self.store.set_reply_mode(source, 'video_note')
        restored_root = self.root / 'restored'
        restored_root.mkdir()
        with sqlite3.connect(self.root / 'state' / 'files.sqlite') as source_db:
            with sqlite3.connect(restored_root / 'files.sqlite') as backup_db:
                source_db.backup(backup_db)
        for path in (self.root / 'state').glob('reply-mode-*.json'):
            shutil.copy2(path, restored_root / path.name)
        restored = FileStore(restored_root, self.root / 'restored-cache', 'owner', self.backend, [self.input])
        self.assertEqual(restored.reply_mode(source), 'video_note')

    def test_worker_commits_mode_only_at_delivery_for_matching_authenticated_actor(self):
        source = SimpleNamespace(platform='telegram', chat_id='1', thread_id='', user_id='2',
                                 _brai_actor_id='3')
        event = SimpleNamespace(source=source)
        route = {**native.source_of(event), 'sender': '3'}
        agent = SimpleNamespace(session_id='s', ephemeral_system_prompt='')
        with patch.dict('os.environ', {'BRAI_IDENTITY_MODE': 'worker'}), \
             patch('identity.instructions.system_context', return_value=''), \
             patch('identity.instructions.without_legacy_dialogues', side_effect=lambda value: value), \
             patch.object(native, 'commit_inbound'), native.inbound_handoff(source, '1'):
            with native.conversation(agent, 'Кружочки'):
                output = native.final_text('[[brai_reply_mode:video_note]]\nГотово', 'turn')
            result = native.result_envelope({'final_response': output, 'completed': True}, agent)
        self.assertIsNone(self.store.reply_mode(route))
        wrong = SimpleNamespace(source=SimpleNamespace(platform='telegram', chat_id='1',
                                                        thread_id='', user_id='2', _brai_actor_id='4'))
        native.commit_reply_mode(dict(result), wrong)
        self.assertIsNone(self.store.reply_mode(route))
        native.commit_reply_mode(result, event)
        self.assertEqual(self.store.reply_mode(route), 'video_note')
        self.assertNotIn('_brai_reply_mode', result)

    def test_text_request_applies_before_speech_and_only_commits_on_success(self):
        source = SimpleNamespace(platform='telegram', chat_id='123', thread_id='17', user_id='123',
                                 _brai_actor_id='123')
        event = SimpleNamespace(source=source)
        route = native.source_of(event)
        agent = SimpleNamespace(session_id='s', ephemeral_system_prompt='')
        def reply(ident, response, completed=True):
            with native.inbound_handoff(source, ident), native.conversation(agent, 'Текст с контекстом'):
                output = native.final_text(response, 'turn', final_output=True)
            return native.result_envelope({'final_response': output, 'completed': completed}, agent)
        with patch.dict(os.environ, {'BRAI_IDENTITY_MODE': 'worker', 'BRAI_VOICE_REPLY_EXPERIMENT': '1'}), \
             patch('identity.instructions.system_context', return_value=''), \
             patch('identity.instructions.without_legacy_dialogues', side_effect=lambda value: value), \
             patch.object(native, 'commit_inbound'):
            source._brai_reply_choice = ('19', 'off_once')
            once = reply('19', 'Ответ\n[[brai_reply_mode:off]]\n[[brai_reply_once:video_note]]')
            self.assertNotIn('_brai_reply_mode', once)
            self.assertNotIn('_brai_speech', once)
            self.assertEqual(reply('20', 'Следующий ответ')['_brai_speech']['mode'], 'video_note')
            source._brai_reply_choice = ('21', 'off')
            self.assertNotIn('_brai_reply_mode', reply('21', 'Не завершено', False))
            empty = reply('21', '[[audio_as_video_note]]\nMEDIA:/missing.ogg')
            self.assertEqual(empty['final_response'], 'Оставляю только текст.')
            self.assertEqual(empty['_brai_reply_mode']['mode'], 'off')
            for suffix in ('', '\n[[brai_reply_once:voice]]', '\n[[brai_reply_mode:video_note]]',
                           '\n[[audio_as_video_note]]\nMEDIA:/missing.ogg'):
                result = reply('21', 'Только текст' + suffix)
                self.assertNotIn('_brai_speech', result)
                self.assertEqual(result['final_response'].strip(), 'Только текст')
                self.assertEqual(result['_brai_reply_mode']['mode'], 'off')
            self.assertEqual(native.reply_mode_for_event(event), 'video_note')
            native.commit_reply_mode(result, event)
            self.assertEqual(self.store.reply_mode(route, experiment=True), 'off')
            self.assertNotIn('_brai_speech', reply('22', 'Следующий ответ'))
            for marker in ('audio_as_voice', 'audio_as_video_note'):
                saved = reply('22', f'Ответ\n[[{marker}]]\nMEDIA:/missing.ogg')
                self.assertEqual(saved['final_response'].strip(), 'Ответ')
                self.assertNotIn('_brai_speech', saved)
            for marker in ('voice', 'video_note'):
                extra = reply('22', f'Текст [[brai_reply_once:{marker}]]\n[[audio_as_video_note]]\nMEDIA:/missing.ogg')
                self.assertNotIn('_brai_speech', extra)
                self.assertEqual(extra['final_response'].strip(), 'Текст')
            source._brai_reply_choice = ('22', 'voice_once')
            sample = reply('22', 'Проба [[brai_reply_once:voice]]')
            self.assertEqual(sample['_brai_speech']['mode'], 'voice')
            self.assertNotIn('_brai_reply_mode', sample)
            source._brai_reply_choice = None
            self.assertEqual(native.reply_mode_for_event(event), 'off')
            source.thread_id = '18'
            self.assertEqual(native.reply_mode_for_event(event), 'video_note')
            source.thread_id = '17'
            unwanted = reply('22', '[[brai_reply_mode:video_note]]\nОтвет')
            self.assertNotIn('_brai_reply_mode', unwanted)
            self.assertNotIn('_brai_speech', unwanted)
            source._brai_reply_choice = ('23', 'video_note')
            enabled = reply('23', 'Включено')
            native.commit_reply_mode(enabled, event)
            self.assertEqual(native.reply_mode_for_event(event), 'video_note')

    def test_old_file_database_remains_unchanged_when_setting_reply_mode(self):
        source = {'platform': 'telegram', 'account': 'instance:dev', 'chat': '42', 'thread': '7', 'sender': '11'}
        with self.store.db() as db:
            db.execute('INSERT INTO tasks VALUES (?,?)', ('existing-task', 'existing-operation'))
            before = db.execute("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name").fetchall()
        upgraded = FileStore(self.root / 'state', self.cache, 'owner', self.backend, [self.input])
        self.assertIsNone(upgraded.reply_mode(source))
        upgraded.set_reply_mode(source, 'voice')
        with upgraded.db() as db:
            self.assertEqual(db.execute('SELECT operation FROM tasks WHERE identity=?', ('existing-task',)).fetchone()[0],
                             'existing-operation')
            self.assertEqual([tuple(row) for row in db.execute("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name")],
                             [tuple(row) for row in before])
        self.assertEqual(upgraded.reply_mode(source), 'voice')

    def test_reply_mode_rejects_a_symlink_and_concurrent_updates_remain_valid(self):
        from concurrent.futures import ThreadPoolExecutor
        from files.store import key
        source = {'platform': 'telegram', 'chat': '42', 'thread': '7', 'sender': '11'}
        target = self.root / 'state' / ('reply-mode-' + key(source) + '.json')
        outside = self.root / 'outside.json'
        outside.write_text('untouched')
        target.symlink_to(outside)
        with self.assertRaises(FileError):
            self.store.reply_mode(source)
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(lambda mode: self.store.set_reply_mode(source, mode),
                          ['voice', 'video_note'] * 6))
        self.assertIn(self.store.reply_mode(source), ('voice', 'video_note'))
        self.assertEqual(outside.read_text(), 'untouched')

    def test_reply_mode_rejects_fifo_and_replaced_profile_root(self):
        from files.store import key
        source = {'platform': 'telegram', 'chat': '42', 'sender': '11'}
        root = self.root / 'state'
        target = root / ('reply-mode-' + key(source) + '.json')
        os.mkfifo(target)
        with self.assertRaises(FileError):
            self.store.reply_mode(source)
        target.unlink()
        self.store.set_reply_mode(source, 'voice')
        root.rename(self.root / 'original-state')
        root.mkdir()
        with self.assertRaises(FileError):
            self.store.reply_mode(source)
        with self.assertRaises(FileError):
            self.store.set_reply_mode(source, 'video_note')
        self.assertEqual(list(root.iterdir()), [])

    def test_reply_mode_lock_symlink_and_write_failures_are_not_silent(self):
        import stat
        from files.store import key
        source = {'platform': 'telegram', 'chat': '42', 'sender': '11'}
        identity = key(source)
        lock = self.root / 'state' / ('lock-' + key(['reply-mode', identity]))
        outside = self.root / 'outside-lock'
        outside.write_text('untouched')
        lock.symlink_to(outside)
        with self.assertRaisesRegex(FileError, 'REPLY_MODE_LOCK_INVALID'):
            self.store.set_reply_mode(source, 'voice')
        self.assertEqual(outside.read_text(), 'untouched')
        lock.unlink()
        self.store.set_reply_mode(source, 'voice')
        with patch('files.store.os.replace', side_effect=OSError('synthetic')):
            with self.assertRaisesRegex(FileError, 'REPLY_MODE_WRITE_FAILED'):
                self.store.set_reply_mode(source, 'video_note')
        self.assertEqual(self.store.reply_mode(source), 'voice')
        fsync = os.fsync
        def fail_directory(fd):
            if stat.S_ISDIR(os.fstat(fd).st_mode):
                raise OSError('synthetic directory sync failure')
            return fsync(fd)
        with patch('files.store.os.fsync', side_effect=fail_directory):
            with self.assertRaisesRegex(FileError, 'REPLY_MODE_COMMIT_UNKNOWN'):
                self.store.set_reply_mode(source, 'video_note')
        self.assertEqual(self.store.reply_mode(source), 'video_note')

    def test_text_only_mode_survives_a_new_session(self):
        source = SimpleNamespace(platform='telegram', profile='dev', chat_id='42', thread_id='7', user_id='11')
        route = native.source_of(SimpleNamespace(source=source))
        self.store.set_reply_mode(route, 'video_note')
        agent = SimpleNamespace(session_id='session', ephemeral_system_prompt='')
        with patch.object(native, 'commit_inbound'), native.inbound_handoff(source, '1'):
            with native.conversation(agent, 'Теперь только текст'):
                output = native.final_text('[[brai_reply_mode:off]]\nХорошо', 'turn')
            native.result_envelope({'final_response': output}, agent)
        self.assertEqual(self.store.reply_mode(route), 'off')
        agent = SimpleNamespace(session_id='new-session', ephemeral_system_prompt='')
        with patch.object(native, 'commit_inbound'), native.inbound_handoff(source, '2'):
            with native.conversation(agent, 'Следующий вопрос'):
                self.assertIn('Сейчас: только текст', agent.ephemeral_system_prompt)

    def test_streaming_hides_fragmented_internal_markers_and_preserves_callbacks(self):
        source = SimpleNamespace(platform='telegram', profile='dev', chat_id='42', thread_id='7', user_id='11')
        streamed, interim = [], []
        def stream(value):
            streamed.append(value)
        def interim_callback(value, **kwargs):
            interim.append((value, kwargs))
        agent = SimpleNamespace(session_id='session', ephemeral_system_prompt='',
                                stream_delta_callback=stream, interim_assistant_callback=interim_callback)
        with patch.object(native, 'commit_inbound'), native.inbound_handoff(source, '1'):
            with native.conversation(agent, 'Кружочки'):
                for fragment in ('Привет ', '[[br', 'ai_reply_mode:vid', 'eo_note]]',
                                 '[[audio_as_', 'video_note]]', 'мир'):
                    agent.stream_delta_callback(fragment)
                agent.stream_delta_callback(None)
                agent.interim_assistant_callback('Текст [[brai_reply_mode:voice]]', already_streamed=False)
                self.assertEqual(''.join(part for part in streamed if part is not None), 'Привет мир')
                self.assertEqual(interim, [('Текст ', {'already_streamed': False})])
            native.result_envelope({'final_response': 'Ответ'}, agent)
        self.assertIs(agent.stream_delta_callback, stream)
        self.assertIs(agent.interim_assistant_callback, interim_callback)

    def test_conflicting_mode_markers_do_not_change_preference(self):
        source = SimpleNamespace(platform='telegram', profile='dev', chat_id='42', thread_id='7', user_id='11')
        route = native.source_of(SimpleNamespace(source=source))
        self.store.set_reply_mode(route, 'voice')
        agent = SimpleNamespace(session_id='session', ephemeral_system_prompt='')
        with patch.object(native, 'commit_inbound'), native.inbound_handoff(source, '1'):
            with native.conversation(agent, 'Переключи режим'):
                output = native.final_text('[[brai_reply_mode:video_note]]\n[[brai_reply_mode:off]]\nОтвет', 'turn')
            native.result_envelope({'final_response': output}, agent)
        self.assertEqual(self.store.reply_mode(route), 'voice')
        self.assertNotIn('brai_reply_mode:', output)

    def test_failure_footer_reports_issue_without_technical_details(self):
        for header in (
            '⚠️ Проверка изменений файлов: 1 правок файлов в этом ходе НЕ УДАЛИСЬ.',
            '⚠️ File-mutation verifier: 1 file edit(s) FAILED this turn.',
        ):
            text = ('Создана папка.\n\n' + header +
                    '\n  • `/private/file` — [write_file] [TOOL_ERROR] TEMPORARY_OUTPUT_REQUIRED')
            result = native.final_text(text, 'footer-test')
            self.assertEqual(native.result_envelope({'final_response': text})['final_response'], result)
            self.assertIn('Создана папка.', result)
            self.assertIn('Некоторые попытки изменить файлы не удались.', result)
            for private in ('/private/file', 'TOOL_ERROR', 'TEMPORARY_OUTPUT_REQUIRED'):
                self.assertNotIn(private, result)

    def test_footer_does_not_rewrite_ordinary_message(self):
        for text in ('Создана папка. Ошибок не обнаружено.', 'Команда выполнена. Код выхода: 0.'):
            self.assertEqual(native.final_text(text, 'normal-test'), text)

    def test_raw_tool_failure_is_not_sent_to_user(self):
        for diagnostic in (
            '[TOOL_ERROR] Error executing write_file: TEMPORARY_OUTPUT_REQUIRED /private/file',
            'Traceback (most recent call last):\n  File "/private/file", line 4\nRuntimeError: secret',
            'Не получилось: ARTIFACT_DIRECTORY_REQUIRED',
        ):
            with self.assertLogs('files.native', 'WARNING'):
                result = native.final_text(diagnostic, 'failure-test')
            self.assertEqual(result, 'Не удалось полностью выполнить запрос. Попробуйте ещё раз.')

    def test_authenticated_conversation_workspace_survives_new_turn_and_restart(self):
        source = SimpleNamespace(platform='telegram', chat_id='chat', thread_id='topic', user_id='alice', profile='dev')
        agent = SimpleNamespace(session_id='session-1')
        with native.inbound_handoff(source, '1'):
            with native.conversation(agent, 'create'):
                workspace = Path(agent._brai_workspace)
                (workspace / 'draft.txt').write_text('work in progress')
        self.assertEqual((workspace / 'draft.txt').read_text(), 'work in progress')
        native.configure(self.config, self.backend)
        with native.inbound_handoff(source, '2'):
            with native.conversation(agent, 'continue'):
                self.assertEqual(Path(agent._brai_workspace), workspace)
                self.assertEqual((workspace / 'draft.txt').read_text(), 'work in progress')
        self.assertEqual(self.backend.calls, [])

    def test_existing_insecure_workspace_is_rejected(self):
        source = SimpleNamespace(platform='telegram', chat_id='chat', thread_id='topic', user_id='alice', profile='dev')
        agent = SimpleNamespace(session_id='session')
        with native.inbound_handoff(source, '1'):
            with native.conversation(agent, 'create'):
                workspace = Path(agent._brai_workspace)
        workspace.chmod(0o755)
        with native.inbound_handoff(source, '2'):
            with self.assertRaisesRegex(FileError, 'UNSAFE_WORKSPACE'):
                with native.conversation(agent, 'continue'):
                    self.fail('insecure workspace must not open')
        self.assertIsNone(native._operation.get())
        with self.store.db() as db:
            self.assertEqual(db.execute('SELECT count(*) FROM workspace_bindings').fetchone()[0], 0)

    def test_conversation_workspace_separates_users_topics_and_sessions(self):
        def workspace(user, topic, session):
            source = SimpleNamespace(platform='telegram', chat_id='chat', thread_id=topic, user_id=user, profile='dev')
            agent = SimpleNamespace(session_id=session)
            with native.inbound_handoff(source, '1'):
                with native.conversation(agent, 'text'):
                    return agent._brai_workspace
        first = workspace('alice', 'one', 's1')
        self.assertNotEqual(first, workspace('bob', 'one', 's1'))
        self.assertNotEqual(first, workspace('alice', 'two', 's1'))
        self.assertNotEqual(first, workspace('alice', 'one', 's2'))
        self.assertEqual(first, workspace('alice', 'one', 's1'))

    def test_file_tools_reject_other_conversation_workspace(self):
        def source(user):
            return SimpleNamespace(platform='telegram', chat_id='chat', thread_id='one', user_id=user, profile='dev')
        agent = SimpleNamespace(session_id='session')
        with native.inbound_handoff(source('alice'), '1'):
            with native.conversation(agent, 'create'):
                private = Path(agent._brai_workspace) / 'private.txt'
                private.write_text('private')
        with native.inbound_handoff(source('bob'), '2'):
            with native.conversation(agent, 'read'):
                with self.assertRaisesRegex(FileError, 'FILE_SCOPE_DENIED'):
                    native.before_tool('read_file', {'path': str(private)})
                with self.assertRaisesRegex(FileError, 'TEMPORARY_OUTPUT_REQUIRED'):
                    native.before_tool('write_file', {'path': str(private)})

    def test_cleanup_preserves_modified_result_and_unrelated_sibling(self):
        path = self.file()
        result = self.store.publish(path, ['cleanup'])
        cached = Path(result['localPath'])
        sibling = cached.with_name('independent')
        sibling.write_bytes(cached.read_bytes())
        cached.write_bytes(b'edited')
        self.store.cleanup('one')
        self.assertEqual(cached.read_bytes(), b'edited')
        self.assertTrue(sibling.exists())
        cached.write_bytes(sibling.read_bytes())
        self.store.cleanup('two')
        self.assertFalse(cached.exists())
        self.assertTrue(sibling.exists())

    def test_temporary_input_replaced_after_publication_survives_cleanup(self):
        temporary = self.root / 'temporary-input'
        temporary.mkdir(mode=0o700)
        self.store.temporary_roots += (temporary,)
        self.store.read_roots += (temporary,)
        original = temporary / 'capture.mov'
        original.write_bytes(b'original bytes')
        self.store.publish(original, 'publish')
        original.write_bytes(b'edited by the owner')
        self.store.cleanup('other')
        self.assertEqual(original.read_bytes(), b'edited by the owner')

    def test_shared_temporary_root_cannot_interrupt_other_cleanup(self):
        shared = self.root / 'shared-input'
        shared.mkdir()
        shared.chmod(0o775)
        self.store.temporary_roots += (shared,)
        self.store.read_roots += (shared,)
        source = shared / 'video.mov'
        source.write_bytes(b'original')
        published = self.store.publish(source, 'shared')
        source.write_bytes(b'edit')
        self.store.cleanup('other')
        self.assertEqual(source.read_bytes(), b'edit')
        self.assertFalse(Path(published['localPath']).exists())

    def test_published_file_stays_in_conversation_workspace_after_cleanup(self):
        source = SimpleNamespace(platform='telegram', chat_id='chat', thread_id='topic', user_id='alice', profile='dev')
        agent = SimpleNamespace(session_id='session')
        with native.inbound_handoff(source, '1'):
            with native.conversation(agent, 'create'):
                path = Path(agent._brai_workspace) / 'draft.txt'
                path.write_text('still needed')
                self.store.publish(path, ['test-publication'])
        self.store.cleanup('another-operation')
        self.assertEqual(path.read_text(), 'still needed')

    def file(self, index=0, suffix='.jpg'):
        path = self.input / ('file-' + str(index) + suffix)
        path.write_bytes(('fixture-' + str(index)).encode())
        return path

    def items(self, count, suffix='.jpg'):
        values = []
        for i in range(count):
            value = self.store.publish(self.file(i, suffix), ['generated', i, suffix])
            values.append({'file': self.store.checked(value), 'caption': str(i), 'presentation': native.presentation(value)})
        return values

    def event(self, message='10', group='album', source=None, path=None):
        s = SimpleNamespace(platform='telegram', chat_id='1', thread_id=None, user_id='2', profile=None)
        if source:
            vars(s).update(source)
        return SimpleNamespace(message_id=message, raw_message=SimpleNamespace(media_group_id=group), source=s,
                               text='подпись ' + message, media_urls=[str(path or self.file(message))],
                               media_types=['image/jpeg'], metadata={})

    def test_reference_metadata_resolves_migrated_name_without_fetching_bytes(self):
        path = self.file(suffix='.pdf')
        published = self.store.publish(path, ['metadata'])
        path.unlink()
        shutil.rmtree(self.cache / published['artifactId'])
        self.backend.calls.clear()
        details = native.reference_metadata(str(path))
        self.assertEqual(details['filename'], path.name)
        self.assertEqual(details['artifactId'], published['artifactId'])
        self.assertEqual(self.backend.calls, [])
        self.assertEqual(native.reference_metadata('artifact:'+published['artifactId']),details)
        self.assertFalse((self.cache / published['artifactId']).exists())
        self.assertIsNone(native.reference_metadata('rules/planning.md'))

    def test_installation_plans_bind_two_separate_engines_and_nodes(self):
        plans = []
        for account in ('dev', 'prod'):
            root = self.root / account
            for name in ('engine', 'profile', 'runtime/services/hermes/files', 'config'):
                (root / name).mkdir(parents=True, exist_ok=True)
            (root / 'runtime/services/hermes/files/bootstrap.py').write_text("CONFIG = '__BRAI_FILES_CONFIG__'\\n")
            (root / 'runtime/services/hermes/files/transport.py').write_text('# transport fixture\\n')
            publisher_path = root / 'config/publisher.json'
            publisher_path.write_text('{}')
            tools = root / 'config/tools.json'
            tools.write_text(json.dumps({'publisher': {'configPath': str(publisher_path)}}))
            publisher = {'resultRoot': str(root / 'profile/results'), 'allowedReadRoots': []}
            identity = SimpleNamespace(pw_uid=123, pw_gid=456)
            plan = install.configuration_plan(root / 'engine', root / 'profile', root / 'runtime',
                root / 'config/files.json', tools, account, 'owner-' + account, 'brai-' + account,
                str(root / 'private/node'), account == 'dev', publisher, identity)
            config = json.loads(next(row[1] for row in plan if row[0] == root / 'config/files.json'))
            self.assertEqual(config['engineRoot'], str(root / 'engine'))
            self.assertEqual(config['node'], str(root / 'private/node'))
            self.assertEqual(config['ownerId'], 'owner-' + account)
            self.assertEqual(plan[0][0], root / 'engine/brai_files.py')
            self.assertEqual(plan[0][-1], 0o440 if account == 'dev' else 0o644)
            self.assertIn(str(root / 'config/files.json').encode(), plan[0][1])
            plans.append({str(row[0]) for row in plan})
        self.assertFalse(plans[0].intersection(plans[1]))

    async def test_sizes_receive_send_and_restore(self):
        for count in [1, 2, 10, 11]:
            with self.subTest(count=count):
                refs = [self.store.ingest(self.source, str(count) + ':' + str(i), self.file(i), i, 'подпись ' + str(i), 'g' + str(count)) for i in range(count)]
                admitted = self.store.admit(refs[0]['groupId'])
                self.assertEqual(len(admitted['items']), count)
                self.assertEqual([item['caption'] for item in admitted['items']], ['подпись ' + str(i) for i in range(count)])
                items = [{'file': ref['file'], 'caption': str(i), 'presentation': 'photo'} for i, ref in enumerate(refs)]
                calls = []
                async def sender(kind, prepared, fallback):
                    calls.append((kind, len(prepared)))
                    self.assertTrue(all(Path(item['localPath']).is_file() for item in prepared))
                    return list(range(1, len(prepared) + 1))
                value = await deliver(self.store, 'out' + str(count), items, sender, 'album')
                self.assertEqual(value['state'], 'sent')
                self.assertEqual(len(value['receipts']), count)
                expected = [('single', 1)] if count == 1 else [('album', min(count, 10))] + ([('single', 1)] if count == 11 else [])
                self.assertEqual(calls, expected)
                self.store.cleanup('out' + str(count))
                self.assertFalse(Path(self.cache / refs[0]['file']['artifactId']).exists())
                self.assertEqual(Path(self.store.fetch(refs[0]['file']['artifactId'])['localPath']).read_bytes(), b'fixture-0')

    async def test_repeat_late_and_restart(self):
        first = self.store.ingest(self.source, '10', self.file(10), 10, 'a', 'album')
        second = self.store.ingest(self.source, '11', self.file(11), 11, 'b', 'album')
        count = len([c for c in self.backend.calls if c[0] == 'files.publish'])
        repeated = self.store.ingest(self.source, '10', self.file(10), 10, 'a', 'album')
        self.assertEqual(repeated['file']['artifactId'], first['file']['artifactId'])
        self.assertEqual(len([c for c in self.backend.calls if c[0] == 'files.publish']), count)
        # Все принятые элементы восстановлены по сохранённым IDs после удаления кэша.
        shutil.rmtree(self.cache)
        restored = FileStore(self.store.root, self.cache, 'owner', self.backend, [self.input])
        self.assertEqual(len(restored.admit(first['groupId'])['items']), 2)
        self.assertTrue(restored.admit(first['groupId'])['duplicate'])
        late = restored.ingest(self.source, '12', self.file(12), 12, 'c', 'album')
        supplement = restored.admit(late['groupId'])
        self.assertTrue(supplement['supplement'])
        self.assertEqual([i['caption'] for i in supplement['items']], ['c'])

    async def test_routes_do_not_merge(self):
        groups = []
        for changes in [{}, {'chat': '2'}, {'thread': '3'}, {'sender': '4'}, {'account': 'other'}, {'platform': 'api'}]:
            groups.append(self.store.ingest({**self.source, **changes}, '1', self.file(1), 1, '', 'same')['groupId'])
        self.assertEqual(len(set(groups)), len(groups))

    async def test_photo_burst_recovers_as_one_complete_set_after_restart(self):
        pending = {}
        adapter = SimpleNamespace(_photo_batch_key=lambda event, message: 'topic', _pending_photo_batches=pending)
        originals = [self.event(str(number), group=None) for number in (86, 87, 88)]
        for event in originals:
            batch = native.prepare_photo_batch(adapter, event, event.raw_message)
            await native.accept_event(event, admit=False)
            pending.setdefault(batch, event)
        with self.store.db() as db:
            groups = db.execute('SELECT group_key FROM items ORDER BY position').fetchall()
        self.assertEqual(len({row[0] for row in groups}), 1)
        for event in originals:
            native.release_event(event)
        native.configure(self.config, self.backend)
        seen = []
        class Adapter:
            platform = 'telegram'
            async def handle_message(self, event):
                if await native.accept_event(event):
                    seen.append([item['source']['messageId'] for group in event.metadata['fileSets'] for item in group['items']])
                    native.commit_inbound(event.source, event.message_id)
                    native.release_event(event)
        config = ModuleType('gateway.config'); config.Platform = lambda value: value
        session = ModuleType('gateway.session'); session.SessionSource = lambda **kwargs: SimpleNamespace(**kwargs)
        event = ModuleType('gateway.platforms.event')
        event.MessageType = SimpleNamespace(DOCUMENT='document')
        event.MessageEvent = lambda **kwargs: SimpleNamespace(**kwargs)
        ports = {'gateway.config': config, 'gateway.session': session, 'gateway.platforms.event': event}
        with patch.dict(sys.modules, ports):
            await native.recover(Adapter())
            await native.recover(Adapter())
        self.assertEqual(seen, [['86', '87', '88']])
        pending.clear()
        duplicate = self.event('87', group=None)
        native.prepare_photo_batch(adapter, duplicate, duplicate.raw_message)
        self.assertFalse(await native.accept_event(duplicate))
        native.release_event(duplicate)

    async def test_repeated_photo_keeps_original_group_for_new_followup(self):
        pending = {}
        adapter = SimpleNamespace(_photo_batch_key=lambda event, message:'topic', _pending_photo_batches=pending)
        first, second = self.event('86', group=None), self.event('87', group=None)
        for event in (first, second):
            batch = native.prepare_photo_batch(adapter, event, event.raw_message)
            await native.accept_event(event, admit=False)
            pending.setdefault(batch, event)
        for event in (first, second): native.release_event(event)
        pending.clear()
        repeated = self.event('87', group=None)
        batch = native.prepare_photo_batch(adapter, repeated, repeated.raw_message)
        await native.accept_event(repeated, admit=False)
        pending[batch] = repeated
        fresh = self.event('88', group=None)
        native.prepare_photo_batch(adapter, fresh, fresh.raw_message)
        await native.accept_event(fresh, admit=False)
        with self.store.db() as db:
            groups = db.execute('SELECT DISTINCT group_key FROM items').fetchall()
        self.assertEqual(len(groups), 1)
        self.assertEqual(fresh.metadata['_brai_photo_group'], '86')
        native.release_event(repeated)
        native.release_event(fresh)

    async def test_legacy_pending_files_remain_available_for_review_without_replay(self):
        legacy = self.event('651', group='old-album')
        await native.accept_event(legacy, admit=False)
        ref = legacy.metadata['_brai_artifacts'][0]['file']
        native.release_event(legacy)
        with self.store.db() as db:
            db.execute('DROP TABLE legacy_recovery_review')
        with self.assertLogs('files.store', level='WARNING') as logs:
            native.configure(self.config, self.backend)
        self.assertIn('BRAI_FILES_LEGACY_REVIEW_REQUIRED count=1', logs.output[0])
        duplicate = self.event('651', group='old-album')
        self.assertFalse(await native.accept_event(duplicate))
        self.assertEqual(Path(self.store.fetch(ref['artifactId'])['localPath']).read_bytes(), b'fixture-651')
        native.release_event(duplicate)
        fresh = self.event('652', group='old-album')
        self.assertTrue(await native.accept_event(fresh))
        self.assertEqual([item['source']['messageId'] for group in fresh.metadata['fileSets']
                          for item in group['items']], ['652'])
        native.release_event(fresh)

    async def test_legacy_review_does_not_modify_another_owners_store(self):
        with self.store.db() as db:
            db.execute('DROP TABLE legacy_recovery_review')
        with self.assertRaisesRegex(FileError, 'OWNER_MISMATCH'):
            FileStore(self.store.root, self.cache, 'other-owner', self.backend, [self.input])
        with self.store.db() as db:
            self.assertIsNone(db.execute("SELECT 1 FROM sqlite_master WHERE name='legacy_recovery_review'").fetchone())

    async def test_text_does_not_wait_for_other_topic_or_newer_photo(self):
        text = self.event('90', group=None)
        other = self.event('80', group=None, source={'thread_id':'other'})
        newer = self.event('91', group=None)
        blocked = asyncio.get_running_loop().create_future()
        adapter = SimpleNamespace(_pending_photo_batches={'other':other,'newer':newer},
            _pending_photo_batch_tasks={'other':blocked,'newer':blocked},_media_group_events={},_media_group_tasks={})
        await asyncio.wait_for(native.wait_prior_media(adapter,text),0.2)
        blocked.cancel()

    async def test_text_follows_rearmed_photo_timer_without_cancelling_it(self):
        text = self.event('90', group=None)
        photo = self.event('86', group=None)
        first = asyncio.get_running_loop().create_future()
        replacement = asyncio.get_running_loop().create_future()
        adapter = SimpleNamespace(_pending_photo_batches={'photo':photo},
            _pending_photo_batch_tasks={'photo':first},_media_group_events={},_media_group_tasks={})
        waiting = asyncio.create_task(native.wait_prior_media(adapter,text))
        await asyncio.sleep(0)
        adapter._pending_photo_batch_tasks['photo'] = replacement
        first.cancel()
        await asyncio.sleep(0)
        self.assertFalse(waiting.done())
        self.assertFalse(replacement.cancelled())
        adapter._pending_photo_batches.clear()
        replacement.set_result(None)
        await asyncio.wait_for(waiting,1)

    async def test_inbound_failure_and_restart_before_handoff_do_not_lose_set(self):
        event = self.event('91')
        await native.accept_event(event, admit=False)
        original = self.store.fetch
        calls = 0
        def fail_second(artifact):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise FileError('ARTIFACTS_UNAVAILABLE')
            return original(artifact)
        with patch.object(self.store, 'fetch', side_effect=fail_second):
            with self.assertRaisesRegex(FileError, 'ARTIFACTS_UNAVAILABLE'):
                await native.accept_event(event)
        group = event.metadata['_brai_artifacts'][0]['groupId']
        with self.store.db() as db:
            self.assertIsNone(db.execute('SELECT admitted FROM groups WHERE identity=?', (group,)).fetchone()[0])
        self.assertTrue(await native.accept_event(event))
        with self.store.db() as db:
            self.assertIsNone(db.execute('SELECT admitted FROM groups WHERE identity=?', (group,)).fetchone()[0])
        native.release_event(event)
        native.configure(self.config, self.backend)
        replay = self.event('91')
        self.assertTrue(await native.accept_event(replay))
        self.assertTrue(native.commit_inbound(replay.source, replay.message_id))
        with self.assertRaisesRegex(FileError, 'ALREADY_ADMITTED'):
            native.commit_inbound(replay.source, replay.message_id)
        native.release_event(replay)
        duplicate = self.event('91')
        self.assertFalse(await native.accept_event(duplicate))

    async def test_authorized_voice_retry_reuses_artifact_and_committed_admission(self):
        def voice():
            event = self.event('91')
            event.media_types = ['audio/webm']
            event._brai_identity_inputs = [{'path': event.media_urls[0], 'itemId':'91:0'}]
            return event

        original = voice()
        self.assertTrue(await native.accept_event(original))
        self.assertEqual(original._brai_audio_paths, set(original.media_urls))
        artifact = original.metadata['_brai_artifacts'][0]['file']['artifactId']
        self.assertTrue(native.commit_inbound(original.source, original.message_id))
        native.release_event(original)

        repeat = voice()
        repeat._brai_voice_retry = True
        self.assertTrue(await native.accept_event(repeat))
        self.assertEqual(repeat.metadata['_brai_artifacts'][0]['file']['artifactId'], artifact)
        with native.inbound_handoff(repeat.source, repeat.message_id):
            self.assertFalse(native.commit_inbound(*native._inbound.get()))
        native.release_event(repeat)
        self.assertFalse(await native.accept_event(voice()))
        self.assertEqual(sum(method == 'files.publish' for method, _ in self.backend.calls), 1)

    async def test_pending_album_with_late_element_after_restart(self):
        first = self.event('10')
        self.assertTrue(await native.accept_event(first))
        old_ticket = native._prepared_inbound.get()[2]
        native.release_event(first)
        late = self.event('11')
        await native.accept_event(late, admit=False)
        native.configure(self.config, self.backend)
        recovered = self.event('10')
        self.assertTrue(await native.accept_event(recovered))
        group = recovered.metadata['fileSets'][0]
        self.assertEqual(len(group['items']), 2)
        new_ticket = native._prepared_inbound.get()[2]
        self.assertNotEqual(old_ticket, new_ticket)
        with native.inbound_handoff(recovered.source, recovered.message_id):
            with native.conversation(SimpleNamespace(session_id='recovery'), recovered.text):
                pass
        with self.assertRaisesRegex(FileError, 'ALREADY_ADMITTED'):
            native.commit_inbound(first.source, first.message_id, old_ticket)
        native.release_event(recovered)
        self.assertFalse(await native.accept_event(self.event('11')))

    async def test_voice_reopen_keeps_one_file_and_delivers_prepared_text(self):
        from identity.delivery_journal import DeliveryJournal
        from identity.voice_queue import VoiceQueue
        import os

        def incoming():
            event = self.event('88', path=source)
            event.media_types = ['audio/wav']
            event._brai_identity_inputs = [{'path':str(source), 'itemId':'88:0'}]
            return event

        def recognize(path, output, model, **kwargs):
            calls.append(kwargs['operation_id'])
            self.assertEqual(Path(path).read_bytes(), source.read_bytes())
            output.write_text('Готово')

        (self.root / 'workspace').mkdir()
        source = self.input / 'clip.wav'
        source.write_bytes(b'synthetic')
        ident, digest = '1'*64, '2'*64
        calls = []
        with patch.dict(os.environ, HERMES_HOME=str(self.root)), patch.dict(sys.modules, brai_files=native):
            journal = DeliveryJournal(self.root / 'delivery.sqlite3', 'owner')
            queue = VoiceQueue(journal, recognize=recognize)
            self.assertFalse(await queue.prepare(incoming(), ident, digest))
            await queue.active[ident]
            await queue.delivery
            native.configure(self.config, self.backend)
            queue = VoiceQueue(journal, recognize=recognize)
            event = incoming()
            self.assertTrue(await queue.prepare(event, ident, digest))
            self.assertTrue(await native.accept_event(event))
            try:
                self.assertEqual(await native.transcribe_voice_once(event, event.media_urls[0], None), ('Готово', '"Готово"'))
                self.assertEqual(calls, [event._brai_voice_operations[event.media_urls[0]]])
                self.assertEqual(sum(m == 'files.publish' for m,_ in self.backend.calls), 1)
            finally:
                native.release_event(event)

    async def test_worker_restart_never_injects_a_second_telegram_photo(self):
        for mid in ('92', '93'):
            event = self.event(mid)
            event._brai_chat_generation = 0
            event._brai_identity_inputs = [{'path': event.media_urls[0], 'itemId': mid + ':0'}]
            if mid == '93':
                event._brai_identity_input_id = 'a' * 64
            self.assertTrue(await native.accept_event(event, admit=False))
        adapter = SimpleNamespace(platform='telegram', handle_message=AsyncMock())
        modules = {'gateway.config': SimpleNamespace(Platform=str),
                   'gateway.session': SimpleNamespace(SessionSource=SimpleNamespace),
                   'gateway.platforms.event': SimpleNamespace(MessageEvent=SimpleNamespace,
                       MessageType=SimpleNamespace(DOCUMENT='document'))}
        with patch.dict(os.environ, BRAI_IDENTITY_MODE='worker'), patch.dict(sys.modules, modules):
            for _ in range(2):
                native.configure(self.config, self.backend)
                await native.recover(adapter)
            adapter.handle_message.assert_not_awaited()
        with native.store().db() as db:
            self.assertEqual(db.execute('SELECT count(*) FROM items WHERE artifact IS NOT NULL').fetchone()[0], 2)
            self.assertEqual(db.execute('SELECT count(*) FROM durable_voice_items').fetchone()[0], 1)

    async def test_unadmitted_voice_recovers_its_mime_and_transcription_operation(self):
        # Соседний вход уже принадлежит очереди Telegram. Только обычный
        # файл 91 должен пройти через файловое восстановление после перезапуска.
        deferred = self.event('90')
        deferred.media_types = ['audio/aac']
        deferred._brai_durable_voice = True
        deferred._brai_identity_inputs = [{'path': deferred.media_urls[0], 'itemId': '90:0'}]
        self.assertTrue(await native.accept_event(deferred, admit=False))
        first = self.event('91')
        first.media_types = ['audio/aac']
        first._brai_chat_generation = 4
        first._brai_identity_inputs = [{'path': first.media_urls[0], 'itemId': '91:0'}]
        self.assertTrue(await native.accept_event(first, admit=False))
        path = first.media_urls[0]
        operation = first._brai_voice_operations[path]
        self.assertEqual(first._brai_audio_paths, {path})
        self.assertFalse(first.metadata['_brai_artifacts'][0]['file']['mimeType'].startswith('audio/'))
        native.configure(self.config, self.backend)

        observed = []

        async def handle_message(event):
            self.assertEqual(event.media_types, ['audio/aac'])
            self.assertEqual(event._brai_chat_generation, 4)
            with patch.object(native, 'capture', side_effect=AssertionError('recovery attempted inline steer')):
                self.assertFalse(await native.capture_authorized(adapter, event))
                adapter.gateway_runner._brai_consent_route_current = lambda event: event._brai_chat_generation == 4
                self.assertTrue(await native.capture_authorized(adapter, event))
            self.assertTrue(await native.accept_event(event))
            observed.append((event._brai_voice_operations[event.media_urls[0]], event._brai_audio_paths))
            self.assertTrue(native.commit_inbound(event.source, event.message_id))
            native.release_event(event)

        config = ModuleType('gateway.config'); config.Platform = lambda value: value
        session = ModuleType('gateway.session'); session.SessionSource = SimpleNamespace
        event = ModuleType('gateway.platforms.event')
        event.MessageType = SimpleNamespace(DOCUMENT='document')
        event.MessageEvent = SimpleNamespace
        ports = {'gateway.config': config, 'gateway.session': session, 'gateway.platforms.event': event}
        with patch.dict(sys.modules, ports):
            runner = SimpleNamespace(_is_user_authorized_for_source=lambda _: True,
                                     _brai_identity_recovery_allowed=lambda _: True,
                                     _brai_consent_route_current=lambda event: event._brai_chat_generation == 5)
            adapter = SimpleNamespace(platform='telegram', handle_message=handle_message, gateway_runner=runner)
            await native.recover(adapter)
            await native.recover(adapter)
        self.assertEqual(observed, [(operation, {path})])
        self.assertEqual(sum(method == 'files.publish' for method, _ in self.backend.calls), 2)

    async def test_conflicting_pending_album_schedules_recovery_without_restart(self):
        first = self.event('10')
        await native.accept_event(first)
        first_ticket = native._prepared_inbound.get()[2]
        late = self.event('11')
        await native.accept_event(late, admit=False)
        combined = self.event('10')
        await native.accept_event(combined)
        combined_ticket = native._prepared_inbound.get()[2]
        recovered = asyncio.Event()
        async def fake_recover(adapter):
            recovered.set()
        adapter = SimpleNamespace(platform='telegram')
        try:
            with patch.object(native, 'recover', side_effect=fake_recover):
                native.schedule_recovery(adapter)
                await asyncio.wait_for(recovered.wait(), 2)
                await adapter._brai_recovery_task
                recovered.clear()
                native.commit_inbound(first.source, first.message_id, first_ticket)
                with self.assertRaisesRegex(FileError, 'ADMISSION_CONFLICT'):
                    native.commit_inbound(combined.source, combined.message_id, combined_ticket)
                await asyncio.wait_for(recovered.wait(), 2)
                await adapter._brai_recovery_task
        finally:
            native._recovery_targets.pop(id(adapter), None)
            native.release_event(first)
            native.release_event(combined)

    async def test_conflict_recovery_processes_only_late_item(self):
        first = self.event('10')
        await native.accept_event(first)
        first_ticket = native._prepared_inbound.get()[2]
        late = self.event('11')
        await native.accept_event(late, admit=False)
        combined = self.event('10')
        await native.accept_event(combined)
        combined_ticket = native._prepared_inbound.get()[2]
        observed = []
        class Adapter:
            platform = 'telegram'
            async def handle_message(self, event):
                if await native.accept_event(event):
                    observed.extend(event.metadata['fileSets'][0]['items'])
                    with native.inbound_handoff(event.source, event.message_id):
                        with native.conversation(SimpleNamespace(session_id='recovery'), event.text):
                            pass
                    native.release_event(event)
        adapter = Adapter()
        config = ModuleType('gateway.config'); config.Platform = lambda value: value
        session = ModuleType('gateway.session'); session.SessionSource = lambda **kwargs: SimpleNamespace(**kwargs)
        event = ModuleType('gateway.platforms.event')
        event.MessageType = SimpleNamespace(DOCUMENT='document')
        event.MessageEvent = lambda **kwargs: SimpleNamespace(**kwargs, raw_message=SimpleNamespace(media_group_id='album'))
        ports = {'gateway.config': config, 'gateway.session': session, 'gateway.platforms.event': event}
        native._recovery_targets[id(adapter)] = (asyncio.get_running_loop(), adapter)
        try:
            native.commit_inbound(first.source, first.message_id, first_ticket)
            with patch.dict(sys.modules, ports):
                with self.assertRaisesRegex(FileError, 'ADMISSION_CONFLICT'):
                    native.commit_inbound(combined.source, combined.message_id, combined_ticket)
                await asyncio.sleep(0)
                await adapter._brai_recovery_task
            self.assertEqual(len(observed), 1)
            self.assertEqual(observed[0]['source']['messageId'], '11')
            with self.store.db() as db:
                admitted = json.loads(db.execute('SELECT admitted FROM groups').fetchone()[0])
            self.assertEqual(len(admitted), 2)
        finally:
            native._recovery_targets.pop(id(adapter), None)
            native.release_event(first)
            native.release_event(combined)

    async def test_partial_storage_never_uses_raw_cache(self):
        one = self.event('10')
        await native.accept_event(one, admit=False)
        self.backend.fail_publish = True
        two = self.event('11')
        with self.assertRaisesRegex(FileError, 'INCOMPLETE'):
            await native.accept_event(two, admit=False)
        self.assertEqual(two.media_urls, [])
        with self.assertRaisesRegex(FileError, 'INCOMPLETE'):
            self.store.admit(one.metadata['_brai_artifacts'][0]['groupId'])

    async def test_outbound_preflight_covers_last_file(self):
        items = self.items(11)
        self.backend.fail_fetch.add(items[-1]['file']['artifactId'])
        calls = []
        async def send(*args):
            calls.append(args)
        with self.assertRaisesRegex(FileError, 'ARTIFACTS_UNAVAILABLE'):
            await deliver(self.store, 'preflight', items, send, 'album')
        self.assertEqual(calls, [])

    async def test_corrupt_and_owner_cache_cannot_bypass_fetch(self):
        item = self.items(1)[0]
        self.backend.corrupt = True
        with self.assertRaisesRegex(FileError, 'HASH_MISMATCH'):
            self.store.fetch(item['file']['artifactId'])
        self.backend.corrupt = False
        self.backend.fail_fetch.add(item['file']['artifactId'])
        with self.assertRaisesRegex(FileError, 'ARTIFACTS_UNAVAILABLE'):
            self.store.resolve(self.cache / item['file']['artifactId'] / item['file']['filename'], 'again')
        with self.assertRaisesRegex(FileError, 'OWNER_MISMATCH'):
            FileStore(self.store.root, self.cache, 'other-owner', self.backend)

    async def test_unknown_never_replays_or_falls_back(self):
        items, sent = self.items(2), []
        async def sender(kind, prepared, fallback):
            sent.append(kind)
            raise TimeoutError('response lost after Telegram accepted album')
        result = await deliver(self.store, 'unknown', items, sender, 'album')
        self.assertEqual(result['state'], 'unknown')
        restored = FileStore(self.store.root, self.cache, 'owner', self.backend)
        again = await deliver(restored, 'unknown', items, sender, 'album')
        self.assertEqual(again['state'], 'unknown')
        self.assertTrue(again['repeated'])
        self.assertEqual(sent, ['album'])

    async def test_partial_ack_keeps_first_ten_receipts(self):
        items, calls = self.items(11), []
        async def sender(kind, prepared, fallback):
            calls.append(kind)
            if len(calls) == 2:
                raise TimeoutError()
            return list(range(10))
        value = await deliver(self.store, 'partial', items, sender, 'album')
        self.assertEqual(value['state'], 'unknown')
        self.assertEqual(len(value['receipts']), 10)
        self.assertEqual(calls, ['album', 'single'])

    async def test_telegram_observer_retains_each_file_of_partial_album(self):
        base = ModuleType('gateway.platforms.base')
        base.SendResult = SimpleNamespace
        observed, calls = [], []
        class Observer:
            async def observe_send(self, chat_id, metadata, text, result, attachments, identity):
                observed.append((identity, result.success, attachments[0]['artifactId']))
        async def sender(*args):
            calls.append(True)
            if len(calls) == 2:
                raise TimeoutError()
            return list(range(100, 110))
        items = self.items(11)
        native.register_telegram_observer(Observer())
        try:
            with patch.dict(sys.modules, {'gateway.platforms.base': base}), patch.object(native, 'telegram_sender', side_effect=sender):
                result = await native.send_set(SimpleNamespace(platform='telegram'), '42', items, 'album', identity='fixture')
            self.assertFalse(result.success)
            self.assertEqual(len(observed), 11)
            self.assertEqual(len({row[0] for row in observed}), 11)
            self.assertEqual(sum(row[1] for row in observed), 10)
            self.assertEqual({row[2] for row in observed}, {item['file']['artifactId'] for item in items})
        finally:
            native.register_telegram_observer(None)

    async def test_direct_send_unknown_is_reused_after_restart_and_success_allows_new_send(self):
        class Result(SimpleNamespace):
            pass
        base = ModuleType('gateway.platforms.base')
        base.SendResult = Result
        items = self.items(1)
        adapter = SimpleNamespace(platform='telegram')
        calls = []
        async def lost(*args):
            calls.append('sent')
            raise TimeoutError('accepted but acknowledgement lost')
        with patch.dict(sys.modules, {'gateway.platforms.base': base}), patch.object(native, 'telegram_sender', side_effect=lost):
            first = await native.send_set(adapter, '42', items, 'files')
            self.assertFalse(first.success)
            native.configure(self.config, self.backend)
            second = await native.send_set(adapter, '42', items, 'files')
            self.assertFalse(second.success)
            self.assertEqual(first.raw_response['deliveryId'], second.raw_response['deliveryId'])
            self.assertEqual(calls, ['sent'])
        async def sent(*args):
            calls.append('confirmed')
            return [123]
        other = self.items(1, '.png')
        with patch.dict(sys.modules, {'gateway.platforms.base': base}), patch.object(native, 'telegram_sender', side_effect=sent):
            one = await native.send_set(adapter, '42', other, 'files')
            two = await native.send_set(adapter, '42', other, 'files')
            self.assertTrue(one.success and two.success)
            self.assertNotEqual(one.raw_response['deliveryId'], two.raw_response['deliveryId'])
            self.assertEqual(calls.count('confirmed'), 2)

    async def test_non_telegram_adapter_records_partial_receipts(self):
        class Result(SimpleNamespace):
            pass
        base = ModuleType('gateway.platforms.base')
        base.SendResult = Result
        calls = []
        async def notice(*args, **kwargs):
            return Result(success=True)
        async def send_image_file(*args, **kwargs):
            calls.append(kwargs['image_path'])
            if len(calls) == 2:
                raise TimeoutError('ack lost')
            return Result(success=True, message_id='first')
        adapter = SimpleNamespace(platform='matrix', send=notice, send_image_file=send_image_file)
        items = self.items(3)
        with patch.dict(sys.modules, {'gateway.platforms.base': base}):
            result = await native.send_set(adapter, '42', items, 'album', identity='partial-matrix')
        self.assertFalse(result.success)
        self.assertEqual(result.raw_response['state'], 'unknown')
        self.assertEqual(result.raw_response['receipts'], [{'artifactId': items[0]['file']['artifactId'], 'messageId': 'first'}])
        self.assertEqual(len(calls), 2)

    async def test_partial_non_album_channel_persists_each_confirmed_receipt(self):
        items, calls = self.items(3), []
        async def sender(kind, prepared, fallback):
            calls.append((kind, len(prepared), fallback))
            if len(calls) == 2:
                raise TimeoutError('second response lost')
            return ['confirmed-1']
        result = await deliver(self.store, 'non-album-partial', items, sender, 'album', supports_album=False)
        self.assertEqual(result['state'], 'unknown')
        self.assertEqual(result['receipts'], [{'artifactId': items[0]['file']['artifactId'], 'messageId': 'confirmed-1'}])
        self.assertEqual(calls, [('single', 1, True), ('single', 1, True)])
        restored = FileStore(self.store.root, self.cache, 'owner', self.backend)
        repeated = await deliver(restored, 'non-album-partial', items, sender, 'album', supports_album=False)
        self.assertTrue(repeated['repeated'])
        self.assertEqual(repeated['receipts'], result['receipts'])
        self.assertEqual(len(calls), 2)

    async def test_concurrent_delivery_does_not_block_event_loop(self):
        items = self.items(2)
        started, finish = asyncio.Event(), asyncio.Event()
        async def sender(*args):
            started.set()
            await finish.wait()
            return [1, 2]
        pending = asyncio.create_task(deliver(self.store, 'concurrent', items, sender, 'album'))
        await started.wait()
        with self.assertRaisesRegex(FileError, 'OPERATION_IN_PROGRESS'):
            await deliver(self.store, 'concurrent', items, sender, 'album')
        finish.set()
        self.assertEqual((await pending)['state'], 'sent')

    async def test_leases_protect_nested_readers(self):
        items = self.items(1)
        path = self.cache / items[0]['file']['artifactId'] / items[0]['file']['filename']
        with self.store.materialize([items[0]['file']], 'same'):
            with self.store.materialize([items[0]['file']], 'same'):
                self.store.cleanup('other')
                self.assertTrue(path.exists())
            self.store.cleanup('other')
            self.assertTrue(path.exists())
        self.store.cleanup('other')
        self.assertFalse(path.exists())

    async def test_mixed_visual_and_incompatible_sets(self):
        items = self.items(2)
        visual = [items[0], {**items[1], 'presentation': 'video'}]
        self.assertEqual(delivery_plan(visual, 'album')['batches'][0]['kind'], 'album')
        incompatible = [items[0], {**items[1], 'presentation': 'audio'}]
        plan = delivery_plan(incompatible, 'album')
        self.assertTrue(plan['fallback'])
        self.assertEqual([b['items'][0]['caption'] for b in plan['batches']], ['0', '1'])

    async def test_native_provenance_supplement_and_no_reupload(self):
        first, second = self.event('10'), self.event('11')
        await native.accept_event(first, False)
        await native.accept_event(second, False)
        native.merge_events(first, second)
        first.media_urls.extend(second.media_urls)
        self.assertTrue(await native.accept_event(first))
        self.assertEqual(len(first.metadata['fileSets'][0]['items']), 2)
        origin = first.metadata['fileSets'][0]['items'][0]['source']
        self.assertEqual(origin['mediaGroupId'], 'album')
        self.assertEqual(origin['messageId'], '10')
        self.assertEqual(origin['attachmentId'], '0')
        native.commit_inbound(first.source, first.message_id)
        native.release_event(first)
        late = self.event('12')
        self.assertTrue(await native.accept_event(late))
        self.assertEqual(len(late.metadata['fileSets'][0]['items']), 1)
        self.assertIn('Дополнение', late.text)
        native.commit_inbound(late.source, late.message_id)
        native.release_event(late)
        repeated = self.event('12')
        self.assertFalse(await native.accept_event(repeated))

    async def test_cli_api_background_child_and_service_files(self):
        service = self.root / 'service'
        service.mkdir()
        (service / 'config').write_text('служебный')
        self.store.service_roots = (service,)
        for channel in ['cli', 'api', 'background', 'child']:
            agent = SimpleNamespace(session_id=channel)
            original = self.file(channel, '.txt')
            with native.conversation(agent, '@file:' + str(original), channel) as message:
                self.assertIn('artifactId=', message)
                work = Path(agent._brai_workspace)
                self.assertEqual(native.before_tool('terminal', {})['workdir'], str(work))
                args = native.before_tool('write_file', {'path': 'result.txt'})
                Path(args['path']).write_text(channel)
                response = native.final_text('MEDIA:' + args['path'], channel)
                self.assertIn(str(self.cache), response)
                envelope = native.result_envelope({'final_response': response}, agent)
                aid = envelope['fileSets'][0]['items'][0]['file']['artifactId']
                self.assertIn('artifact:' + aid, envelope['final_response'])
                self.assertIn(aid, self.backend.remote)
                self.assertEqual(native.before_tool('read_file', {'path': str(service / 'config')})['path'], str(service / 'config'))
                with self.assertRaisesRegex(FileError, 'TEMPORARY_OUTPUT_REQUIRED'):
                    native.before_tool('write_file', {'path': str(self.input / 'persistent.txt')})
            self.assertFalse(work.exists())
            self.store.cleanup(channel)
            self.assertEqual(Path(self.store.fetch(aid)['localPath']).read_text(), channel)

    async def test_missing_delivery_path_preserves_answer_and_logs_reference(self):
        missing = self.cache / '.delivery' / 'absent' / 'image.png'
        with self.assertLogs(native.__name__, 'WARNING') as log:
            answer = native.final_text(f'Готово.\nMEDIA:"{missing}"', 'turn')
        self.assertTrue(answer.startswith('Готово.'))
        self.assertNotIn(str(missing), answer)
        self.assertNotIn('MEDIA:', answer)
        self.assertIn('Не удалось приложить файлы.', answer)
        self.assertNotIn('Номер в журнале', answer)
        self.assertRegex(log.output[0], r'reference=[a-f0-9]{16}')

    async def test_unavailable_artifact_keeps_text_for_both_outgoing_formats(self):
        aid = str(uuid.uuid4())
        markers = [
            'MEDIA:artifact:' + aid,
            'BRAI_FILES:' + json.dumps({'mode': 'album', 'items': [{'artifactId': aid}]}),
            'BRAI_FILES:{oops}',
            'BRAI_FILES:{"mode":"album","items":[{}]}',
            'BRAI_FILES:{"mode":"album","items":[null]}',
        ]
        for marker in markers:
            with self.subTest(marker=marker), self.assertLogs(native.__name__, 'WARNING') as log:
                answer = native.final_text('Готово.\n' + marker, 'turn')
                self.assertTrue(answer.startswith('Готово.'))
                self.assertNotIn(marker, answer)
                self.assertNotIn('Номер в журнале', answer)
                self.assertRegex(log.output[-1], r'reference=[a-f0-9]{16}')
                result = native.result_envelope({'final_response': answer}, SimpleNamespace(platform='telegram'))
                self.assertTrue(result['brai_attachment_preparation_failed'])

    def test_delivery_accepts_legacy_owned_cache_directories_only_below_a_private_root(self):
        from files.identity import open_file
        source = self.input / 'old.txt'
        source.write_bytes(b'old output')
        ready = self.store.publish(source, 'old')
        cached = Path(ready['localPath'])
        folder = self.cache / '.delivery'
        folder.mkdir(mode=0o700)
        for old in (folder, cached.parent):
            old.chmod(0o775)
        self.cache.chmod(0o700)
        with self.assertRaises(PermissionError):
            open_file(self.cache, cached, os.getuid())
        text = native.final_text('MEDIA:artifact:' + ready['artifactId'], 'legacy-send')
        destination = Path(json.loads(text.removeprefix('MEDIA:')))
        self.assertEqual(destination.read_bytes(), source.read_bytes())
        self.assertEqual(folder.stat().st_mode & 0o777, 0o775)
        self.assertEqual(cached.parent.stat().st_mode & 0o777, 0o775)
        self.cache.chmod(0o755)
        with self.assertRaises(PermissionError):
            open_file(self.cache, cached, os.getuid(), private_cache=True)

    async def test_delivery_history_reuses_artifact_after_temporary_copy_is_removed(self):
        with native.conversation(SimpleNamespace(session_id='test'), 'test', 'history'):
            work = Path(native.before_tool('write_file', {'path': 'result.txt'})['path'])
            work.write_text('result')
            answer = native.final_text(f'MEDIA:"{work}"', 'first')
            path = json.loads(answer.removeprefix('MEDIA:'))
            items, _ = native.output_items([path])
            aid = items[0]['file']['artifactId']
            history = native.history_text(answer)
            self.assertEqual(history, 'MEDIA:artifact:' + aid)
            native.release_set(items[0]['_setId'])
            self.assertFalse(Path(path).exists())
            again = native.final_text(history, 'second')
            restored, _ = native.output_items([json.loads(again.removeprefix('MEDIA:'))])
            self.assertEqual(restored[0]['file']['artifactId'], aid)

    async def test_explicit_set_retains_caption_mode_and_duplicates(self):
        items = self.items(2)
        data = {'mode': 'album', 'items': [{'artifactId': item['file']['artifactId'], 'caption': item['caption']} for item in items]}
        text = native.final_text('BRAI_FILES:' + json.dumps(data), 'turn')
        paths = [json.loads(line.removeprefix('MEDIA:')) for line in text.splitlines()]
        restored, mode = native.output_items(paths)
        self.assertEqual(mode, 'album')
        self.assertEqual([i['caption'] for i in restored], ['0', '1'])

    async def test_output_set_origin_and_legacy_records(self):
        item = self.items(1)[0]
        data = {'mode': 'files', 'items': [{'artifactId': item['file']['artifactId'], 'presentation': 'document'}]}
        explicit = native.final_text('BRAI_FILES:' + json.dumps(data), 'explicit-origin')
        explicit_paths = [json.loads(line.removeprefix('MEDIA:')) for line in explicit.splitlines()]
        self.assertTrue(native.explicit_output_set(explicit_paths))
        ordinary_file = self.file('ordinary-origin', '.jpg')
        ordinary = native.final_text('MEDIA:' + str(ordinary_file), 'ordinary-origin')
        ordinary_paths = [json.loads(line.removeprefix('MEDIA:')) for line in ordinary.splitlines()]
        self.assertFalse(native.explicit_output_set(ordinary_paths))
        backup = self.root / 'output-sets-backup.sqlite'
        with sqlite3.connect(self.store.root / 'files.sqlite') as source, sqlite3.connect(backup) as target:
            source.backup(target)
        with sqlite3.connect(backup) as restored:
            flags = [json.loads(row[0])['explicit'] for row in restored.execute('SELECT payload FROM output_sets')]
        self.assertEqual(sorted(flags), [False, True])
        with self.store.db() as db:
            row = db.execute('SELECT identity,payload FROM output_sets WHERE paths=?', (native.paths_key(ordinary_paths),)).fetchone()
            payload = json.loads(row['payload'])
            payload.pop('explicit')
            db.execute('UPDATE output_sets SET payload=? WHERE identity=?', (json.dumps(payload), row['identity']))
        self.assertTrue(native.explicit_output_set(ordinary_paths))

    async def test_explicit_and_ordinary_same_files_keep_separate_rules(self):
        path = self.file('same-origin', '.jpg')
        ordinary = native.final_text('MEDIA:' + str(path), 'same-turn')
        ordinary_paths = [json.loads(line.removeprefix('MEDIA:')) for line in ordinary.splitlines()]
        items, _ = native.output_items(ordinary_paths)
        data = {'mode': 'files', 'items': [{'artifactId': items[0]['file']['artifactId']}]}
        explicit = native.final_text('BRAI_FILES:' + json.dumps(data), 'same-turn')
        explicit_paths = [json.loads(line.removeprefix('MEDIA:')) for line in explicit.splitlines()]
        self.assertNotEqual(ordinary_paths, explicit_paths)
        self.assertFalse(native.explicit_output_set(ordinary_paths))
        self.assertTrue(native.explicit_output_set(explicit_paths))

    async def test_telegram_long_captions_topic_and_mixed_types(self):
        items = self.items(2)
        items[0]['caption'] = 'Я' * 5300
        items[1]['presentation'] = 'video'
        calls = []
        class Media:
            def __init__(self, media, caption=None, parse_mode=None):
                self.media, self.caption = media, caption
        class Bot:
            async def send_message(self, **kwargs):
                calls.append(('text', kwargs))
                return SimpleNamespace(message_id=len(calls))
            async def do_api_request(self, method, **kwargs):
                calls.append((method, kwargs['api_kwargs']))
                return {'message_id': len(calls)}
            async def send_media_group(self, **kwargs):
                calls.append(('album', kwargs))
                self.paths = [m.media.name for m in kwargs['media']]
                self.captions = [m.caption for m in kwargs['media']]
                self.bytes = [m.media.read() for m in kwargs['media']]
                return [SimpleNamespace(message_id=100), SimpleNamespace(message_id=101)]
        module = ModuleType('telegram')
        for name in ['Photo', 'Video', 'Audio', 'Document']:
            setattr(module, 'InputMedia' + name, Media)
        adapter = SimpleNamespace(_bot=Bot(), format_message=lambda value: value,
                                  _rich_message_payload=lambda value, **kwargs: {'markdown': value, **kwargs},
                                  truncate_message=lambda value, maximum, len_fn: list(native.text_chunks(value, maximum)))
        with self.store.materialize([i['file'] for i in items], 'tg') as values:
            prepared = [{**i, 'localPath': v['localPath']} for i, v in zip(items, values)]
            with patch.dict(sys.modules, {'telegram': module}):
                result = await native.telegram_sender(adapter, '123', {'thread_id': '77'}, 'album', prepared, False)
        self.assertEqual(result, [100, 101])
        self.assertEqual([c[0] for c in calls], ['sendRichMessage', 'album'])
        self.assertEqual(calls[0][1]['rich_message']['markdown'], 'Я' * 5300)
        self.assertTrue(all(c[1]['chat_id'] == 123 and c[1]['message_thread_id'] == 77 for c in calls))
        self.assertEqual(adapter._bot.captions, [None, '1'])
        self.assertEqual(adapter._bot.bytes, [b'fixture-0', b'fixture-1'])

    async def test_first_personal_reply_uses_verified_actor_and_sends_video_on_avatar_failure(self):
        from identity.avatar.profile_avatar import AvatarUnavailable
        audio = self.input / 'personal-speech.wav'
        with wave.open(str(audio), 'wb') as track:
            track.setparams((1, 2, 16000, 0, 'NONE', ''))
            track.writeframes(b'\0\0' * 8000)
        video = self.input / 'personal-reply.mp4'
        video.write_bytes(b'fixture MP4')
        output = self.store.resolve(str(video), ['personal-video-test'])
        actor = {'platform': 'telegram', 'chat': '456', 'sender': '456', 'thread': '7'}
        candidate = {'source': actor, 'mode': None, 'current': 'video_note'}
        avatar = self.store.work / 'fixture-avatar.json'
        token = native._reply_mode_candidate.set(candidate)
        try:
            text = f'Первый ответ\n[[audio_as_video_note]]\nMEDIA:{audio}'
            with patch.object(native, '_voice_experiment', return_value=True), \
                    patch('identity.avatar.profile_avatar.prepare_avatar', return_value=avatar) as prepare, \
                    patch('files.video_note.render_video_notes', return_value=[output]) as render:
                staged = native.final_text(text, 'personal-first')
                prepare.assert_called_once_with(self.store, '456')
                self.assertEqual(render.call_args.kwargs, {'single': True, 'avatar': avatar})
                self.assertIn('MEDIA:', staged)
            if subprocess.run(['/usr/bin/python3', '-B', '-c', 'import cv2, numpy'], capture_output=True).returncode:
                self.skipTest('Системный OpenCV рендерера отсутствует')
            voice_only = f'[[brai_voice_only_text]]Первый ответ[[/brai_voice_only_text]]\n[[audio_as_video_note]]\nMEDIA:{audio}'
            with patch.object(native, '_voice_experiment', return_value=True), \
                    patch('identity.avatar.profile_avatar.prepare_avatar', side_effect=AvatarUnavailable):
                staged = native.final_text(voice_only, 'personal-transient')
            self.assertNotIn(native._ATTACHMENT_FAILURE_NOTE, staged)
            path = next(json.loads(line.removeprefix('MEDIA:')) for line in staged.splitlines() if line.startswith('MEDIA:'))
            items, _ = native.output_items([path])
            self.assertEqual([item['presentation'] for item in items], ['video_note'])
            send = AsyncMock(return_value=SimpleNamespace(message_id=101, video_note=SimpleNamespace()))
            telegram = ModuleType('telegram')
            for name in ('InputMediaPhoto', 'InputMediaVideo', 'InputMediaAudio', 'InputMediaDocument'):
                setattr(telegram, name, object)
            with self.store.materialize([items[0]['file']], 'personal-transient-test') as values:
                with patch.dict(sys.modules, {'telegram': telegram}):
                    await native.telegram_sender(SimpleNamespace(_bot=SimpleNamespace(send_video_note=send)),
                                                 '456', {'thread_id': '7'}, 'single',
                                                 [{**items[0], 'localPath': values[0]['localPath']}], False)
            send.assert_awaited_once()
            self.assertEqual(send.call_args.kwargs['length'], 640)
        finally:
            native._reply_mode_candidate.reset(token)

    def test_manual_avatar_uses_only_admitted_attachment_and_requires_matching_confirmation(self):
        from identity.avatar.profile_avatar import (_write_choice, avatar_action, avatar_dialogue_action,
                                                    avatar_followup, build_portrait, confirm_avatar,
                                                    prepare_avatar, preview_avatar)
        asset = Path(native.__file__).resolve().parent.parent / 'identity' / 'avatar' / 'orange.png'
        image = self.input / 'portrait.png'
        image.write_bytes(asset.read_bytes())
        attachment = self.store.resolve(str(image), ['source-portrait'])
        landmarks = {'leftEye': [300, 270, 415, 355], 'rightEye': [585, 270, 700, 355],
                     'mouth': [425, 590, 575, 660]}
        portrait = {'png': base64.b64encode(image.read_bytes()).decode(), 'landmarks': landmarks}
        account = SimpleNamespace(platform='telegram', profile='', user_id='123',
                                  chat_id='456', thread_id='7', _brai_actor_id='456')
        test_agent = SimpleNamespace(session_id='personal-avatar', ephemeral_system_prompt='')
        delivered = {}
        def request(text, message_id, artifacts=(), reply_ids=None, viewed=()):
            account._brai_avatar_action = avatar_action(text, has_attachment=bool(artifacts) or reply_ids is not None)
            account._brai_replied_artifacts = (message_id, reply_ids) if reply_ids is not None else None
            event = SimpleNamespace(source=account)
            route = native.source_of(event)
            followup = avatar_followup(text)
            if not account._brai_avatar_action and followup:
                references = [delivered[value] for value in (viewed or reply_ids or ())]
                account._brai_avatar_action = avatar_dialogue_action(
                    self.store, '456', [route[name] for name in ('account', 'chat', 'thread')],
                    message_id, followup, references)
            inbound = (route, message_id, 'fixture-admission', artifacts) if artifacts else None
            token = native._prepared_inbound.set(inbound)
            try:
                with native.inbound_handoff(account, message_id), native.conversation(test_agent, text):
                    staged = native.final_text('Щас сделаю', message_id, final_output=True)
                    if account._brai_avatar_action:
                        prompt = test_agent.ephemeral_system_prompt
                        self.assertIn('input и finish Диалогов', prompt)
                        self.assertIn(json.dumps(native._public_partial_text(staged), ensure_ascii=False), prompt)
                        self.assertNotIn('MEDIA:artifact:', prompt)
                    return staged
            finally:
                native._prepared_inbound.reset(token)
        builder = Mock(spec=build_portrait, return_value=portrait)
        def preview(*args, **kwargs):
            return preview_avatar(*args, **kwargs, build=builder)
        def preview_id(output, request_id):
            path = next(json.loads(line.removeprefix('MEDIA:')) for line in output.splitlines() if line.startswith('MEDIA:'))
            items, _ = native.output_items([path])
            self.assertEqual([item['presentation'] for item in items], ['photo'])
            ident = items[0]['file']['artifactId']
            delivered[ident] = {'artifactId': ident, 'inputMessageId': request_id}
            return ident
        with patch.object(native, '_voice_experiment', return_value=True), \
                patch.object(native, 'commit_inbound'), patch('identity.avatar.profile_avatar.preview_avatar', side_effect=preview):
            attached = [{'artifactId': attachment['artifactId']}]
            output = request('Поставь эту фотографию на кружочки в стиле Акварель', '21', attached)
            self.assertIn('Подходит такой аватар или переделать?', output)
            self.assertNotIn('код', output)
            first_preview = preview_id(output, '21')
            self.assertIsNone(prepare_avatar(self.store, '456', build=Mock(return_value=None)))
            account.thread_id = '8'
            self.assertEqual(request('Да', '22', viewed=(first_preview,)), 'Щас сделаю')
            account.thread_id = '7'
            self.assertEqual(request('Да', '23'), 'Щас сделаю')
            revised = request('Переделай в стиле Пиксель-арт', '24', reply_ids=(first_preview,))
            second_preview = preview_id(revised, '24')
            self.assertNotEqual(first_preview, second_preview)
            self.assertEqual(request('Да', '25', viewed=(first_preview,)), 'Щас сделаю')
            delivered[first_preview]['avatarOffer'] = True
            self.assertIn('вариант уже сменился', request('Отмена', '25', reply_ids=(first_preview,)))
            delivered[second_preview]['inputMessageId'] = '25'
            self.assertEqual(request('Да', '26', viewed=(second_preview,)), 'Щас сделаю')
            delivered[second_preview]['inputMessageId'] = '24'
            self.assertIn('Аватар установлен', request('Да, ставь', '26', viewed=(second_preview,)))
            self.assertIn('Аватар установлен', request('Да, ставь', '26', viewed=(second_preview,)))
            builder.return_value = None
            rejected = request('Поставь это фото на кружочки', '27', attached)
            self.assertIn('рот был хорошо виден', rejected)
            self.assertNotIn('MEDIA:', rejected)
            unavailable = request('Сделай аватар для кружочков', '28', reply_ids=())
            self.assertIn('Не удалось открыть вложение', unavailable)
            builder.return_value = portrait
            output = request('Давай сделай аватарку для кругляшки', '29', reply_ids=(attachment['artifactId'],))
            self.assertIn('оставлю прежний аватар', request('Нет', '30', viewed=(preview_id(output, '29'),)))
        self.assertEqual(builder.call_count, 4)
        first, revision = builder.call_args_list[:2]
        self.assertEqual(first.args, revision.args)
        self.assertTrue(first.args[0].startswith('data:image/jpeg;base64,/9j/'))
        self.assertEqual(first.kwargs, {'manual': True, 'style': 'Акварель', 'variation': False})
        self.assertEqual(revision.kwargs, {'manual': True, 'style': 'Пиксель-арт', 'variation': True})
        restored = FileStore(self.root / 'restored-avatar', self.cache, self.store.owner, self.backend)
        records = list(self.store.root.glob('avatar-choice-*.json'))
        self.assertEqual(len(records), 1)
        shutil.copy2(records[0], restored.root / records[0].name)
        automatic = Mock(return_value=None)
        rendered = prepare_avatar(restored, '456', build=automatic)
        self.assertEqual(json.loads(rendered.read_text())['avatar'], portrait)
        automatic.assert_not_called()
        self.assertIsNone(prepare_avatar(restored, '123', build=automatic))
        self.assertNotEqual(second_preview, attachment['artifactId'])
        active = json.loads(records[0].read_text())['active']
        legacy = {name: active[name] for name in ('artifactId', 'landmarks', 'route', 'request', 'code')}
        _write_choice(restored, '456', None, legacy)
        self.assertTrue(confirm_avatar(restored, '456', legacy['route'], legacy['code']))
        self.assertEqual(prepare_avatar(restored, '456', build=automatic), rendered)

    def test_file_in_reply_is_available_only_in_the_selecting_turn(self):
        document = self.input / 'report.txt'
        document.write_text('Проверочный документ')
        attachment = self.store.resolve(str(document), ['report'])
        artifact_id = attachment['artifactId']
        source = SimpleNamespace(platform='telegram', profile='', user_id='2', chat_id='2', thread_id='',
                                 _brai_replied_artifacts=('11', (artifact_id,)))
        agent = SimpleNamespace(session_id='reply-files', ephemeral_system_prompt='')
        before = len(self.backend.calls)
        with native.inbound_handoff(source, '11'), native.conversation(agent, 'Прочитай этот документ'):
            self.assertIn('artifact:' + artifact_id, agent.ephemeral_system_prompt)
            self.assertIn('fetch_file', agent.ephemeral_system_prompt)
        with native.inbound_handoff(source, '12'), native.conversation(agent, 'Новый вопрос'):
            self.assertNotIn(artifact_id, agent.ephemeral_system_prompt)
        self.assertEqual(len(self.backend.calls), before)

    async def test_video_notes_keep_order_and_use_telegram_video_note(self):
        audio = self.input / 'speech.ogg'
        audio.write_bytes(b'OggS speech')
        outputs = []
        for index in range(2):
            path = self.input / f'part-{index}.mp4'
            path.write_bytes(f'video-{index}'.encode())
            outputs.append(self.store.resolve(str(path), ['video-test', index]))
        with patch('files.video_note.render_video_notes', return_value=outputs):
            response = native.final_text(f'Ответ\n[[audio_as_video_note]]\nMEDIA:{audio}', 'turn')
        self.assertNotIn('audio_as_video_note', response)
        paths = [json.loads(line.removeprefix('MEDIA:')) for line in response.splitlines() if line.startswith('MEDIA:')]
        items, mode = native.output_items(paths)
        self.assertEqual([item['presentation'] for item in items], ['video_note', 'video_note'])
        self.assertEqual(mode, 'files')
        calls = []

        class Bot:
            async def send_video_note(self, **kwargs):
                calls.append({**kwargs, 'bytes': kwargs['video_note'].read()})
                return SimpleNamespace(message_id=len(calls), video_note=SimpleNamespace())

        telegram = ModuleType('telegram')
        for name in ['Photo', 'Video', 'Audio', 'Document']:
            setattr(telegram, 'InputMedia' + name, object)
        adapter = SimpleNamespace(_bot=Bot())
        with self.store.materialize([item['file'] for item in items], 'video-test-send') as values:
            with patch.dict(sys.modules, {'telegram': telegram}), patch('files.video_note.validate_video_note_stream', new_callable=AsyncMock):
                for item, value in zip(items, values):
                    native.validate_telegram([item])
                    await native.telegram_sender(adapter, '123', {'thread_id': '77'}, 'single',
                                                 [{**item, 'localPath': value['localPath']}], False,
                                                 reply_to='99')
        self.assertEqual([call['bytes'] for call in calls], [b'video-0', b'video-1'])
        self.assertTrue(all(call['chat_id'] == 123 and call['message_thread_id'] == 77
                            and call['reply_to_message_id'] == 99 for call in calls))
        self.assertTrue(all('caption' not in call and 'parse_mode' not in call for call in calls))
        self.assertTrue(all(call['length'] == 640 for call in calls))

        async def unexpected_video(**kwargs):
            return SimpleNamespace(message_id=3, video=SimpleNamespace(), video_note=None)
        adapter._bot.send_video_note = unexpected_video
        with self.store.materialize([items[0]['file']], 'video-note-invalid-receipt') as values:
            with patch.dict(sys.modules, {'telegram': telegram}), patch('files.video_note.validate_video_note_stream', new_callable=AsyncMock):
                with self.assertRaisesRegex(FileError, 'VIDEO_NOTE_DELIVERY_UNCONFIRMED'):
                    await native.telegram_sender(adapter, '123', {}, 'single',
                        [{**items[0], 'localPath': values[0]['localPath']}], False)

    async def test_video_note_preflight_rejects_old_oversized_queued_file(self):
        from files.video_note import validate_video_note_stream
        for size in (640, 900):
            path = self.input / f'queued-{size}.mp4'
            subprocess.run(['/usr/bin/ffmpeg', '-v', 'error', '-f', 'lavfi', '-i',
                            f'color=black:s={size}x{size}:r=1', '-frames:v', '1',
                            '-c:v', 'libx264', '-movflags', '+faststart', str(path)], check=True)
            with path.open('rb') as stream:
                if size == 640:
                    await validate_video_note_stream(stream)
                else:
                    with self.assertRaisesRegex(FileError, 'VIDEO_NOTE_INVALID_OUTPUT'):
                        await validate_video_note_stream(stream)
                self.assertEqual(stream.tell(), 0)
        telegram = ModuleType('telegram')
        for name in ('InputMediaPhoto', 'InputMediaVideo', 'InputMediaAudio', 'InputMediaDocument'):
            setattr(telegram, name, SimpleNamespace)
        bot = SimpleNamespace(send_video_note=AsyncMock())
        with patch.dict(sys.modules, {'telegram': telegram}):
            with self.assertRaisesRegex(FileError, 'VIDEO_NOTE_INVALID_OUTPUT'):
                await native.telegram_sender(SimpleNamespace(_bot=bot), '123', {}, 'single',
                    [{'presentation': 'video_note', 'caption': '', 'localPath': str(self.input / 'queued-900.mp4')}], False)
        bot.send_video_note.assert_not_awaited()

    def test_video_note_failure_preserves_text_and_code_examples(self):
        audio = self.input / 'speech.ogg'
        audio.write_bytes(b'OggS speech')
        example = f'```\n[[audio_as_video_note]]\nMEDIA:{audio}\n```'
        with patch('files.video_note.render_video_notes', side_effect=FileError('VIDEO_NOTE_RENDER_FAILED')) as render:
            response = native.final_text(f'Ответ\n[[audio_as_video_note]]\nMEDIA:{audio}\n{example}', 'turn')
        render.assert_called_once()
        self.assertIn('Ответ', response)
        self.assertIn(example, response)
        self.assertIn('Не удалось приложить файлы', response)

    def test_video_note_marker_without_audio_is_not_shown_as_a_success(self):
        response = native.final_text('Ответ\n[[audio_as_video_note]]', 'turn')
        self.assertIn('Ответ', response)
        self.assertNotIn('audio_as_video_note', response)
        self.assertIn('Не удалось приложить файлы', response)

    def test_mixed_video_notes_preserve_original_attachment_order(self):
        first = self.input / 'first.ogg'
        second = self.input / 'second.ogg'
        video = self.input / 'note.mp4'
        first.write_bytes(b'OggS first')
        second.write_bytes(b'OggS second')
        video.write_bytes(b'video')
        artifact = self.store.resolve(str(video), ['test', 'note'])
        with patch('files.video_note.render_video_notes', return_value=[artifact]):
            response = native.final_text(f'MEDIA:{first}\n[[audio_as_video_note]]\nMEDIA:{second}', 'turn')
        paths = [json.loads(line.removeprefix('MEDIA:')) for line in response.splitlines() if line.startswith('MEDIA:')]
        items, _ = native.output_items(paths)
        self.assertEqual([item['presentation'] for item in items], ['voice', 'video_note'])
        self.assertEqual([item['file']['filename'] for item in items], ['first.ogg', 'note.mp4'])

    def test_default_personal_reply_requires_authenticated_success(self):
        source = SimpleNamespace(platform='telegram', chat_id='42', user_id='11', _brai_actor_id='42', thread_id='7')
        agent = SimpleNamespace(session_id='session', ephemeral_system_prompt='', platform='telegram')
        def finish(text, message='11', **fields):
            with native.inbound_handoff(source, message), native.conversation(agent, 'Вопрос'):
                out = native.final_text(text, 'op', final_output=True)
            return native.result_envelope(dict({'final_response': out, 'completed': True}, **fields), agent)
        with patch.dict(os.environ, {'BRAI_IDENTITY_MODE':'worker', 'BRAI_VOICE_REPLY_EXPERIMENT':'1'}), \
             patch('identity.instructions.system_context', return_value=''), \
             patch('identity.instructions.without_legacy_dialogues', side_effect=lambda value:value), \
             patch.object(native, 'commit_inbound'):
            event = SimpleNamespace(source=source, message_id='11')
            plan = finish('Ответ')['_brai_speech']
            self.assertEqual(plan['mode'], 'video_note')
            text = 'Планы на 14 марта, бюджет 2 800 ₽.'
            for mode in ('voice', 'video_note'):
                with patch('identity.synthesize.reply_audio', return_value='audio') as speak, \
                     patch.object(native, '_stage_final_text', return_value='media') as stage:
                    actual = native.automatic_speech(event, dict(plan, mode=mode), text, 'id')
                    self.assertEqual(actual, text + '\nmedia')
                    speak.assert_called_once()
                    self.assertEqual(speak.call_args.args[0],
                                     'Планы на четырнадцатое марта, бюджет две тысячи восемьсот рублей.')
                    self.assertIn('[[audio_as_' + mode + ']]', stage.call_args.args[0])
            self.assertEqual(finish('[[brai_reply_once:voice]] Ответ')['_brai_speech']['mode'], 'voice')
            self.assertNotIn('_brai_speech', finish('Ответ', message=None))
            for flags in ({'failed':True}, {'interrupted':True}, {'partial':True}, {'completed':False},
                          {'messages':[{'role':'assistant','tool_calls':[{'function':{'name':'text_to_speech'}}]}]}):
                self.assertNotIn('_brai_speech', finish('Ответ', **flags))
            self.assertNotIn('_brai_reply_mode', finish('[[brai_reply_mode:off]] Готово'))
            source._brai_reply_choice = ('11', 'off')
            off = finish('[[brai_reply_mode:off]] Готово')
            source._brai_reply_choice = None
            self.assertNotIn('_brai_speech', off)
            native.commit_reply_mode(off, event)
            self.assertNotIn('_brai_speech', finish('Ответ'))
            source.chat_id = source._brai_actor_id = '11'
            self.assertEqual(finish('Ответ')['_brai_speech']['mode'], 'video_note')
            with patch('identity.synthesize.reply_audio') as call:
                self.assertEqual(native.automatic_speech(event, plan, 'Ответ', 'id'), 'Ответ')
                call.assert_not_called()
            source.chat_id = '-7'
            self.assertNotIn('_brai_speech', finish('Ответ'))

    def test_russian_speech_keeps_amount_and_pronounces_names(self):
        from identity.synthesize import spoken_reply
        for space in (' ', '\u00a0', '\u202f', ''):
            self.assertEqual(spoken_reply(f'План ABC Infinity — 23 марта, 3{space}421 ₽.'),
                             'План эй би си инфинити — двадцать третье марта, три тысячи четыреста двадцать один рубль.')
        self.assertEqual(spoken_reply('До 14 мая, скидка 21%.'), 'До четырнадцатого мая, скидка двадцать один процент.')
        self.assertEqual(spoken_reply('В 12:05. Цена 11 ₽ или 22 ₽.'),
                         'В двенадцать ноль пять. Цена одиннадцать рублей или двадцать два рубля.')
        self.assertEqual(spoken_reply('Fitness Club, casual.'), 'фитнес клуб, кэжуал.')
        self.assertEqual(spoken_reply('DDX Galaxy, до 3 июля. В 13:00.'),
                         'ди ди икс галакси, до третьего июля. В тринадцать ровно.')
        self.assertEqual(spoken_reply('−5% и 1 011 ₽.'), 'минус пять процентов и одна тысяча одиннадцать рублей.')
        self.assertFalse(spoken_reply('ПИН 2 800.'))
        self.assertFalse(spoken_reply('123 456'))
        self.assertFalse(spoken_reply('123 456'))
        self.assertEqual(spoken_reply('До 12,3% и от 1,1%.'), 'До двенадцати целых трёх десятых процента и от одной целой одной десятой процента.')
        self.assertEqual(spoken_reply('От 1,01 ₽. Скидка 2,5%.'), 'От одного рубля одной копейки. Скидка две целых пять десятых процента.')
        self.assertEqual(spoken_reply('2 800,50 ₽ и 1 000,00 ₽.'),
                         'две тысячи восемьсот рублей пятьдесят копеек и одна тысяча рублей.')
        self.assertEqual(spoken_reply('100 $ и 10 €. Цена $21.'), 'сто долларов и десять евро. Цена двадцать один доллар.')
        self.assertEqual(spoken_reply('От 2 800 ₽ до 3 500 ₽.'),
                         'От двух тысяч восьмисот рублей до трёх тысяч пятисот рублей.')
        self.assertEqual(spoken_reply('14 января 2026 года.'), 'четырнадцатое января две тысячи двадцать шестого года.')

    def test_automatic_speech_preserves_public_words(self):
        from identity.synthesize import spoken_reply
        self.assertEqual(spoken_reply('**Готово!** Осталось 12 мест.'), 'Готово! Осталось двенадцать мест.')
        self.assertEqual(spoken_reply('Встреча отменена. ' + 'Дальше. '*300), 'Встреча отменена.')
        self.assertEqual(spoken_reply('Привет! Встреча перенесена на четверг. ' + 'Подтвердите. '*100),
                         'Встреча перенесена на четверг.')
        excerpt = spoken_reply('Нужно взять ' + 'чемодан, документы, тёплую одежду, '*40 + 'и деньги.')
        self.assertTrue(excerpt.startswith('Нужно взять чемодан, документы'))
        self.assertLessEqual(len(excerpt), 900)
        self.assertEqual(spoken_reply('Включил кружочки.'), 'Включил кружочки.')
        for text in ('Пароль 123', 'Код доступа', '/tmp/cache', '[[internal]]', 'token: пример',
                     'ПИН: 1234.', 'Для входа введите ПИН: 1234.', 'Данные для входа: 1234.',
                     'https://example.org', 'Мой ключ', 'ссылка на user@example.org', 'Пример `код`'):
            self.assertFalse(spoken_reply(text))

    def test_experiment_default_and_explicit_choice_keep_rollback_preference(self):
        route = {'platform': 'telegram', 'account': 'local', 'sender': 'sender', 'chat': 'chat', 'thread': 'topic'}
        self.store.set_reply_mode(route, 'voice')
        with patch.dict(os.environ, {'BRAI_IDENTITY_MODE': 'worker', 'BRAI_VOICE_REPLY_EXPERIMENT': '1'}):
            self.assertEqual(native._effective_reply_mode(route), 'voice')
            fresh = {**route, 'thread':'new'}
            self.assertEqual(native._effective_reply_mode(fresh), 'video_note')
            self.store.set_reply_mode(fresh, 'off')
            self.assertEqual(native._effective_reply_mode(fresh), 'off')
            self.store.set_reply_mode(route, 'off', experiment=True)
            self.assertEqual(native._effective_reply_mode(route), 'off')
        self.assertEqual(self.store.reply_mode(route), 'voice')

    def test_experiment_duration_limit_preserves_text_and_skips_render(self):
        candidate = {'source': {}, 'mode': None, 'current': 'off'}
        reset = native._reply_mode_candidate.set(candidate)
        try:
            for mode, marker, seconds in (('voice', 'audio_as_voice', 181),
                                          ('video_note', 'audio_as_video_note', 61)):
                with self.subTest(mode=mode):
                    candidate['current'] = mode
                    audio = self.input / ('too-long-' + mode + '.ogg')
                    subprocess.run(['/usr/bin/ffmpeg', '-v', 'error', '-f', 'lavfi', '-i',
                                    'anullsrc=sample_rate=8000:channel_layout=mono', '-t', str(seconds),
                                    '-c:a', 'libopus', str(audio)], check=True)
                    with patch.dict(os.environ, {'BRAI_IDENTITY_MODE': 'worker', 'BRAI_VOICE_REPLY_EXPERIMENT': '1'}):
                        response = native.final_text(
                            f'{native._VOICE_ONLY_OPEN}Полный ответ.{native._VOICE_ONLY_CLOSE}\n'
                            f'[[{marker}]]\nMEDIA:{audio}', 'turn')
                    self.assertIn('Полный ответ.', response)
                    self.assertNotIn('MEDIA:', response)
                    self.assertNotIn(marker, response)
                    self.assertNotIn(native._VOICE_ONLY_OPEN, response)
        finally:
            native._reply_mode_candidate.reset(reset)

    def test_voice_only_fallback_text_is_not_streamed(self):
        fragments = []
        stream = native._filtered_reply_stream(fragments.append)
        for char in f'Вступление {native._VOICE_ONLY_OPEN}Запасной текст{native._VOICE_ONLY_CLOSE} итог':
            stream(char)
        self.assertEqual(''.join(fragments), 'Вступление  итог')

    def test_experiment_keeps_an_ordinary_attachment_when_circle_render_fails(self):
        audio = self.input / 'speech.ogg'
        audio.write_bytes(b'OggS sample')
        document = self.input / 'notes.txt'
        document.write_text('Полный документ')
        context = native._reply_mode_candidate.set({'source': {}, 'mode': None, 'current': 'video_note'})
        try:
            with patch.dict(os.environ, {'BRAI_IDENTITY_MODE': 'worker', 'BRAI_VOICE_REPLY_EXPERIMENT': '1'}):
                with patch('files.video_note.render_video_notes', side_effect=FileError('VIDEO_NOTE_RENDER_FAILED')):
                    answer = native.final_text(f'Текст.\n[[audio_as_voice]]\nMEDIA:{audio}\nMEDIA:{document}', 'turn')
            output = native.result_envelope({'final_response': answer}, SimpleNamespace(platform='telegram'))
            self.assertIn('Текст.', answer)
            self.assertTrue(output['brai_attachment_preparation_failed'])
            self.assertEqual([row['file']['filename'] for row in output['fileSets'][0]['items']], ['notes.txt'])
            with patch.dict(os.environ, {'BRAI_IDENTITY_MODE': 'worker', 'BRAI_VOICE_REPLY_EXPERIMENT': '1'}):
                answer = native.final_text(
                    f'Текст.\n[[audio_as_voice]]\nMEDIA:{self.input / "missing.ogg"}\nMEDIA:{document}', 'turn')
            output = native.result_envelope({'final_response': answer}, SimpleNamespace(platform='telegram'))
            self.assertTrue(output['brai_attachment_preparation_failed'])
            self.assertEqual([row['file']['filename'] for row in output['fileSets'][0]['items']], ['notes.txt'])
        finally:
            native._reply_mode_candidate.reset(context)

    def test_failed_circle_keeps_other_file_after_final_response_is_copied(self):
        audio = self.input / 'speech.ogg'
        audio.write_bytes(b'OggS sample')
        document = self.input / 'notes.txt'
        document.write_text('Полный документ')
        outcome = {'previous': None, 'failed': False}
        agent = SimpleNamespace(platform='telegram', _brai_attachment_outcome=outcome)
        mode = native._reply_mode_candidate.set({'source': {}, 'mode': None, 'current': 'video_note'})
        token = native._attachment_outcome.set(outcome)
        try:
            with patch.dict(os.environ, {'BRAI_IDENTITY_MODE': 'worker', 'BRAI_VOICE_REPLY_EXPERIMENT': '1'}):
                with patch('files.video_note.render_video_notes', side_effect=FileError('VIDEO_NOTE_RENDER_FAILED')):
                    answer = native.final_text(f'Текст.\n[[audio_as_voice]]\nMEDIA:{audio}\nMEDIA:{document}',
                                               'turn', final_output=True)
            result = native.result_envelope({'final_response': str(answer)}, agent)
            self.assertTrue(result['brai_attachment_preparation_failed'])
            self.assertNotIn('Номер в журнале', result['final_response'])
            self.assertEqual([row['file']['filename'] for row in result['fileSets'][0]['items']], ['notes.txt'])
        finally:
            native._attachment_outcome.reset(token)
            native._reply_mode_candidate.reset(mode)

    def test_experiment_keeps_an_ordinary_attachment_when_audio_becomes_unavailable(self):
        document = self.input / 'notes.txt'
        document.write_text('Полный документ')
        backend_call = self.backend.call

        for mode, extension in (('voice', 'ogg'), ('voice', 'mp3'), ('voice', 'wav'), ('video_note', 'ogg')):
            with self.subTest(mode=mode, extension=extension):
                audio = self.input / ('speech-' + mode + '.' + extension)
                audio.write_bytes(b'sample')
                aid = self.store.publish(audio, ['test-speech', mode, extension])['artifactId']
                audio_reads = 0

                def read_once(method, args, **kwargs):
                    nonlocal audio_reads
                    if method == 'files.fetch' and args['artifactId'] == aid:
                        audio_reads += 1
                        if audio_reads > 1:
                            raise RuntimeError('owner/not-ready/unavailable')
                    return backend_call(method, args, **kwargs)

                token = native._reply_mode_candidate.set({'source': {}, 'mode': None, 'current': mode})
                try:
                    with patch.object(self.backend, 'call', side_effect=read_once), patch.dict(os.environ, {
                            'BRAI_IDENTITY_MODE': 'worker', 'BRAI_VOICE_REPLY_EXPERIMENT': '1'}):
                        answer = native.final_text(
                            f'Текст.\n[[audio_as_voice]]\nMEDIA:artifact:{aid}\nMEDIA:{document}', 'turn-' + mode)
                finally:
                    native._reply_mode_candidate.reset(token)
                result = native.result_envelope({'final_response': answer}, SimpleNamespace(platform='telegram'))
                self.assertIn('Текст.', answer)
                self.assertTrue(result['brai_attachment_preparation_failed'])
                self.assertEqual(audio_reads, 2)
                self.assertEqual([row['file']['filename'] for row in result['fileSets'][0]['items']], ['notes.txt'])
        with self.store.db() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM leases').fetchone()[0], 0)

    def test_long_video_note_preserves_every_audio_sample(self):
        from files.video_note import render_video_notes
        audio = self.input / 'long.wav'
        with wave.open(str(audio), 'wb') as stream:
            stream.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
            stream.writeframes(b'\x00\x40' * (40 * 16000) + b'\0\0' * 16000
                               + b'\x00\x40' * (20 * 16000))
        source = self.store.resolve(str(audio), ['test', 'long-audio'])
        original_run = subprocess.run
        part_frames = []

        def run(command, **kwargs):
            if command[0] == '/usr/bin/ffmpeg':
                return original_run(command, **kwargs)
            if command[0] == '/usr/bin/ffprobe':
                return SimpleNamespace(stdout=json.dumps({'format': {'duration': '59'}, 'streams': [
                    {'codec_type': 'video', 'codec_name': 'h264', 'width': 640, 'height': 640},
                    {'codec_type': 'audio', 'codec_name': 'aac'}]}).encode())
            with wave.open(command[3], 'rb') as stream:
                part_frames.append(stream.getnframes())
            Path(command[command.index('--output') + 1]).write_bytes(b'video')
            return SimpleNamespace(returncode=0)

        with patch('files.video_note.subprocess.run', side_effect=run):
            videos = render_video_notes(self.store, source, 'long-turn', python='synthetic-python')
        self.assertEqual(len(videos), 2)
        self.assertEqual(sum(part_frames), 61 * 16000)
        self.assertTrue(all(frames < 60 * 16000 for frames in part_frames))
        self.assertTrue(40 * 16000 <= part_frames[0] <= 41 * 16000)

    def test_video_note_rejects_an_invalid_render_before_publication(self):
        from files.video_note import render_video_notes
        audio = self.input / 'speech.ogg'
        audio.write_bytes(b'OggS speech')
        source = self.store.resolve(str(audio), ['test', 'audio'])
        initial_published = len(self.backend.remote)

        for duration, size in (('61', 640), ('5', 900)):
            def run(command, **kwargs):
                if command[0] == '/usr/bin/ffprobe':
                    return SimpleNamespace(stdout=json.dumps({'format': {'duration': duration}, 'streams': [
                        {'codec_type': 'video', 'codec_name': 'h264', 'width': size, 'height': size},
                        {'codec_type': 'audio', 'codec_name': 'aac'}]}).encode())
                Path(command[command.index('--output') + 1]).write_bytes(b'video')
                return SimpleNamespace(returncode=0)

            with self.subTest(duration=duration, size=size), patch('files.video_note._audio_parts', return_value=[audio]), patch('files.video_note.subprocess.run', side_effect=run):
                with self.assertRaisesRegex(FileError, 'VIDEO_NOTE_INVALID_OUTPUT'):
                    render_video_notes(self.store, source, 'turn', python='synthetic-python')
        self.assertEqual(len(self.backend.remote), initial_published)

    async def test_oversized_caption_is_sent_as_one_pdf_before_the_attachment(self):
        item = self.items(1)[0]
        item['caption'] = 'Полное описание. ' * 2500
        calls = []
        class Media:
            def __init__(self, media, caption=None, parse_mode=None):
                self.media, self.caption = media, caption
        class Bot:
            async def send_photo(self, **kwargs):
                calls.append(('photo', kwargs))
                return SimpleNamespace(message_id=2)
        async def send_document(chat, content, markup, metadata, identity):
            calls.append(('document', {'chat': chat, 'content': content, 'metadata': metadata, 'markup': markup}))
            return {'message_id': 1}
        telegram = ModuleType('telegram')
        for kind in ['Photo', 'Video', 'Audio', 'Document']:
            setattr(telegram, 'InputMedia' + kind, Media)
        adapter = SimpleNamespace(_bot=Bot(), format_message=lambda value: value,
                                  _rich_message_payload=lambda value, **kwargs: {'markdown': value},
                                  send_brai_long_document=send_document)
        with self.store.materialize([item['file']], 'tg-large-caption') as values:
            with patch.dict(sys.modules, {'telegram': telegram}):
                result = await native.telegram_sender(adapter, '123', {'thread_id': '77'}, 'single',
                    [{**item, 'localPath': values[0]['localPath']}], False)
        self.assertEqual(result, [2])
        self.assertEqual([name for name, _ in calls], ['document', 'photo'])
        self.assertEqual(calls[0][1]['content'], item['caption'])
        self.assertEqual(calls[0][1]['metadata']['thread_id'], '77')
        self.assertIsNone(calls[0][1]['markup'])

    async def test_caption_uses_telegram_formatter_and_does_not_fallback_to_raw_text(self):
        item = self.items(1)[0]
        item['caption'] = '**Вывод** [источник](https://example.org)'
        received = []
        class Media:
            def __init__(self, media, caption=None, parse_mode=None):
                self.media, self.caption = media, caption
        class Bot:
            async def send_photo(self, **kwargs):
                received.append(kwargs)
                return SimpleNamespace(message_id=1)
        telegram = ModuleType('telegram')
        for kind in ['Photo', 'Video', 'Audio', 'Document']:
            setattr(telegram, 'InputMedia' + kind, Media)
        adapter = SimpleNamespace(_bot=Bot(), format_message=lambda value: 'FORMATTED',
                                  truncate_message=lambda value, maximum, len_fn: [value])
        with self.store.materialize([item['file']], 'tg-format') as values:
            with patch.dict(sys.modules, {'telegram': telegram}):
                await native.telegram_sender(adapter, '123', {}, 'single',
                    [{**item, 'localPath': values[0]['localPath']}], False)
        self.assertEqual(received[0]['caption'], 'FORMATTED')
        self.assertEqual(received[0]['parse_mode'], 'MarkdownV2')

    async def test_parallel_outgoing_sets_keep_their_own_captions_and_copies(self):
        item = self.items(1)[0]
        def response(caption, turn):
            return native.final_text('BRAI_FILES:' + json.dumps({'mode': 'album', 'items': [
                {'artifactId': item['file']['artifactId'], 'caption': caption},
                {'artifactId': item['file']['artifactId'], 'caption': caption + ' 2'}]}), turn)
        first, second = response('первый', 'a'), response('второй', 'b')
        paths_a = [json.loads(line.removeprefix('MEDIA:')) for line in first.splitlines()]
        paths_b = [json.loads(line.removeprefix('MEDIA:')) for line in second.splitlines()]
        self.assertFalse(set(paths_a) & set(paths_b))
        a, _ = native.output_items(paths_a)
        b, _ = native.output_items(paths_b)
        self.assertEqual([item['caption'] for item in a], ['первый', 'первый 2'])
        self.assertEqual([item['caption'] for item in b], ['второй', 'второй 2'])
        native.release_set(a[0]['_setId'])
        self.assertTrue(all(Path(path).is_file() for path in paths_b))
        self.assertFalse(any(Path(path).exists() for path in paths_a))

    async def test_examples_are_not_file_operations(self):
        text = 'Пример: ' + chr(96) + 'MEDIA:/missing/file.pdf' + chr(96)
        text += '\n' + chr(96)*3 + '\nMEDIA:/missing/photo.jpg\n' + chr(96)*3
        self.assertEqual(native.final_text(text, 'examples'), text)
        self.assertEqual(self.backend.calls, [])

    async def test_intermediate_files_are_not_published(self):
        agent = SimpleNamespace(session_id='intermediate')
        with native.conversation(agent, 'text'):
            path = Path(agent._brai_workspace) / 'scratch.txt'
            path.write_text('temporary')
            args = native.before_tool('read_file', {'path': str(path)})
            self.assertEqual(args['path'], str(path))
            self.assertEqual(self.backend.calls, [])
        self.assertFalse(path.exists())

    async def test_unknown_publication_retains_bytes_and_reuses_exact_key(self):
        operation = 'uncertain'
        path = self.store.workspace(operation) / 'result.txt'
        path.write_text('recover me')
        original = self.backend.call
        first = [True]
        def lose(method, args, **kwargs):
            value = original(method, args, **kwargs)
            if method == 'files.publish' and first[0]:
                first[0] = False
                raise TimeoutError('lost after ready')
            return value
        self.backend.call = lose
        with self.assertRaisesRegex(FileError, 'ARTIFACTS_UNAVAILABLE'):
            self.store.publish(path, ['output', operation])
        self.store.cleanup(operation)
        self.assertTrue(path.is_file())
        self.store.resume_publications()
        publications = [args['requestId'] for method, args in self.backend.calls if method == 'files.publish']
        self.assertEqual(publications, [publications[0], publications[0]])
        self.assertEqual(len(self.backend.remote), 1)
        self.store.cleanup(operation)
        self.assertFalse(path.exists())

    async def test_worker_uses_the_parent_task_workspace(self):
        from concurrent.futures import ThreadPoolExecutor
        agent = SimpleNamespace(session_id='worker')
        with native.conversation(agent, 'text', task_id='worker-task'):
            with ThreadPoolExecutor(1) as pool:
                args = pool.submit(native.before_tool, 'terminal', {}, task_id='worker-task').result()
            self.assertEqual(args['workdir'], agent._brai_workspace)

    async def test_reference_checksum_is_checked_before_send(self):
        items = self.items(1)
        items[0]['file']['sha256'] = '0' * 64
        called = []
        async def sender(*args):
            called.append(args)
        with self.assertRaisesRegex(FileError, 'FILE_REFERENCE_MISMATCH'):
            await deliver(self.store, 'wrong-ref', items, sender)
        self.assertEqual(called, [])

    async def test_migration_excludes_service_files_and_verifies_restore(self):
        from files.migrate import inventory, migrate
        secret = self.input / '.env'
        secret.write_text('must stay local')
        service = self.input / 'skills'
        service.mkdir()
        (service / 'SKILL.md').write_text('service')
        material = self.file(99, '.txt')
        self.store.legacy_roots = (self.input,)
        manifest = inventory([self.input])
        self.assertEqual([item['path'] for item in manifest['items']], [str(material)])
        value = migrate(self.store, manifest, retire=True)
        self.assertEqual(value['filesVerified'], 1)
        self.assertFalse(material.exists())
        self.assertTrue(secret.exists())
        self.assertTrue((service / 'SKILL.md').exists())
        restored = self.store.resolve(material, 'legacy-path')
        self.assertEqual(Path(restored['localPath']).read_bytes(), b'fixture-99')

    async def test_migration_exclusions_are_relative_to_approved_root(self):
        from files.migrate import digest, inventory, migrate
        approved = self.input / '.codex' / 'project'
        approved.mkdir(parents=True)
        material = approved / 'material.txt'
        material.write_text('approved material')
        secret = approved / '.codex' / 'private.txt'
        secret.parent.mkdir()
        secret.write_text('secret')
        self.store.legacy_roots = (approved,)
        manifest = inventory([approved])
        self.assertEqual([item['path'] for item in manifest['items']], [str(material)])
        size, checksum = digest(secret)
        forged = {**manifest, 'items': [*manifest['items'],
                  {'path': str(secret), 'sizeBytes': size, 'sha256': checksum}]}
        with self.assertRaisesRegex(FileError, 'MIGRATION_FILE_INVALID'):
            migrate(self.store, forged)
        self.assertEqual(migrate(self.store, manifest)['filesVerified'], 1)
        self.assertTrue(secret.exists())

    async def test_migration_partial_failure_never_retires_sources(self):
        from files.migrate import inventory, migrate
        paths = [self.file(1, '.txt'), self.file(2, '.txt')]
        self.store.legacy_roots = (self.input,)
        manifest = inventory([self.input])
        original = self.backend.call
        def fail_second(method, args, **kwargs):
            if method == 'files.publish' and args['path'] == str(paths[1]):
                raise TimeoutError()
            return original(method, args, **kwargs)
        self.backend.call = fail_second
        with self.assertRaisesRegex(FileError, 'ARTIFACTS_UNAVAILABLE'):
            migrate(self.store, manifest, retire=True)
        self.assertTrue(all(path.is_file() for path in paths))

    async def test_file_error_notice_hides_internal_code_and_preserves_topic(self):
        """Отказ файла не превращается в техническую ошибку с советом reset."""
        from contextlib import nullcontext
        original, sent = [], []
        async def notify(event, error): original.append(error)
        async def send(chat_id, content, metadata=None):
            sent.append((chat_id, content, metadata))
            return SimpleNamespace(success=True, message_id="42")
        adapter = SimpleNamespace(platform="telegram", _notify_turn_error=notify, send=send,
            _media_delivery_scope=lambda source: nullcontext(),
            warning_text=lambda detail, brief, **kwargs: detail)
        event = SimpleNamespace(source=SimpleNamespace(platform="telegram", chat_id="123"), metadata={})
        base = ModuleType("gateway.platforms.base")
        base._thread_metadata_for_event = lambda event: {"thread_id": "77"}
        with patch.dict(sys.modules, {"gateway.platforms.base": base}):
            native.install_adapter(adapter)
            with self.assertLogs(native.__name__, level="WARNING") as logs:
                result = await adapter._notify_turn_error(event, FileError("FILE_SET_INCOMPATIBLE"))
            self.assertIn("FILE_SET_INCOMPATIBLE", " ".join(logs.output))
            self.assertEqual(result, {"thread_id": "77"})
            self.assertEqual(sent, [("123", "Не удалось отправить файл.", {"thread_id": "77"})])
            self.assertFalse(original)
            error = RuntimeError("other failure")
            await adapter._notify_turn_error(event, error)
            self.assertEqual(original, [error])

    async def test_webp_photo_geometry_and_converted_size(self):
        """Проверить реальную ширину кадра и размер сжатой копии."""
        photo = self.input / 'wide.webp'
        for width in (1280, 640):
            subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', f'color=s={width}x32',
                            '-frames:v', '1', '-c:v', 'libwebp', '-y', str(photo)], check=True)
            with photo.open('rb') as source:
                if width == 1280:
                    with self.assertRaisesRegex(FileError, 'FILE_SET_INCOMPATIBLE'):
                        await native._telegram_jpeg(source)
                else:
                    with patch.object(native, '_PHOTO_BYTES', photo.stat().st_size):
                        with self.assertRaisesRegex(FileError, 'CHANNEL_FILE_TOO_LARGE'):
                            await native._telegram_jpeg(source)

    async def test_webp_failure_in_second_batch_prevents_any_send(self):
        """Не отправлять первую десятку при повреждении или анимации в остатке."""
        items = self.items(10)
        base = SimpleNamespace(SendResult=SimpleNamespace)
        for name, data, code in [
            ('animated.webp', b'RIFF\x16\0\0\0WEBPVP8X\x0a\0\0\0\x02' + bytes(9), 'FILE_SET_INCOMPATIBLE'),
            ('broken.webp', b'RIFF\x10\0\0\0WEBPVP8 ' + bytes(8), 'PHOTO_CONVERSION_FAILED'),
        ]:
            path = self.input / name
            path.write_bytes(data)
            ref = self.store.checked(self.store.publish(path, name))
            with patch.dict(sys.modules, {'gateway.platforms.base': base}), patch.object(native, 'telegram_sender') as send:
                with self.assertRaisesRegex(FileError, code):
                    await native.send_set(SimpleNamespace(platform='telegram'), '42',
                        [*items, {'file': ref, 'presentation': 'photo'}], 'album', identity=name)
                send.assert_not_called()
            with self.store.db() as db:
                self.assertFalse(db.execute('SELECT 1 FROM deliveries').fetchone())
                self.assertFalse(db.execute('SELECT 1 FROM leases').fetchone())

    async def test_telegram_preflight_rejects_wrong_type_and_last_oversize(self):
        items = self.items(2)
        invalid = [items[0], {**items[1], 'presentation': 'audio'}]
        with self.assertRaisesRegex(FileError, 'FILE_SET_INCOMPATIBLE'):
            native.validate_telegram(invalid)
        items[1]['file']['sizeBytes'] = 11 * 1024**2
        with self.assertRaisesRegex(FileError, 'CHANNEL_FILE_TOO_LARGE'):
            native.validate_telegram(items)
        text = '😀' * 6000
        chunks = list(native.text_chunks(text, 4096))
        self.assertEqual(''.join(chunks), text)
        self.assertTrue(all(native.text_units(chunk) <= 4096 for chunk in chunks))

    async def test_api_accepts_artifact_references_and_rejects_direct_remote_bytes(self):
        item = self.items(1)[0]
        value = native.input_text([{'type': 'image_url', 'image_url': {'url': 'artifact:' + item['file']['artifactId']}}], 'api')
        self.assertTrue(value[0]['image_url']['url'].startswith('file://'))
        with self.assertRaisesRegex(FileError, 'ARTIFACT_REQUIRED'):
            native.input_text([{'type': 'image_url', 'image_url': {'url': 'https://example.test/raw.jpg'}}], 'api')


    async def test_background_terminal_scope_lives_until_process_completion(self):
        import subprocess
        agent = SimpleNamespace(session_id='background-terminal')
        process = None
        try:
            with native.conversation(agent, 'background'):
                path = Path(agent._brai_workspace)
                process = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'], cwd=path)
                native.after_tool('terminal', {'background': True}, json.dumps({'session_id': 'job', 'status': 'running'}))
            self.assertTrue(path.is_dir())
            process.terminate()
            process.wait(timeout=5)
            (path / 'result.txt').write_text('background output')
            with native.conversation(SimpleNamespace(session_id='collector'), 'collect'):
                native.after_tool('process', {'session_id': 'job'}, json.dumps({'exit_code': 0}))
                self.assertEqual((path / 'result.txt').read_text(), 'background output')
                result = native.final_text('MEDIA:' + str(path / 'result.txt'), 'collect')
                self.assertIn('MEDIA:', result)
            self.assertFalse(path.exists())
        finally:
            if process is not None and process.poll() is None:
                process.kill()
                process.wait(timeout=5)


    async def test_text_cleanup_cannot_delete_a_file_being_fetched(self):
        from concurrent.futures import ThreadPoolExecutor, TimeoutError
        import threading
        value = self.store.publish(self.file('download', '.ogg'), 'download')
        path = Path(value['localPath'])
        body = path.read_bytes()
        entered, release = threading.Event(), threading.Event()
        def fetching(method, args, **kwargs):
            self.assertEqual(method, 'files.fetch')
            staged = path.parent / '.download'
            path.unlink(missing_ok=True)
            staged.write_bytes(body)
            entered.set()
            if not release.wait(5):
                raise RuntimeError('test fetch was not released')
            staged.replace(path)
            return value
        with patch.object(self.backend, 'call', side_effect=fetching), ThreadPoolExecutor(max_workers=2) as pool:
            pending = pool.submit(self.store.fetch, value['artifactId'])
            self.assertTrue(entered.wait(5))
            cleanup = pool.submit(self.store.cleanup, 'unrelated-text')
            try:
                with self.assertRaises(TimeoutError):
                    cleanup.result(timeout=0.1)
            finally:
                release.set()
            self.assertEqual(pending.result(timeout=5)['artifactId'], value['artifactId'])
            cleanup.result(timeout=5)

    async def test_plain_text_never_needs_artifacts(self):
        event = self.event('plain')
        event.media_urls = []
        event.media_types = []
        event.text = 'ordinary text'
        with patch.object(self.store, 'call', side_effect=AssertionError('text must not call Artifacts')):
            self.assertTrue(await native.accept_event(event))
            agent = SimpleNamespace(session_id='plain-text')
            with native.conversation(agent, event.text) as text:
                self.assertEqual(text, 'ordinary text')
                self.assertEqual(native.final_text('ordinary reply', 'plain-text'), 'ordinary reply')
            native.release_event(event)

    async def test_plain_text_cleanup_does_not_wait_for_another_file_transfer(self):
        from concurrent.futures import ThreadPoolExecutor
        import threading
        event = self.event('text-during-download')
        event.media_urls = []
        event.media_types = []
        entered, release = threading.Event(), threading.Event()
        def transfer():
            with self.store.lock('cache'):
                entered.set()
                if not release.wait(5):
                    raise RuntimeError('test transfer was not released')
        def text_turn():
            with native.conversation(SimpleNamespace(session_id='text-only'), 'ordinary text') as text:
                self.assertEqual(text, 'ordinary text')
            native.release_event(event)
            return 'done'
        with ThreadPoolExecutor(max_workers=2) as pool:
            transfer_future = pool.submit(transfer)
            self.assertTrue(entered.wait(5))
            try:
                self.assertEqual(pool.submit(text_turn).result(timeout=2), 'done')
            finally:
                release.set()
            transfer_future.result(timeout=5)

    async def test_rejected_file_admission_releases_final_wait_without_publication(self):
        """Отказ native допуска снимает ожидание принятого файла без обращения к Artifacts."""
        event=self.event('rejected')
        turn=SimpleNamespace(started_ts=1)
        runner=SimpleNamespace(_is_user_authorized_for_source=lambda _:True,
            _session_key_for_source=lambda _:'session',_peek_session_state=lambda _:SimpleNamespace(turn=turn),
            _admit_bot_message_for_source=lambda _:False)
        ready=native.reserve_steer_input(runner,event)
        self.assertFalse(ready.is_set())
        self.assertFalse(await native.capture_authorized(SimpleNamespace(gateway_runner=runner),event))
        self.assertTrue(ready.is_set())
        self.assertEqual(self.backend.calls,[])

    async def test_recovered_files_do_not_merge_into_pending_user_text(self):
        seen, scheduled = [], []
        async def busy(event, session_key):
            seen.append(event)
        task = asyncio.get_running_loop().create_future()
        adapter = SimpleNamespace(_handle_message_while_active=busy, _session_tasks={'chat': task})
        native.install_adapter(adapter)
        recovered = self.event('restored')
        recovered.metadata = {'recovered': True}
        text = self.event('new-text')
        text.media_urls = []
        with patch.object(native, 'release_event') as release, patch.object(native, 'schedule_recovery', side_effect=scheduled.append):
            await adapter._handle_message_while_active(recovered, 'chat')
            await adapter._handle_message_while_active(recovered, 'chat')
            self.assertEqual(seen, [])
            self.assertEqual(release.call_count, 2)
            await adapter._handle_message_while_active(text, 'chat')
            self.assertEqual(seen, [text])
            task.set_result(None)
            await asyncio.sleep(0)
            self.assertEqual(scheduled, [adapter])

    async def test_recovery_file_error_does_not_notify_unrelated_text_chat(self):
        seen = []
        async def notify(event, error):
            seen.append((event, error))
            return {'thread': 'metadata'}
        adapter = SimpleNamespace(_notify_turn_error=notify)
        native.install_adapter(adapter)
        recovered = self.event('recovered')
        recovered.metadata = {'recovered': True}
        with self.assertLogs(native.logging.getLogger(native.__name__), level='WARNING'):
            self.assertIsNone(await adapter._notify_turn_error(recovered, FileError('ARTIFACTS_UNAVAILABLE')))
        self.assertEqual(seen, [])
        direct = self.event('direct')
        self.assertEqual(await adapter._notify_turn_error(direct, RuntimeError('other failure')), {'thread': 'metadata'})
        self.assertEqual(len(seen), 1)
        self.assertEqual(await adapter._notify_turn_error(recovered, RuntimeError('other failure')), {'thread': 'metadata'})
        self.assertEqual(len(seen), 2)

    async def test_publisher_markdown_keeps_unicode_labels_and_parentheses(self):
        path = self.input / 'картинка (выбор).png'
        path.write_bytes(b'image')
        value = self.store.publish(path, 'unicode')
        text = '![' + 'выбор ' + chr(92) + '[A' + chr(92) + ']' + '](<' + value['localPath'] + '>)'
        result = native.final_text(text, 'publisher-descriptor')
        self.assertTrue(result.startswith('MEDIA:'))
        items, _ = native.output_items([json.loads(result.removeprefix('MEDIA:'))])
        self.assertEqual(items[0]['caption'], 'выбор [A]')
        self.assertEqual(items[0]['file']['artifactId'], value['artifactId'])


if __name__ == '__main__':
    unittest.main()
