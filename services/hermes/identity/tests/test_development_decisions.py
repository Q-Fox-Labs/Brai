# ABOUTME: Проверяет маршрут решения Codex через синтетические Auth, Telegram и BB.
# ABOUTME: Проверяет сохранение квитанций между процессами без запуска настоящих тредов.
import asyncio
import json
import os
from pathlib import Path
import sqlite3
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from services.hermes.identity.broker import validate_params
from services.hermes.identity import development
from services.hermes.identity.development import DevelopmentGrants
from services.hermes.identity.development_decisions import DevelopmentDecisions
from services.hermes.identity.development_runner import CLAIM_PROMPT, DevelopmentRunner, Receipts, Target
from services.hermes.identity.ipc import RpcError


OWNER = {'uid': 501, 'userId': 'owner', 'profileId': 'profile', 'role': 'creator', 'generation': 8, 'telegramId': '51'}
THREAD = 'thr_development1'
REQUEST = {'project': 'brai', 'requestId': 'c' * 64, 'task': 'Проверить выбор варианта'}
ORIGIN = {'chatId': '51', 'telegramId': '51', 'threadId': 44, 'inputId': 'b' * 64}
PLAN = {'threadId': THREAD, 'interactionId': 'pint_review1', 'turnId': 'turn-1', 'kind': 'plan',
        'text': 'Обновить справку и проверить примеры.', 'choices': ['allow_once', 'deny'], 'requestHash': 'd' * 64}
QUESTION = {'threadId': THREAD, 'interactionId': 'pint_question1', 'turnId': 'turn-1', 'kind': 'user_question',
            'text': 'Какое имя нужно?', 'choices': ['answer'], 'requestHash': 'f' * 64,
            'questions': [{'id': 'name', 'prompt': 'Какое имя нужно?', 'required': True, 'multiSelect': False,
                           'allowFreeText': True, 'options': [{'value': 'first', 'label': 'Первое'},
                                                               {'value': 'second', 'label': 'Второе'}]}]}


class DevelopmentDecisionsTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        storage = tempfile.TemporaryDirectory()
        self.addCleanup(storage.cleanup)
        self.db = Path(storage.name) / 'grants.sqlite3'
        self.grants = DevelopmentGrants(self.db)
        self.addCleanup(self.grants.db.close)
        self.grant = self.grants.issue(OWNER['uid'], OWNER, OWNER['telegramId'], REQUEST)
        self.current = OWNER.copy()
        self.authorization_error = None
        self.pending = {'state': 'pending', 'interactions': [PLAN]}
        self.mutations = []
        self.reads = []
        self.result = {'state': 'accepted'}
        self.decisions = self.store(self.grants.db)
        self.decisions.stage(REQUEST['requestId'], ORIGIN)

    def store(self, connection):
        return DevelopmentDecisions(connection, self.authorize, self.runner)

    async def authorize(self, telegram_id, *, require_generation):
        self.assertEqual(telegram_id, OWNER['telegramId'])
        self.assertTrue(require_generation)
        if self.authorization_error is not None:
            raise self.authorization_error
        return self.current.copy()

    async def runner(self, request, authorize, *, operation, payload):
        self.assertEqual(request, self.grant)
        self.assertEqual(payload['threadId'], THREAD)
        await authorize()
        if operation == 'development.pending':
            self.reads.append(payload)
            return self.pending
        self.assertEqual(operation, 'development.resolve')
        self.mutations.append(payload)
        if isinstance(self.result, Exception):
            raise self.result
        return self.result

    def confirm(self):
        self.decisions.confirm(REQUEST['requestId'], THREAD)

    async def reserve(self, decisions=None):
        decisions = decisions or self.decisions
        items = (await decisions.notices())['notices']
        self.assertEqual(len(items), 1)
        self.assertEqual((items[0]['chatId'], items[0]['threadId']), ('51', 44))
        return items[0]

    async def deliver(self):
        notice = await self.reserve()
        self.assertEqual(await self.decisions.notice_check(notice['id']), {'allowed': True})
        self.assertEqual(self.decisions.notified(notice['id'], messageId='100'), {'ok': True})
        return notice

    async def answer(self, decisions=None, **override):
        args = {'telegramId': '51', 'chatId': '51', 'threadId': 44, 'messageId': '101',
                'replyTo': '100', 'text': 'Разрешить один раз', **override}
        validate_params('ingress.development-answer', args)
        return await (decisions or self.decisions).answer(**args)

    async def test_only_confirmed_thread_is_polled_and_completion_retires_watch(self):
        self.assertEqual(await self.decisions.notices(), {'notices': []})
        self.assertFalse(self.reads)
        with self.assertRaises(PermissionError):
            self.decisions.stage(REQUEST['requestId'], {**ORIGIN, 'threadId': 45})
        self.confirm()
        with self.assertRaises(PermissionError):
            self.decisions.confirm(REQUEST['requestId'], 'thr_other')
        await self.deliver()
        self.pending = {'state': 'finished'}
        self.assertEqual(await self.decisions.notices(), {'notices': []})
        self.assertEqual(len(self.reads), 2)
        self.assertEqual(await self.decisions.notices(), {'notices': []})
        self.assertEqual(len(self.reads), 2)
        self.assertIn('закрылся', (await self.answer())['text'])

    async def test_recover_unsent_reservation_and_deliver_only_once(self):
        self.confirm()
        old = await self.reserve()
        with sqlite3.connect(self.db) as restored:
            restored.row_factory = sqlite3.Row
            restarted = self.store(restored)
            first = await self.reserve(restarted)
            self.assertNotEqual(old['id'], first['id'])
            self.assertEqual(await self.decisions.notice_check(old['id']), {'allowed': False})
            self.assertEqual(restarted.notified(first['id'], deferred=True), {'ok': True})
            second = await self.reserve(restarted)
            self.assertEqual(await restarted.notice_check(first['id']), {'allowed': False})
            self.assertEqual(await restarted.notice_check(second['id']), {'allowed': True})
            self.assertEqual(await self.decisions.notice_check(second['id']), {'allowed': False})
            with self.assertRaises(ValueError):
                self.decisions.notified(second['id'], deferred=True)
            self.assertEqual(await restarted.notices(), {'notices': []})
            self.assertEqual(await self.answer(restarted), {'handled': False})
            self.assertEqual(restarted.notified(second['id'], messageId='100'), {'ok': True})
            self.assertEqual(self.decisions.notified(second['id'], messageId='100'), {'ok': True})
            with self.assertRaises(ValueError):
                self.decisions.notified(second['id'], messageId='102')
        restored.close()

    async def test_unconfirmed_bot_delivery_marker_only_reports_status(self):
        self.confirm()
        notice = await self.reserve()
        self.assertEqual(notice['text'].splitlines()[-1], f'Запрос Hermes {notice["id"]}')
        self.assertEqual(await self.answer(noticeId=notice['id']), {'handled': False})
        self.assertEqual(await self.decisions.notice_check(notice['id']), {'allowed': True})
        self.assertEqual(await self.answer(noticeId=notice['id'], threadId=45), {'handled': False})
        self.assertEqual(await self.answer(noticeId='a' * 32), {'handled': False})
        self.assertIn('Доставка вопроса не подтверждена', (await self.answer(noticeId=notice['id']))['text'])
        with sqlite3.connect(':memory:') as restored:
            self.grants.db.backup(restored)
            restored.row_factory = sqlite3.Row
            copy = self.store(restored)
            self.assertEqual(await copy.notices(), {'notices': []})
            self.assertIn('Доставка вопроса не подтверждена', (await self.answer(copy, noticeId=notice['id']))['text'])
        restored.close()
        self.assertFalse(self.mutations)
        self.assertEqual(await self.decisions.notices(), {'notices': []})
        self.decisions.notified(notice['id'], messageId='100')
        self.assertIn('принял', (await self.answer(noticeId=notice['id']))['text'])

    async def test_definite_telegram_rejection_consumes_dispatch_without_ack(self):
        self.confirm()
        notice = await self.reserve()
        with self.assertRaises(ValueError):
            self.decisions.notified(notice['id'], rejected=True)
        self.assertEqual(await self.decisions.notice_check(notice['id']), {'allowed': True})
        self.assertEqual(self.decisions.notified(notice['id'], rejected=True), {'ok': True})
        self.assertEqual(self.decisions.notified(notice['id'], rejected=True), {'ok': True})
        with self.assertRaises(ValueError):
            self.decisions.notified(notice['id'], messageId='100')
        self.assertEqual(await self.decisions.notices(), {'notices': []})
        self.assertEqual(await self.answer(noticeId=notice['id']), {'handled': False})
        self.assertFalse(self.mutations)

    async def test_auth_rechecked_before_display_and_before_submission(self):
        self.confirm()
        old = await self.reserve()
        self.authorization_error = PermissionError('Authorization temporarily unavailable')
        self.assertEqual(await self.decisions.notice_check(old['id']), {'allowed': False})
        self.assertEqual(await self.decisions.notices(), {'notices': []})
        self.assertEqual(len(self.reads), 1)
        self.authorization_error = None
        await self.deliver()
        for key, value in (('generation', 9), ('uid', 777), ('role', 'admin'), ('userId', 'other'),
                           ('profileId', 'other'), ('telegramId', '52')):
            self.current = {**OWNER, key: value}
            self.assertIn('права', (await self.answer())['text'])
        self.assertEqual(len(self.reads), 2)
        self.assertFalse(self.mutations)
        self.assertEqual(await self.decisions.notices(), {'notices': []})
        self.current = OWNER.copy()
        self.assertEqual(await self.decisions.notices(), {'notices': []})
        self.assertEqual(len(self.reads), 2)

    async def test_reroutes_only_exact_reply_and_explicit_operation(self):
        self.confirm()
        notice = await self.deliver()
        self.assertIn(PLAN['text'], notice['text'])
        for wrong in ({'telegramId': '52'}, {'chatId': '52'}, {'threadId': 55}, {'replyTo': '99'}, {'messageId': '100'}):
            self.assertEqual(await self.answer(**wrong), {'handled': False})
        self.assertIn('формате', (await self.answer(text='да'))['text'])
        self.assertFalse(self.mutations)
        self.assertIn('принял', (await self.answer())['text'])
        self.assertIn('принял', (await self.answer(messageId='102', text='Отклонить'))['text'])
        self.assertEqual(self.mutations, [{'threadId': THREAD, 'interactionId': PLAN['interactionId'],
                                          'requestHash': PLAN['requestHash'], 'decision': {'decision': 'allow_once'}}])

    async def test_changed_request_cannot_use_old_message(self):
        self.confirm()
        await self.deliver()
        self.pending['interactions'] = [{**PLAN, 'text': 'Изменить настройки.', 'requestHash': 'e' * 64}]
        self.assertIn('изменился', (await self.answer())['text'])
        self.assertFalse(self.mutations)
        self.assertIn('Изменить настройки', (await self.reserve())['text'])

    async def test_command_never_gets_a_telegram_resolution(self):
        self.confirm()
        self.pending['interactions'] = [{**PLAN, 'kind': 'command', 'text': 'private command details'}]
        notice = await self.deliver()
        self.assertIn('Откройте тред в BB', notice['text'])
        self.assertNotIn('private command details', notice['text'])
        self.assertIn('Откройте тред в BB', (await self.answer())['text'])
        self.assertFalse(self.mutations)

    async def test_structured_question_renders_once_and_uses_native_option_value(self):
        self.confirm()
        self.pending['interactions'] = [QUESTION]
        notice = await self.deliver()
        self.assertEqual(notice['text'].count(QUESTION['questions'][0]['prompt']), 1)
        self.assertIn('2) Второе', notice['text'])
        self.assertIn('принял', (await self.answer(text='Второе'))['text'])
        self.assertEqual(self.mutations[0]['decision'], {'kind': 'user_answer', 'answers': {'name': {'selected': ['second']}}})

    async def test_structured_question_accepts_number_and_ordinary_text(self):
        self.confirm()
        for index, (answer, expected) in enumerate((('2', {'selected': ['second']}),
                                                   ('Новое имя', {'selected': [], 'freeText': 'Новое имя'})), 1):
            view = {**QUESTION, 'interactionId': f'pint_mixed{index}'}
            self.pending['interactions'] = [view]
            notice = await self.reserve()
            await self.decisions.notice_check(notice['id'])
            sent = str(100 + 2 * index)
            self.decisions.notified(notice['id'], messageId=sent)
            result = await self.answer(messageId=str(int(sent) + 1), replyTo=sent, text=answer)
            self.assertIn('принял', result['text'])
            self.assertEqual(self.mutations[-1]['decision'], {'kind': 'user_answer', 'answers': {'name': expected}})

    async def test_numeric_answer_uses_option_number_even_if_another_label_matches(self):
        self.confirm()
        options = [{'value': 'first', 'label': '2'}, {'value': 'second', 'label': 'Второе'}]
        self.pending['interactions'] = [{**QUESTION, 'questions': [{**QUESTION['questions'][0], 'options': options}]}]
        await self.deliver()
        self.assertIn('принял', (await self.answer(text='2'))['text'])
        self.assertEqual(self.mutations[-1]['decision'], {'kind': 'user_answer', 'answers': {'name': {'selected': ['second']}}})

    async def test_long_question_is_referred_to_the_confirmed_thread_without_truncation(self):
        self.confirm()
        long_prompt = 'Уточните ' + '🗂' * 2100
        question = {**QUESTION['questions'][0], 'prompt': long_prompt}
        self.pending['interactions'] = [{**QUESTION, 'questions': [question]}]
        notice = await self.deliver()
        self.assertLessEqual(len(notice['text'].encode('utf-16-le')) // 2, 4096)
        self.assertIn(THREAD, notice['text'])
        self.assertNotIn('Уточните', notice['text'])
        self.assertIn('Откройте тред в BB', (await self.answer(text='2'))['text'])
        self.assertFalse(self.mutations)

    async def test_concurrent_answers_and_lost_mutation_reply_never_repeat(self):
        self.confirm()
        await self.deliver()
        entered, release = asyncio.Event(), asyncio.Event()

        async def slow_runner(request, authorize, *, operation, payload):
            if operation == 'development.resolve':
                await authorize()
                entered.set()
                await release.wait()
            return await self.runner(request, authorize, operation=operation, payload=payload)

        self.result = ConnectionError()
        self.decisions.runner = slow_runner
        first = asyncio.create_task(self.answer())
        await entered.wait()
        self.assertIn('пока нет', (await self.answer(messageId='102'))['text'])
        release.set()
        self.assertIn('не подтвердил', (await first)['text'])
        with sqlite3.connect(':memory:') as restored:
            self.grants.db.backup(restored)
            restored.row_factory = sqlite3.Row
            self.assertIn('не подтвердил', (await self.answer(self.store(restored), messageId='103'))['text'])
        restored.close()
        self.assertEqual(len(self.mutations), 1)

    async def test_old_runner_requires_a_new_human_reply_after_upgrade(self):
        self.confirm()
        await self.deliver()
        self.result = RpcError(-32601, 'Method not found')
        self.assertIn('временно недоступна', (await self.answer())['text'])
        self.assertEqual(len(self.mutations), 1)
        self.result = {'state': 'accepted'}
        self.assertIn('временно недоступна', (await self.answer())['text'])
        self.assertEqual(len(self.mutations), 1)
        self.assertIn('принял', (await self.answer(messageId='102'))['text'])
        self.assertEqual(len(self.mutations), 2)

    async def test_snapshot_restores_receipts_without_conversation_payload(self):
        self.confirm()
        self.pending['interactions'] = [QUESTION]
        await self.deliver()
        self.assertIn('принял', (await self.answer(text='Непубличный ответ пользователя'))['text'])
        with sqlite3.connect(':memory:') as backup:
            self.grants.db.backup(backup)
            backup.row_factory = sqlite3.Row
            dump = '\n'.join(backup.iterdump())
            self.assertNotIn(QUESTION['text'], dump)
            self.assertNotIn('Непубличный ответ пользователя', dump)
            self.assertIn('принял', (await self.answer(self.store(backup), messageId='102'))['text'])
        backup.close()
        self.assertEqual(len(self.mutations), 1)


class ConfirmedRunnerTests(unittest.IsolatedAsyncioTestCase):
    async def test_runner_rpc_rechecks_owner_at_dispatch_and_rejects_denial(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            receipts = Receipts(root / 'receipts.sqlite3')
            self.addCleanup(receipts.db.close)
            runner = DevelopmentRunner('/unused/bb', receipts, {'brai': Target('proj_test', 'host_test', root)})
            grant = {'project': 'brai', 'claimToken': 'e' * 64, 'requestId': REQUEST['requestId']}
            receipts.reserve(REQUEST['requestId'], runner._request_digest('brai', REQUEST['requestId'], grant['claimToken']))
            receipts.started(REQUEST['requestId'], THREAD)
            authorized = True
            decisions = []

            async def check_auth():
                if not authorized:
                    raise PermissionError('Authorization changed')

            async def watch(thread, *, authorize, **kwargs):
                self.assertEqual(thread, THREAD)
                await authorize()
                return {'state': 'pending', 'interactions': [PLAN]}

            async def apply(thread, interaction, digest, decision, *, authorize, **kwargs):
                self.assertEqual((thread, interaction, digest), (THREAD, PLAN['interactionId'], PLAN['requestHash']))
                await authorize()
                decisions.append(decision)
                return {'state': 'accepted', 'bbStatus': 'resolved'}

            runner._interaction_port = SimpleNamespace(watch=watch, resolve=apply)

            async def serve(reader, writer):
                await runner.connection(reader, writer, broker_uid=os.getuid())

            socket = root / 'runner.sock'
            server = await asyncio.start_unix_server(serve, path=str(socket))
            async with server:
                with patch.object(development, 'RUNNER_SOCKET', socket), \
                     patch.object(development, 'runner_installed', return_value=True), \
                     patch.object(development, 'peer_uid', return_value=0):
                    snapshot = await development.runner_interaction(grant, check_auth, operation='development.pending',
                                                                   payload={'threadId': THREAD})
                    self.assertEqual(snapshot['interactions'], [PLAN])
                    payload = {'threadId': THREAD, 'interactionId': PLAN['interactionId'],
                               'requestHash': PLAN['requestHash'], 'decision': {'decision': 'deny'}}
                    authorized = False
                    with self.assertRaises(PermissionError):
                        await development.runner_interaction(grant, check_auth, operation='development.resolve', payload=payload)
                    self.assertFalse(decisions)
                    authorized = True
                    result = await development.runner_interaction(grant, check_auth, operation='development.resolve', payload=payload)
                    self.assertEqual(result, {'state': 'accepted'})
            self.assertEqual(decisions, [{'decision': 'deny'}])

    async def test_runner_never_queries_or_mutates_without_exact_receipt(self):
        with tempfile.TemporaryDirectory() as directory:
            receipts = Receipts(Path(directory) / 'receipts.sqlite3')
            self.addCleanup(receipts.db.close)
            target = Target('proj_test', 'host_test', Path(directory))
            runner = DevelopmentRunner('/unused/bb', receipts, {'brai': target})
            runner._recheck = AsyncMock()
            runner._interaction_port = type('Port', (), {'watch': AsyncMock(return_value={'state': 'pending', 'interactions': [PLAN]}),
                                                        'resolve': AsyncMock(return_value={'state': 'accepted'})})()
            runner._bb = AsyncMock()
            req, token = REQUEST['requestId'], 'e' * 64
            with self.assertRaises(PermissionError):
                await runner._pending_interactions(None, 'brai', req, token, THREAD)
            receipts.reserve(req, runner._request_digest('brai', req, token))
            receipts.started(req, THREAD)
            with self.assertRaises(PermissionError):
                await runner._resolve_interaction(None, 'brai', req, token, 'thr_other', 'interaction', PLAN['requestHash'], {})
            runner._interaction_port.watch.assert_not_called()
            runner._interaction_port.resolve.assert_not_called()
            runner._bb.assert_not_called()
            self.assertEqual(await runner._pending_interactions(None, 'brai', req, token, THREAD),
                             {'state': 'pending', 'interactions': [PLAN]})
            kwargs = runner._interaction_port.watch.await_args.kwargs
            self.assertEqual(kwargs['expected_project_id'], target.project_id)
            self.assertTrue(kwargs['expected_prompt'] == CLAIM_PROMPT.format(claim_token=token))
            runner._interaction_port.watch.return_value = {'state': 'finished'}
            self.assertEqual(await runner._pending_interactions(None, 'brai', req, token, THREAD), {'state': 'finished'})
            runner._bb.assert_not_called()

    def test_openrpc_mentions_all_decision_methods(self):
        path = Path(__file__).resolve().parents[1] / 'broker.openrpc.json'
        methods = {method['name'] for method in json.loads(path.read_text())['methods']}
        self.assertTrue({'ingress.development-notices', 'ingress.development-notice-check',
                         'ingress.development-notified', 'ingress.development-answer'} <= methods)
        for invalid in ({'id': 'a' * 32}, {'id': 'a' * 32, 'deferred': True, 'messageId': '7'},
                        {'id': 'a' * 32, 'rejected': True, 'messageId': '7'}, {'id': 'a' * 32, 'rejected': False},
                        {'id': 'a' * 32, 'messageId': '07'}):
            with self.assertRaises(ValueError):
                validate_params('ingress.development-notified', invalid)
