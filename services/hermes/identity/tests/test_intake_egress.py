# ABOUTME: Проверяет durable исходящие события и исполнение заданий Приёма через native Telegram.
# ABOUTME: Не вызывает NATS, Telegram, Auth или реальные профили.
import asyncio
from io import BytesIO
from copy import deepcopy
import sqlite3
from types import SimpleNamespace as NS
import unittest
from unittest.mock import AsyncMock, Mock, patch

from identity.intake_egress import IntakeEgress, _hash
from identity.intake_telegram import send_text
from identity.telegram_runtime import Resolver
from identity.reply_outbox import ReplyOutbox


OWNER = 'a7e86f11-77f9-4e5c-83eb-34da927e7caa'
BOT = '4000'
OUTPUT = 'a' * 64
FINGERPRINT = 'b' * 64
ROUTE = ('-10001', '456')
AUTH = {'userId': OWNER, 'profileId': 'profile', 'actorTelegramId': '321',
        'authorTelegramId': '543', 'role': 'user', 'generation': 2}
ADDRESS = {'botId': BOT, 'chatId': ROUTE[0], 'threadId': ROUTE[1]}
INPUT = {'packetId': 'input-packet', 'ownerId': OWNER, 'inboxRef': {'messageId': 'inbox-message'},
         'event': {'correlationId': 'correlation', 'data': {'conversationId': 'conversation',
                   'sourceRef': {**ADDRESS, 'auth': AUTH, 'chatGeneration': 5}}}}
BODY = {'profile': {'uid': 1234, 'userId': OWNER, 'profileId': 'profile', 'telegramId': '321',
                    'authorTelegramId': '543', 'role': 'user', 'generation': 2},
        'generation': 5, 'action': 'send', 'payload': {'chat_id': ROUTE[0], 'content': 'Готово',
                                                      'metadata': {'thread_id': ROUTE[1]}}}


class EgressTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:', isolation_level=None)
        self.addCleanup(self.db.close)
        self.outbound = []
        self.indexed = []
        self.resolver = NS(ledger=NS(db=self.db), intake_attachment_metadata=AsyncMock(return_value=[]),
                           deliver_intake=AsyncMock(side_effect=self.send))
        self.gateway = self.create_gateway()
        self.attempts = 0

    def create_gateway(self, active=True):
        return IntakeEgress(self.resolver, bot_id=BOT, credentials_ref='native-bot', output_source='hermes',
                            result_source='delivery_result', binding=AsyncMock(return_value=INPUT),
                            publish=self.publish, check_delivery=self.check, record_delivery=self.record_delivery, active=active)

    async def publish(self, event):
        self.outbound.append(deepcopy(event))

    async def record_delivery(self, request):
        self.indexed.append(deepcopy(request))
        return {key: value for key, value in request.items() if key != 'telegram'}

    async def check(self, request):
        self.assertEqual(request['ownerId'], OWNER)
        self.assertEqual(request['resolutionId'], 'resolution')
        self.assertEqual(request['destinationHash'], _hash({'transport': 'telegram', 'connectionId': 'connection', **ADDRESS}))
        return {**request, 'allowed': True, 'credentialsRef': 'native-bot'}

    async def send(self, body, destination, before_send, record_messages):
        self.assertEqual(body, BODY)
        self.assertEqual(destination, {'transport': 'telegram', 'connectionId': 'connection', **ADDRESS})
        await before_send()
        self.attempts += 1
        record_messages(['888'], complete=True)
        return {'success': True, 'message_id': '888'}

    def job(self, event, attempt=0):
        return {'packetId': 'output-packet', 'operationId': f'output-packet/deliver/{attempt}', 'ownerId': OWNER,
                'scenario': 'outgoing.v1', 'event': event, 'inboxRef': {'messageId': 'outgoing-inbox-row'}, 'context': {'ownerId': OWNER, 'packetId': 'output-packet',
                    'sourceId': 'hermes', 'connectionId': 'connection', 'resolutionId': 'resolution',
                    'destination': {'transport': 'telegram', 'connectionId': 'connection', **ADDRESS}},
                'provenance': {'packetId': 'output-packet', 'materialId': event['data']['materialId'],
                               'revision': event['data']['revision'], 'inputHash': _hash(event)}}

    async def stage_job(self):
        self.assertEqual((await self.gateway.stage(OUTPUT, 'input', BODY, ROUTE, FINGERPRINT))['error_kind'],
                         'intake_pending')
        self.assertEqual(self.outbound, [])
        refs = await self.gateway.outputs('input')
        self.assertEqual(refs, [{'source': 'hermes', 'eventId': self.outbound[0]['eventId']}])
        self.assertEqual(self.outbound[0]['data']['replyToMessageId'], 'inbox-message')
        self.assertEqual(self.outbound[0]['data']['sourceRef']['auth'], AUTH)
        self.assertEqual(self.attempts, 0)
        return self.job(self.outbound[0])

    async def test_job_persists_before_effect_and_returns_only_real_delivery_receipt(self):
        job = await self.stage_job()
        admission = await self.gateway.submit(**job)
        self.assertEqual(admission, await self.create_gateway().submit(**job))
        self.assertEqual(self.attempts, 0)
        await self.create_gateway().pump()
        result = self.outbound[-1]['data']
        self.assertEqual(result['outcome'], 'succeeded')
        self.assertEqual(result['result']['telegram'], {**ADDRESS, 'messageIds': ['888']})
        self.assertNotEqual(result['result']['receiptRef'], admission['receiptRef'])
        self.assertEqual(await self.gateway.stage(OUTPUT, 'input', BODY, ROUTE, FINGERPRINT),
                         {'success': True, 'message_id': '888'})
        await self.gateway.pump()
        self.assertEqual(self.attempts, 1)
        self.assertEqual(len(self.outbound), 2)

    async def test_lost_result_publish_reuses_event_and_telegram_receipt(self):
        job = await self.stage_job()
        await self.gateway.submit(**job)
        async def lost(event):
            await self.publish(event)
            raise TimeoutError('lost publish receipt')
        self.gateway.publish = lost
        await self.gateway.pump()
        await self.create_gateway().pump()
        self.assertEqual(self.attempts, 1)
        self.assertEqual(self.outbound[-1], self.outbound[-2])

    async def test_interrupted_telegram_attempt_stays_unknown_after_restart(self):
        job = await self.stage_job()
        await self.gateway.submit(**job)
        async def interrupted(body, destination, before_send, record_messages):
            await before_send()
            self.attempts += 1
            record_messages(['888'])
            raise asyncio.CancelledError
        self.resolver.deliver_intake.side_effect = interrupted
        with self.assertRaises(asyncio.CancelledError):
            await self.gateway.pump()
        self.resolver.deliver_intake.side_effect = self.send
        await self.create_gateway().pump()
        self.assertEqual(self.outbound[-1]['data']['outcome'], 'unknown')
        self.assertNotIn('telegram', self.outbound[-1]['data']['result'])
        self.assertEqual(self.outbound[-1]['data']['result']['knownMessageIds'], ['888'])
        self.assertEqual(self.attempts, 1)
        with self.assertRaises(PermissionError):
            await self.gateway.submit(**self.job(job['event'], attempt=1))

    async def test_restart_after_saved_bot_receipt_recovers_success_without_send(self):
        job = await self.stage_job()
        await self.gateway.submit(**job)
        async def interrupted(body, destination, before_send, record_messages):
            await self.send(body, destination, before_send, record_messages)
            raise asyncio.CancelledError
        self.resolver.deliver_intake.side_effect = interrupted
        with self.assertRaises(asyncio.CancelledError):
            await self.gateway.pump()
        self.resolver.deliver_intake.side_effect = self.send
        await self.create_gateway().pump()
        self.assertEqual(self.outbound[-1]['data']['outcome'], 'succeeded')
        self.assertEqual(self.attempts, 1)

    async def test_revoked_channel_and_forged_destination_can_never_attempt_telegram(self):
        job = await self.stage_job()
        forged = deepcopy(job)
        forged['context']['destination']['chatId'] = '99'
        with self.assertRaises(PermissionError):
            await self.gateway.submit(**forged)
        await self.gateway.submit(**job)
        self.gateway.check_delivery = AsyncMock(return_value={'allowed': False})
        await self.gateway.pump()
        self.assertEqual(self.attempts, 0)
        self.assertEqual(self.outbound[-1]['data']['outcome'], 'failed')

    async def test_prepared_switch_preserves_both_existing_output_owners(self):
        prepared = self.create_gateway(active=False)
        prepared.binding = AsyncMock(return_value=None)
        self.assertIsNone(await prepared.stage(OUTPUT, 'legacy', BODY, ROUTE, FINGERPRINT))
        job = await self.stage_job()
        await self.gateway.submit(**job)
        self.assertEqual((await prepared.stage(OUTPUT, 'input', BODY, ROUTE, FINGERPRINT))['error_kind'],
                         'intake_pending')
        await prepared.pump()
        self.assertEqual(self.attempts, 1)
        self.assertEqual(self.outbound[-1]['data']['outcome'], 'succeeded')
        self.assertIsNone(await prepared.stage('c' * 64, 'legacy', BODY, ROUTE, FINGERPRINT))
        self.assertEqual(self.indexed[-1]['messageId'], 'outgoing-inbox-row')

    async def test_inbox_failure_retries_index_and_never_resends_telegram(self):
        job = await self.stage_job()
        await self.gateway.submit(**job)
        self.gateway.record_delivery = AsyncMock(side_effect=TimeoutError('lost Inbox acknowledgement'))
        await self.gateway.pump()
        self.assertEqual(len(self.outbound), 1)
        self.assertEqual(self.attempts, 1)
        await self.create_gateway().pump()
        self.assertEqual(self.attempts, 1)
        self.assertEqual(self.outbound[-1]['data']['outcome'], 'succeeded')
        self.assertEqual(self.indexed[-1]['telegram'], {**ADDRESS, 'messageIds': ['888']})

    async def test_private_alias_preserves_actual_actor_and_stable_author(self):
        original = deepcopy(INPUT)
        original['event']['data']['sourceRef'].update(chatId='321', threadId=None)
        body = deepcopy(BODY)
        body['profile']['telegramId'] = '543'
        body['payload'].update(chat_id='321', metadata={})
        self.gateway.binding = AsyncMock(return_value=original)
        await self.gateway.stage(OUTPUT, 'input', body, ('321', ''), FINGERPRINT)
        await self.gateway.outputs('input')
        source = self.outbound[-1]['data']['sourceRef']
        self.assertEqual(source['chatId'], '321')
        self.assertEqual(source['auth'], AUTH)

    async def test_missing_input_scope_does_not_allow_legacy_send(self):
        self.gateway.binding = AsyncMock(return_value=None)
        with self.assertRaises(PermissionError):
            await self.gateway.stage(OUTPUT, 'input', BODY, ROUTE, FINGERPRINT)
        self.assertFalse(self.gateway.owns(OUTPUT))
        self.assertEqual(self.outbound, [])


class NativeTextTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.message = NS(chat_id=int(ROUTE[0]), message_thread_id=int(ROUTE[1]), message_id=43)
        self.adapter = NS(_bot=NS(send_message=AsyncMock(return_value=self.message),
                edit_message_text=AsyncMock(return_value=self.message), do_api_request=AsyncMock()),
            format_message=lambda content: content, _rich_message_payload=lambda content: {'markdown': content},
            _notification_kwargs=Mock(return_value={}), _link_preview_kwargs=Mock(return_value={}))
        self.check = AsyncMock()
        self.meta = {'thread_id': ROUTE[1]}

    async def test_text_and_edit_are_confirmed_by_exact_real_receipt(self):
        payload = {'chat_id': ROUTE[0], 'content': 'проверка', 'reply_to': '12'}
        self.assertEqual(await send_text(self.adapter, 'send', payload, self.meta, self.check), '43')
        self.adapter._bot.send_message.assert_awaited_once_with(chat_id=int(ROUTE[0]),
            message_thread_id=int(ROUTE[1]), reply_to_message_id=12, allow_sending_without_reply=False,
            text='проверка', parse_mode='MarkdownV2')
        self.assertEqual(await send_text(self.adapter, 'edit_message', {**payload, 'message_id': '43'},
                                         self.meta, self.check), '43')
        self.assertEqual(self.check.await_count, 2)

    async def test_rich_message_preserves_topic_and_raw_receipt(self):
        self.adapter._bot.do_api_request.return_value = {'chat': {'id': int(ROUTE[0])},
            'message_thread_id': int(ROUTE[1]), 'message_id': 43}
        payload = {'chat_id': ROUTE[0], 'content': 'а' * 4000, 'reply_to': '12'}
        self.assertEqual(await send_text(self.adapter, 'send', payload, self.meta, self.check), '43')
        method = self.adapter._bot.do_api_request
        self.assertEqual(method.await_args.args, ('sendRichMessage',))
        self.assertEqual(method.await_args.kwargs['api_kwargs']['reply_parameters'],
                         {'message_id': 12, 'allow_sending_without_reply': False})
        self.adapter._bot.send_message.assert_not_called()


class NativeFilesTest(unittest.IsolatedAsyncioTestCase):
    async def test_album_uses_owner_artifacts_and_persists_all_ids_after_long_caption(self):
        topic = ('-10001', '1')
        profile = BODY['profile']
        body = {'profile': profile, 'generation': 5, 'action': 'send_file_set', 'payload': {
            'chat_id': topic[0], 'metadata': {'thread_id': topic[1]}, 'reply_to': '12',
            'items': [{'artifact': {'artifact_id': 'photo'}, 'presentation': 'photo', 'caption': 'а' * 1100},
                      {'artifact': {'artifact_id': 'video'}, 'presentation': 'video', 'caption': ''}],
            'kind': 'album', 'fallback': False}}
        files = [(dict(mimeType='image/png', sizeBytes=3), BytesIO(b'png')),
                 (dict(mimeType='video/mp4', sizeBytes=3), BytesIO(b'mp4'))]
        adapter = NS(_bot=NS(id=int(BOT)), format_message=lambda value: value)
        resolver = Resolver(adapter)
        self.addCleanup(resolver.ledger.close)
        resolver.ledger.admit(profile, topic, {'thread_id': topic[1]}, '12')
        resolver._account = AsyncMock(return_value=profile)
        resolver._chat_generation = Mock(return_value=5)
        order = []

        async def permission(check):
            check()
            order.append('authorized')

        async def caption(adapter, action, payload, metadata, before):
            await before()
            order.append('caption')
            return '101'

        async def media(adapter, chat, metadata, kind, prepared, fallback, **options):
            self.assertTrue(options['strict'])
            self.assertEqual(chat, topic[0])
            self.assertEqual(metadata['thread_id'], topic[1])
            self.assertEqual([part['caption'] for part in prepared], ['', ''])
            self.assertEqual([part['readHandle'].read() for part in prepared], [b'png', b'mp4'])
            await options['before_send']()
            order.append('album')
            return ['102', '103']

        def record(ids, *, complete=False):
            order.append((ids, complete))

        with patch('identity.telegram_runtime.receive_artifact', AsyncMock(side_effect=files)) as opened,                 patch('identity.intake_telegram.send_text', side_effect=caption),                 patch('files.native.telegram_sender', side_effect=media):
            receipt = await resolver.deliver_intake(body, {'botId': BOT, 'chatId': topic[0], 'threadId': topic[1]},
                                                    permission, record)
        self.assertEqual([call.args[0] for call in opened.await_args_list],
                         [{'uid': profile['uid'], 'artifactId': 'photo'}, {'uid': profile['uid'], 'artifactId': 'video'}])
        self.assertTrue(all(handle.closed for _, handle in files))
        self.assertEqual(order, ['authorized', 'caption', (['101'], False), 'authorized', 'album', (['102', '103'], True)])
        self.assertEqual(receipt['message_id'], '103')
        self.assertEqual(receipt['continuation_message_ids'], ['101', '102'])


class DeliveryOwnerTest(unittest.IsolatedAsyncioTestCase):
    async def test_active_gateway_keeps_legacy_input_in_original_outbox(self):
        profile = BODY['profile']
        resolver = Resolver(NS())
        self.addCleanup(resolver.ledger.close)
        legacy = AsyncMock(return_value={'success': True, 'message_id': '700'})
        resolver.reply_outbox = ReplyOutbox(resolver.ledger.db, legacy)
        stage = AsyncMock(return_value={'success': False, 'retryable': True, 'error_kind': 'intake_pending'})
        resolver.intake_egress = NS(owns=Mock(return_value=False), stage=stage)
        route = Mock(return_value='legacy')
        resolver.mirror = NS(transport=NS(intake_route=route))
        resolver._input_delivery_body = AsyncMock(return_value=(BODY, {
            'auth': ('543', 'user', 2), 'source': {'bot_id': BOT, 'update_id': '718'},
            'grouped': True, 'route': ROUTE, 'metadata': BODY['payload']['metadata'],
            'values': BODY['payload'], 'anchor': '19'}))
        result = await resolver.durable_reply(profile, OWNER, 'send', BODY['payload'], OUTPUT, 'legacy-input')
        self.assertEqual(result, {'success': True, 'message_id': '700'})
        route.assert_called_once_with(BOT, '718')
        legacy.assert_awaited_once_with(BODY)
        stage.assert_not_awaited()
        route.return_value = 'intake'
        result = await resolver.durable_reply(profile, OWNER, 'send', BODY['payload'], 'f' * 64, 'intake-input')
        self.assertEqual(result['error_kind'], 'intake_pending')
        legacy.assert_awaited_once()
        stage.assert_awaited_once()
