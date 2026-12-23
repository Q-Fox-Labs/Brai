# ABOUTME: Проверяет точность Telegram payload и изоляцию журналов личных профилей.
# ABOUTME: Использует временные SQLite и управляемый Bot без сети и пользовательских данных.
from contextlib import closing
import asyncio
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
from types import SimpleNamespace as NS
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from identity.chat_journal import IdentityJournal

A = {'profileId': '11111111-1111-4111-8111-111111111111'}
B = {'profileId': '22222222-2222-4222-8222-222222222222'}
NOW = datetime(2026, 1, 1, tzinfo=timezone.utc)

def message(mid, text=None, **extra):
    return NS(chat=NS(id=123), message_id=mid, text=text, date=NOW, **extra)

class Bot:
    def __init__(self):
        self.next = []
    async def send_message(self, chat_id, text):
        result = self.next.pop(0)
        if isinstance(result, Exception):
            raise result
        return result
    async def send_media_group(self, chat_id, media):
        return self.next.pop(0)
    async def send_video_note(self, chat_id, video_note):
        return self.next.pop(0)
    async def edit_message_text(self, chat_id, message_id, text):
        return self.next.pop(0)
    async def edit_message_reply_markup(self, chat_id, message_id, reply_markup):
        return self.next.pop(0)
    async def do_api_request(self, endpoint, api_kwargs):
        return self.next.pop(0)
    async def delete_message(self, chat_id, message_id):
        return True

class JournalTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parents[4] / 'tmp')
        self.journal = IdentityJournal(Path(self.temp.name) / 'chats')
        self.bot = Bot()
        self.restore = self.journal.install(self.bot)
    def tearDown(self):
        self.journal.restore()
        self.temp.cleanup()
    def rows(self, profile=A):
        db = self.journal.database(profile)
        try:
            return [dict(row) for row in db.execute('SELECT * FROM messages ORDER BY id')]
        finally:
            db.close()

    async def test_topic_title_keeps_the_last_confirmed_name_without_changing_the_service_message(self):
        route = ('123', '56')
        with closing(self.journal.database({'profileId': '00000000-0000-0000-0000-000000000000'})) as db:
            self.assertIsNone(db.execute("SELECT 1 FROM sqlite_master WHERE name='chat_topics'").fetchone())
        self.journal.record_topic_title(A, route, 'Название при создании', at=0)
        edited = message(57, message_thread_id=56, forum_topic_edited=NS(name='Новое название'))
        self.journal.save(A, edited, 'in')
        self.journal.record_topic_title(A, route, 'Предыдущая правка', at=NOW.timestamp() - 1)
        self.journal.record_topic_title(A, route, 'Старая подпись', at=0)
        with closing(self.journal.database(A)) as db:
            self.assertEqual(db.execute('SELECT title FROM chat_topics').fetchone()[0], 'Новое название')
        self.assertEqual([(row['thread'], row['text']) for row in self.rows()], [('56', '')])

    async def test_retired_bot_history_keeps_original_writes_isolated(self):
        user = NS(full_name='Tester', username='tester')
        self.journal.incoming(A, message(7, 'Old bot'), NS(id=123), user)
        archived_id = str(7 - 2**53)
        db = self.journal.database(A)
        try:
            with db:
                # Recreate a journal already converted by the offline operator.
                db.execute('CREATE TABLE retired_telegram_bot (id INTEGER PRIMARY KEY CHECK(id=1), bot_id TEXT NOT NULL)')
                db.execute("INSERT INTO retired_telegram_bot VALUES(1,'10001')")
                db.execute("UPDATE messages SET telegram_id=? WHERE telegram_id='7'", (archived_id,))
                db.execute("INSERT INTO chat_pauses VALUES('123','',1,8,1,0,0)")
            self.assertIsNone(self.journal.presentation_generation(A, ('123', ''), 7))
            self.journal.incoming(A, message(7, 'New bot'), NS(id=123), user)
            self.assertEqual(tuple(db.execute('SELECT paused,generation,recovery_blocked,discard_through FROM chat_pauses').fetchone()),
                             (1, 8, 1, 0))
            self.assertEqual([(row['telegram_id'], row['text']) for row in self.rows()],
                             [(archived_id, 'Old bot'), ('7', 'New bot')])
            self.assertEqual(db.execute('SELECT bot_id FROM retired_telegram_bot WHERE id=1').fetchone()[0], '10001')
            self.assertEqual(db.execute('SELECT COUNT(*) FROM changes').fetchone()[0], 2)
        finally:
            db.close()

    async def test_actual_two_error_messages_replace_no_internal_model_text(self):
        texts = ['❌ HTTP 403: Error code: 403', '🔑 Подключение отклонено\n\nКод: auth\n  👩‍💻  ']
        self.bot.next = [message(i + 1, text) for i, text in enumerate(texts)]
        with self.journal.scope(A):
            for _ in texts:
                await self.bot.send_message(123, 'Your request was not processed.')
        self.assertEqual([row['text'] for row in self.rows()], texts)

    async def test_original_incoming_preserves_username_unicode_and_edits(self):
        user = NS(full_name='Имя 👩‍💻', username='actual_user')
        chat = NS(id=123)
        original = message(10, '  Строка\n**буквальные символы**  ')
        self.journal.incoming(A, original, chat, user)
        self.journal.incoming(A, original, chat, user)
        edited = message(10, '  правка  ', edit_date=NOW)
        self.journal.incoming(A, edited, chat, user)
        self.journal.incoming(A, original, chat, user)
        rows = self.rows()
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0]['text'], rows[0]['name'], rows[0]['username']),
                         ('  правка  ', 'Имя 👩‍💻', 'actual_user'))

    async def test_media_refs_remain_separate_from_exact_caption_and_survive_restart(self):
        files = [{'file': {'artifactId': str(i), 'filename': name, 'mimeType': mime}}
                 for i, name, mime in ((1, 'one.png', 'image/png'), (2, 'two.jpg', 'image/jpeg'))]
        entities = [{'type': 'italic', 'offset': 2, 'length': 7}]
        common = {'chat': {'id': 123, 'type': 'private'}, 'date': int(NOW.timestamp()), 'media_group_id': 'album'}
        self.bot.next = [[
            {**common, 'message_id': 21, 'caption': '  подпись  ', 'caption_entities': entities,
             'show_caption_above_media': True, 'photo': [{'file_id': 'photo-one', 'file_unique_id': 'one', 'width': 350, 'height': 240}]},
            {**common, 'message_id': 22, 'photo': [{'file_id': 'photo-two', 'file_unique_id': 'two', 'width': 230, 'height': 350}]},
        ]]
        with self.journal.scope(A, files):
            await self.bot.send_media_group(123, ['synthetic files'])
        other = IdentityJournal(self.journal.root)
        db = other.database(A)
        try:
            rows = db.execute('SELECT * FROM messages ORDER BY id').fetchall()
            self.assertEqual(rows[0]['text'], '  подпись  ')
            self.assertEqual(json.loads(rows[0]['presentation']),
                             {'entities': entities, 'mediaGroupId': 'album', 'captionAboveMedia': True})
            self.assertEqual(rows[1]['text'], '')
            self.assertEqual(json.loads(rows[1]['presentation']), {'mediaGroupId': 'album'})
            self.assertEqual([json.loads(row['attachments'])[0]['filename'] for row in rows], ['one.png', 'two.jpg'])
        finally:
            db.close()

    async def test_existing_journal_migrates_and_preserves_album_on_caption_edit(self):
        self.journal.save(A, message(15, 'Старое сообщение'), 'in')
        db = self.journal.database(A)
        try:
            db.execute('ALTER TABLE messages DROP COLUMN presentation')
        finally:
            db.close()
        entity = NS(to_dict=lambda: {'type': 'bold', 'offset': 2, 'length': 1})
        self.journal.save(A, message(16, caption='😀А', caption_entities=[entity], photo=True,
                                     media_group_id='received-album'), 'in')
        rows = self.rows()
        self.assertEqual(rows[0]['presentation'], '{}')
        self.assertEqual(json.loads(rows[1]['presentation'])['entities'], [entity.to_dict()])
        self.journal.save(A, message(16, caption='Правка', photo=True, edit_date=NOW), 'in')
        self.assertEqual(json.loads(self.rows()[1]['presentation']), {'mediaGroupId': 'received-album'})
        original = self.journal.database(A)
        restored = sqlite3.connect(Path(self.temp.name) / 'restored.sqlite3')
        try:
            original.backup(restored)
            self.assertEqual(restored.execute('PRAGMA integrity_check').fetchone(), ('ok',))
            self.assertEqual(restored.execute('SELECT text,presentation FROM messages ORDER BY id').fetchall(), [
                ('Старое сообщение', '{}'), ('Правка', '{"mediaGroupId":"received-album"}'),
            ])
        finally:
            restored.close()
            original.close()
        self.journal.delete(A, '123', '16')
        self.assertEqual(self.rows()[1]['presentation'], '{}')

    async def test_raw_receipt_keeps_visible_poll_and_buttons_without_callback_data(self):
        self.bot.next = [{
            'message_id': 17, 'chat': {'id': 123}, 'date': int(NOW.timestamp()),
            'poll': {'question': 'Где?', 'options': [{'text': 'Дома', 'voter_count': 3}],
                     'total_voter_count': 3, 'is_closed': True},
            'reply_to_message': {'message_id': 14},
            'reply_markup': {'inline_keyboard': [[{'text': 'Опрос', 'callback_data': 'internal'}]]},
        }]
        with self.journal.scope(A):
            await self.bot.do_api_request('sendPoll', {'chat_id': 123})
        metadata = json.loads(self.rows()[0]['presentation'])
        self.assertEqual(metadata['summary']['options'], [{'text': 'Дома', 'votes': 3}])
        self.assertEqual(metadata['buttons'], [[{'text': 'Опрос', 'url': None}]])
        self.assertEqual(metadata['replyToId'], '14')

    async def test_user_mention_keeps_only_its_public_link_target(self):
        entity = {'type': 'text_mention', 'offset': 0, 'length': 4, 'user': {'id': 987, 'first_name': 'Скрыто'}}
        self.journal.save(A, message(19, text='Имя!', entities=[entity]), 'in')
        saved = json.loads(self.rows()[0]['presentation'])
        self.assertEqual(saved['entities'], [{'type': 'text_mention', 'offset': 0, 'length': 4, 'userId': '987'}])

    async def test_keyboard_edit_does_not_consume_next_attachment(self):
        self.journal.save(A, message(17, photo=True,
                                     reply_markup={'inline_keyboard': [[{'text': 'Старая кнопка'}]]}), 'out')
        file = {'artifactId': 'next-photo', 'filename': 'next.jpg', 'mimeType': 'image/jpeg'}
        markup = {'inline_keyboard': [[{'text': 'Новая кнопка', 'url': 'https://example.org/'}]]}
        self.bot.next = [message(17, photo=True, reply_markup=markup, edit_date=NOW),
                         (message(18, photo=True),)]
        with self.journal.scope(A, [{'file': file}]):
            await self.bot.edit_message_reply_markup(123, 17, markup)
            await self.bot.send_media_group(123, ['next photo'])
        edited, sent = self.rows()
        self.assertEqual(json.loads(edited['presentation'])['buttons'], markup['inline_keyboard'])
        self.assertEqual(json.loads(edited['attachments']), [])
        self.assertEqual(json.loads(sent['attachments']), [file])

    async def test_reply_lookup_is_scoped_to_profile_chat_and_topic(self):
        files = [{'file': {'artifactId': 'a', 'filename': 'a.png', 'mimeType': 'image/png'}}]
        self.bot.next = [message(21, caption='Подпись', photo=True)]
        with self.journal.scope(A, files, thread='77', input_message_id='17'):
            await self.bot.send_media_group(123, ['synthetic file'])
        result = self.journal.replied_message(A, ('123', '77'), '21')
        self.assertEqual((result['text'], result['attachments'][0]['artifactId']), ('Подпись', 'a'))
        self.assertIsNone(self.journal.replied_message(A, ('123', '78'), '21'))
        self.assertIsNone(self.journal.replied_message(A, ('456', '77'), '21'))
        self.assertIsNone(self.journal.replied_message(B, ('123', '77'), '21'))
        self.assertEqual(self.journal.avatar_output_files(A, ('123', '77'), '22'),
                         [{'artifactId': 'a', 'inputMessageId': '17'}])
        self.assertEqual(self.journal.avatar_output_files(A, ('123', '78'), '22'), [])
        self.journal.save(A, message(22, text='Другой запрос', is_topic_message=True, message_thread_id=77), 'in')
        self.assertEqual(self.journal.avatar_output_files(A, ('123', '77'), '23'), [])
        self.assertEqual(self.journal.avatar_output_files(A, ('123', '77'), '23', selected='21'),
                         [{'artifactId': 'a', 'inputMessageId': '17'}])

    async def test_legacy_avatar_uses_its_delivery_prompt_and_ignores_a_resent_file(self):
        caption = 'Вот аватар. Чтобы использовать его в кружочках, напишите «Поставь аватар 1234abcd».'
        self.journal.save(A, message(20, text=caption), 'out')
        refs = [{'artifactId': 'a'}]
        self.journal.save(A, message(21, photo=True), 'out', refs=refs)
        self.assertEqual(self.journal.avatar_output_files(A, ('123', ''), '22'),
                         [{'artifactId': 'a', 'inputMessageId': None, 'legacyApprovalCode': '1234abcd'}])
        self.journal.save(A, message(22, photo=True), 'out', refs=refs)
        self.assertEqual(self.journal.avatar_output_files(A, ('123', ''), '23'),
                         [{'artifactId': 'a', 'inputMessageId': None}])

    async def test_video_note_keeps_its_type_and_artifact_reference(self):
        files = [{'file': {'artifactId': 'video-1', 'filename': 'note.mp4', 'mimeType': 'video/mp4'}}]
        self.bot.next = [message(23, video_note=True)]
        with self.journal.scope(A, files):
            await self.bot.send_video_note(123, 'synthetic video')
        row = self.rows()[0]
        self.assertEqual(row['kind'], 'video_note')
        self.assertEqual(json.loads(row['attachments'])[0]['artifactId'], 'video-1')

    async def test_failed_foreign_bot_and_other_profile_do_not_mix(self):
        self.bot.next = [RuntimeError('refused'), message(31, 'Профиль A'), message(31, 'Профиль B')]
        with self.journal.scope(A):
            with self.assertRaises(RuntimeError):
                await self.bot.send_message(123, 'failed')
            await self.bot.send_message(123, 'draft')
        with self.journal.scope(B):
            await self.bot.send_message(123, 'draft')
        foreign = Bot()
        foreign.next = [message(99, 'чужой бот')]
        with self.journal.scope(A):
            await foreign.send_message(123, 'draft')
        self.assertEqual([row['text'] for row in self.rows(A)], ['Профиль A'])
        self.assertEqual([row['text'] for row in self.rows(B)], ['Профиль B'])

    async def test_receipt_without_topic_keeps_the_authorized_original_topic(self):
        self.bot.next = [message(81, 'первый текст'), message(81, 'правка', edit_date=NOW)]
        with self.journal.scope(A, thread='77'):
            await self.bot.send_message(123, 'draft')
        with self.journal.scope(A):
            await self.bot.edit_message_text(123, 81, 'draft edit')
        self.assertEqual([(row['thread'], row['text']) for row in self.rows()], [('77', 'правка')])

    async def test_raw_rich_receipt_keeps_server_blocks_instead_of_request_markdown(self):
        rich = {'blocks': [{'type': 'paragraph', 'text': ['  Точный ', {'type': 'bold', 'text': 'ответ'}, '  ']}]}
        self.bot.next = [{'message_id': 61, 'chat': {'id': 123}, 'date': int(NOW.timestamp()), 'rich_message': rich}]
        with self.journal.scope(A):
            await self.bot.do_api_request('sendRichMessage', {'chat_id': 123, 'rich_message': {'markdown': 'внутренний запрос'}})
        row = self.rows()[0]
        self.assertEqual(json.loads(row['rich']), rich)
        self.assertEqual((row['text'], row['kind']), ('', 'rich'))

    async def test_reconnection_stops_observing_the_previous_bot(self):
        fresh = Bot()
        self.journal.install(fresh)
        self.bot.next = [message(71, 'старый Bot')]
        fresh.next = [message(72, 'новый Bot')]
        with self.journal.scope(A):
            await self.bot.send_message(123, 'draft')
            await fresh.send_message(123, 'draft')
        self.assertEqual([row['text'] for row in self.rows()], ['новый Bot'])

    async def test_delete_emits_tombstone_and_restore_removes_hook(self):
        self.bot.next = [message(41, 'удалить')]
        with self.journal.scope(A):
            await self.bot.send_message(123, 'draft')
            await self.bot.delete_message(123, 41)
        self.assertEqual((self.rows()[0]['deleted'], self.rows()[0]['text']), (1, ''))
        self.restore()
        self.bot.next = [message(42, 'после остановки')]
        with self.journal.scope(A):
            await self.bot.send_message(123, 'draft')
        self.assertEqual(len(self.rows()), 1)
