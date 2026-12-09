# ABOUTME: Проверяет журнал допуска Telegram и неизменные заявки Hermes в Приёме.
# ABOUTME: SQLite настоящая, Telegram, NATS и native IPC используют синтетические порты.
import os
import sqlite3
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace as NS
import unittest
from unittest.mock import AsyncMock, patch

from identity.chat_journal import IdentityJournal
from identity.intake_ingress import IntakeIngress, digest
from identity.ordinary_admission import Mirror
from identity.transport_inbox import TransportInbox
from identity.update_inbox import UpdateInbox


PROFILE = {'uid': 101, 'profileId': '11111111-1111-4111-8111-111111111111',
           'userId': '22222222-2222-4222-8222-222222222222', 'telegramId': '42',
           'authorTelegramId': '43', 'role': 'guest', 'generation': 7}
MESSAGE_ID = '33333333-3333-4333-8333-333333333333'


def update(ident, *, file=False, reply=False, edited=False):
    chat = {'type': 'private', 'id': 42}
    author = {'id': 42, 'first_name': 'Synthetic', 'is_bot': False}
    message = {'chat': chat, 'from': author, 'message_id': ident, 'date': 1700000000}
    if file:
        message.update(media_group_id='test-album', caption=f'Caption {ident}',
                       document={'file_id': f'fake-{ident}', 'file_unique_id': f'fixture-{ident}',
                                 'file_name': f'file-{ident}.txt', 'mime_type': 'text/plain'})
    else:
        message['text'] = 'A question'
    if reply:
        message['reply_to_message'] = {'message_id': 3}
    return NS(update_id=ident, effective_chat=NS(**chat), effective_user=NS(**author),
              effective_message=NS(**message), message=None if edited else NS(**message),
              to_dict=lambda: {'update_id': ident, 'message': message})


class IntakeIngressTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        journal = IdentityJournal(self.root / 'journal')
        self.profile = dict(PROFILE)
        self.resolve = AsyncMock(side_effect=lambda actor: {'state': 'known', 'profile': dict(self.profile)})
        with patch.dict(os.environ, {'BRAI_IDENTITY_INSTANCE': 'dev'}):
            self.mirror = Mirror(UpdateInbox(journal), self.resolve, transport=TransportInbox(journal))
        self.peer = NS(call=AsyncMock())
        self.egress = NS(outputs=AsyncMock(return_value=[]))
        self.bridge = NS(worker_uid=PROFILE['uid'], profile_id=PROFILE['profileId'], owner=PROFILE['userId'],
                         connect=AsyncMock(return_value=self.peer))
        self.resolver = NS(journal=journal, adapter=NS(_bot=NS(id=11)), mirror=self.mirror,
                           release_gate=NS(operation=None), _bridge=lambda profile: self.bridge,
                           intake_egress=self.egress, closed=False)
        self.intake = self.make_intake('active')
        self.ensure = AsyncMock(return_value={'allowed': True})
        self.published = AsyncMock(return_value={'stream': 'BRAI_INTAKE_INGRESS_V1', 'seq': 1, 'duplicate': False})

        async def call(method, params):
            if method == 'telegram.ensure':
                return await self.ensure(params)
            if method == 'publish':
                return await self.published(params['event'])
            raise AssertionError(method)

        self.call = call
        self.intake.call = call

    def make_intake(self, mode):
        intake = IntakeIngress(self.resolver, credentials_ref='synthetic-bot', mode=mode)
        self.mirror.intake = intake
        return intake

    async def capture(self, *updates):
        await self.mirror.capture(updates, 11)
        self.mirror.auto_inputs.update(f'11:{item.update_id}' for item in updates)

    def native_event(self, *updates, anchor=None):
        ids = [item.update_id for item in updates]
        anchor = anchor or ids[0]
        source = {'platform': 'telegram', 'chat_id': '42', 'user_id': '42', 'chat_type': 'dm'}
        paths, inputs = [], []
        for item in updates:
            if not item.to_dict()['message'].get('document'):
                continue
            path = self.root / f'prepared-{item.update_id}'
            path.write_text(f'synthetic from {item.update_id}', encoding='utf-8')
            paths.append(str(path))
            inputs.append({'itemId': f'{item.update_id}:0', 'path': str(path), 'caption': f'Caption {item.update_id}'})
        return NS(source=NS(chat_id='42', thread_id=None, to_dict=lambda: source),
                  message_id=str(anchor), message_type='document' if inputs else 'text', text='A question',
                  media_urls=paths, _brai_identity_inputs=inputs,
                  _brai_release_updates=ids,
                  _brai_release_binding=tuple(PROFILE[k] for k in ('uid', 'profileId', 'userId', 'telegramId',
                                                                 'authorTelegramId', 'role', 'generation')))

    def job(self, event):
        packet = '99fcffc3-dd1b-4384-a341-068260a4fc2e'
        return {'scenario': 'incoming.v1', 'packetId': packet, 'operationId': packet + '/hermes/0',
                'ownerId': PROFILE['userId'], 'event': event, 'prepared': None,
                'inboxRef': {'messageId': MESSAGE_ID}, 'priorResults': [],
                'context': {'ownerId': PROFILE['userId'], 'packetId': packet, 'sourceId': 'telegram',
                            'connectionId': 'test-connection', 'destination': {'transport': 'telegram',
                                'connectionId': 'test-connection', 'botId': '11', 'chatId': '42', 'threadId': None}},
                'provenance': {'packetId': packet, 'materialId': event['data']['materialId'],
                               'revision': event['data']['revision'], 'inputHash': digest(event)}}

    async def test_inbox_uses_original_telegram_text_and_worker_keeps_adapter_context(self):
        value = update(7)
        value.to_dict()['message']['text'] = '  Точная  формулировка\n'
        await self.capture(value)
        native = self.native_event(value)
        native.text = 'Текст с дополнительными сведениями для агента'
        await self.intake.route(native, self.bridge)
        event = self.published.await_args.args[0]
        self.assertEqual(event['data']['text'], '  Точная  формулировка\n')
        self.assertEqual(self.intake.store.saved_event(event['eventId'])[1]['fields']['text'], native.text)

    async def test_batch_preserves_each_source_text_including_repeats(self):
        first, second, third = update(11), update(12), update(13)
        for row, value in zip((first, second, third), ('Повтор', 'Повтор', 'Готово')):
            row.to_dict()['message']['text'] = value
        await self.capture(first, second, third)
        event = self.native_event(first, second, third)
        await self.intake.route(event, self.bridge)
        self.assertEqual(self.published.await_args.args[0]['data']['text'], 'Повтор\nПовтор\nГотово')

    async def test_offset_route_stays_bound_across_prepared_active_and_rollback(self):
        old, retained = update(7), update(8)
        self.make_intake('prepared')
        await self.capture(old)
        active = self.make_intake('active')
        active.call = self.call
        await self.capture(old, retained)
        self.assertFalse(await active.route(self.native_event(old), self.bridge))
        self.assertEqual(self.mirror.transport.intake_route('11', 7), 'legacy')
        self.assertEqual(self.mirror.transport.intake_route('11', 8), 'intake')
        rollback = self.make_intake('prepared')
        rollback.call = self.call
        self.assertTrue(await rollback.route(self.native_event(retained), self.bridge))
        event = self.published.await_args.args[0]
        self.assertEqual(event['data']['sourceRef']['phase'], 'guest')
        self.assertEqual(event['data']['sourceRef']['auth']['authorTelegramId'], '43')
        self.assertEqual(self.mirror.transport.observe('11', 8)['state'], 'handled')
        self.assertEqual(self.mirror.transport.pending()[0]['update_id'], '7')
        recent = update(9)
        await self.capture(recent)
        self.assertFalse(await rollback.route(self.native_event(recent), self.bridge))

    async def test_retry_freezes_lookup_before_first_publish_and_keeps_prepared_jobs(self):
        value = update(12, reply=True)
        await self.capture(value)
        address = {'botId': '11', 'chatId': '42', 'threadId': None, 'telegramMessageId': '3'}
        lookup = AsyncMock(return_value={'ownerId': PROFILE['userId'], 'channelId': 'channel',
                                          'direction': 'outgoing', 'messageId': MESSAGE_ID, 'telegram': address})
        async def call(method, params):
            if method == 'telegram.lookup':
                self.assertEqual(params, {'ownerId': PROFILE['userId'], 'telegram': address})
                return await lookup()
            return await self.call(method, params)
        self.intake.call = call
        self.published.side_effect = [ConnectionError('lost ack'), self.published.return_value]
        self.assertTrue(await self.intake.route(self.native_event(value), self.bridge))
        frozen = self.published.await_args.args[0]
        self.assertEqual(frozen['data']['replyToMessageId'], MESSAGE_ID)
        rollback = self.make_intake('prepared')
        rollback.call = call
        self.assertTrue(await rollback.route(self.native_event(value), self.bridge))
        lookup.assert_awaited_once()
        self.assertEqual(self.published.await_args.args[0], frozen)
        saved = self.job(frozen)
        accepted = await rollback.submit(**saved)
        self.assertEqual(accepted, await rollback.submit(**saved))
        with self.assertRaises(PermissionError):
            await rollback.submit(**{**saved, 'ownerId': 'another-owner'})
        self.assertEqual(accepted['receiptRef'], 'telegram-ingress/' + next(iter(
            rollback.store.pending_jobs()))[0]['workerBinding']['delivery_id'])

    async def test_late_album_revision_keeps_material_but_only_adds_new_attachment(self):
        first, second = update(20, file=True), update(21, file=True)
        await self.capture(first)
        await self.intake.route(self.native_event(first), self.bridge)
        first_event = self.published.await_args.args[0]
        await self.capture(second)
        await self.intake.route(self.native_event(first, second), self.bridge)
        second_event = self.published.await_args.args[0]
        self.assertEqual(first_event['data']['materialId'], second_event['data']['materialId'])
        self.assertEqual((first_event['data']['revision'], second_event['data']['revision']), (1, 2))
        self.assertEqual(second_event['data']['sourceRef']['telegramMessageIds'], ['21'])
        self.assertEqual(second_event['data']['text'], 'Caption 21')
        self.assertEqual([item['filename'] for item in second_event['data']['attachments']], ['file-21.txt'])
        self.assertTrue(self.intake.store.earlier_album_pending(second_event, require_jobs=True))
        opaque = second_event['data']['attachments'][0]['fileId']
        media = await self.intake.file_read(opaque, PROFILE['userId'], 0, 8192)
        self.assertTrue(media['eof'])
        from base64 import b64decode
        self.assertEqual(b64decode(media['chunk']), b'synthetic from 21')
        with self.assertRaises(PermissionError):
            await self.intake.file_read(opaque, 'another-owner', 0, 8192)
        self.profile['generation'] += 1
        with self.assertRaises(PermissionError):
            await self.intake.file_read(opaque, PROFILE['userId'], 0, 8192)
        await self.intake.route(self.native_event(first, second), self.bridge)
        self.assertEqual(self.published.await_count, 2)

    async def test_busy_album_worker_restarts_without_redispatching_first_fragment(self):
        from uuid import uuid4

        def album_job(event):
            job = self.job(event)
            packet = str(uuid4())
            job.update(packetId=packet, operationId=packet + '/hermes/0')
            job['context']['packetId'] = job['provenance']['packetId'] = packet
            prepared = [dict(file, position=index, artifactId=str(uuid4()))
                        for index, file in enumerate(event['data']['attachments'])]
            job['prepared'] = {'attachments': prepared}
            job['priorResults'] = [{'kind': 'understand', 'result': {
                'agentReady': True, 'provenance': job['provenance'], 'source': {'inboxRef': MESSAGE_ID},
                'coverage': [{'artifactId': file['artifactId'], 'position': file['position'], 'status': 'covered'}
                             for file in prepared], 'representations': [],
            }}]
            return job

        dispatched = []
        states = {}

        async def dispatch(job, _profile, _bridge, native):
            delivery = job['workerBinding']['delivery_id']
            files = IntakeIngress._job_files(job, native)
            dispatched.append([file['itemId'] for file in files])
            states[delivery] = 'accepted'

        async def peer_call(method, params):
            if method == 'dispatch.status':
                state = states.get(params['delivery_id'], 'not_received')
                return {'state': state, 'receipt': {'accepted': True}}
            self.assertEqual(method, 'outbox.flush')
            return {'sent': 0, 'unconfirmed': False}

        self.peer.call.side_effect = peer_call
        self.intake.peer = self.peer
        self.intake._dispatch = dispatch
        self.bridge.known_turns = {'busy'}
        all_parts = [update(100 + index, file=True) for index in range(11)]
        await self.capture(*all_parts[:10])
        await self.intake.route(self.native_event(*all_parts[:10]), self.bridge)
        first_event = self.published.await_args.args[0]
        first_job = album_job(first_event)
        first = await self.intake.submit(**first_job)
        await self.intake.pump()
        self.assertEqual(dispatched, [])
        self.bridge.known_turns.clear()
        await self.intake.pump()
        expected_first = [f'{100 + index}:0' for index in range(10)]
        self.assertEqual(dispatched, [expected_first])

        await self.capture(all_parts[-1])
        await self.intake.route(self.native_event(*all_parts), self.bridge)
        late_event = self.published.await_args.args[0]
        late_job = album_job(late_event)
        late = await self.intake.submit(**late_job)
        self.assertEqual(late_event['data']['sourceRef']['telegramMessageIds'], ['110'])
        await self.intake.pump()
        self.assertEqual(dispatched, [expected_first])

        recovered = self.make_intake('prepared')
        recovered.call, recovered.peer, recovered._dispatch = self.call, self.peer, dispatch
        self.assertEqual(await recovered.submit(**first_job), first)
        self.assertEqual(await recovered.submit(**late_job), late)
        await recovered.pump()
        self.assertEqual(dispatched, [expected_first])
        first_ids = [item['fileId'] for item in first_event['data']['attachments']]
        late_id = late_event['data']['attachments'][0]['fileId']
        states[first['receiptRef'].removeprefix('telegram-ingress/')] = 'completed'
        self.published.side_effect = [ConnectionError('lost result ack'), self.published.return_value]
        await recovered.pump()
        self.assertTrue(all((recovered.root / ident).is_file() for ident in first_ids))
        self.published.side_effect = None
        # A failed unlink is retried on the next pump even after the job itself was acknowledged.
        with patch('identity.intake_ingress_store.os.unlink', side_effect=OSError('synthetic busy file')):
            await recovered.pump()
        self.assertTrue(all(recovered.store.file(ident) for ident in first_ids))
        with patch.object(recovered.store, 'release_completed_files', side_effect=sqlite3.OperationalError('database is locked')):
            await recovered.pump()
        self.assertTrue(recovered.reconcile_files)
        recovered = self.make_intake('prepared')
        recovered.call, recovered.peer, recovered._dispatch = self.call, self.peer, dispatch
        await recovered.pump()
        self.assertTrue(all(not (recovered.root / ident).exists() and not recovered.store.file(ident)
                            for ident in first_ids))
        self.assertTrue((recovered.root / late_id).is_file())
        self.assertEqual(dispatched, [expected_first, ['110:0']])
        states[late['receiptRef'].removeprefix('telegram-ingress/')] = 'completed'
        await recovered.pump()
        await recovered.pump()
        self.assertEqual(dispatched, [expected_first, ['110:0']])
        self.assertEqual(recovered.store.pending_jobs(), [])

    async def test_completed_job_refers_only_to_confirmed_outputs_and_never_dispatches_again(self):
        value = update(31)
        await self.capture(value)
        await self.intake.route(self.native_event(value), self.bridge)
        event = self.published.await_args.args[0]
        await self.intake.submit(**self.job(event))
        self.intake._dispatch = AsyncMock()
        expected = [{'source': 'hermes', 'eventId': 'confirmed-output'}]
        self.egress.outputs.return_value = expected
        self.peer.call.side_effect = [{'state': 'not_received'}, {'state': 'completed', 'receipt': {'accepted': True}},
                                      {'sent': 0, 'unconfirmed': False}]
        self.intake.peer = self.peer
        await self.intake.pump()
        await self.intake.pump()
        await self.intake.pump()
        self.intake._dispatch.assert_awaited_once()
        result = self.published.await_args.args[0]
        self.assertEqual(result['source'], 'hermes_result')
        self.assertEqual(result['data']['result']['outputs'], expected)
        self.assertEqual(result['data']['outcome'], 'succeeded')
        self.assertEqual(self.intake.store.pending_jobs(), [])

    async def test_unknown_native_outcome_is_reported_without_dispatch_or_success(self):
        value = update(39)
        await self.capture(value)
        await self.intake.route(self.native_event(value), self.bridge)
        await self.intake.submit(**self.job(self.published.await_args.args[0]))
        self.intake._dispatch = AsyncMock()
        self.peer.call.return_value = {'state': 'dispatching'}
        self.intake.peer = self.peer
        await self.intake.pump()
        self.intake._dispatch.assert_not_awaited()
        self.egress.outputs.assert_not_awaited()
        result = self.published.await_args.args[0]['data']
        self.assertEqual(result['outcome'], 'unknown')
        self.assertEqual(result['result']['code'], 'NATIVE_OUTCOME_UNKNOWN')

    async def test_restore_pending_event_and_private_spool_from_consistent_owner_snapshot(self):
        from contextlib import closing
        import shutil
        import sqlite3

        value = update(44, file=True)
        await self.capture(value)
        self.published.side_effect = ConnectionError('not acknowledged')
        await self.intake.route(self.native_event(value), self.bridge)
        staged = self.published.await_args.args[0]
        self.assertIsNone(self.intake.store.saved_event(staged['eventId'])[2])

        target = self.root / 'restored'
        target.mkdir(mode=0o700)
        for directory in self.resolver.journal.root.iterdir():
            restored = target / directory.name
            restored.mkdir(mode=0o700)
            database = restored / 'telegram.sqlite3'
            with (closing(sqlite3.connect(directory / database.name)) as before,
                  closing(sqlite3.connect(database)) as after):
                before.backup(after)
            database.chmod(0o600)
            if (directory / 'intake-files').is_dir():
                shutil.copytree(directory / 'intake-files', restored / 'intake-files')

        journal = IdentityJournal(target)
        with patch.dict(os.environ, {'BRAI_IDENTITY_INSTANCE': 'dev'}):
            mirror = Mirror(UpdateInbox(journal), self.resolve, transport=TransportInbox(journal))
        resolver = NS(**{**vars(self.resolver), 'journal': journal, 'mirror': mirror})
        restored = IntakeIngress(resolver, credentials_ref='synthetic-bot', mode='prepared')
        restored.call = self.call
        restored.peer = self.peer
        self.published.side_effect = None
        await restored.pump()
        self.assertEqual(self.published.await_args.args[0], staged)
        self.assertEqual(restored.store.pending_events(), [])
        opaque = staged['data']['attachments'][0]['fileId']
        from base64 import b64decode
        blob = await restored.file_read(opaque, PROFILE['userId'], 0, 8192)
        self.assertEqual(b64decode(blob['chunk']), b'synthetic from 44')

    def test_understanding_passes_every_approved_representation_and_marks_only_transcript_inlined(self):
        artifact = ['44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555',
                    '66666666-6666-4666-8666-666666666666']
        files = [{'artifactId': aid} for aid in artifact]
        provenance = {'packetId': 'a packet', 'revision': 1}
        result = {'agentReady': True, 'provenance': provenance, 'source': {'inboxRef': MESSAGE_ID},
                  'coverage': [{'artifactId': aid, 'position': index, 'status': 'covered'} for index, aid in enumerate(artifact)],
                  'representations': [{'artifactId': aid, 'position': index, 'kind': kind, 'text': 'formed text ' + kind}
                                      for index, (aid, kind) in enumerate(zip(artifact, ('transcript', 'extracted_text', 'image_description')))]}
        job = {'inboxRef': {'messageId': MESSAGE_ID}, 'provenance': provenance,
               'priorResults': [{'kind': 'understand', 'result': result}]}
        text, flags = IntakeIngress._representations(job, files)
        self.assertEqual(flags, [True, False, False])
        self.assertEqual([item.splitlines()[-1] for item in text],
                         ['formed text transcript', 'formed text extracted_text', 'formed text image_description'])
        result['representations'][0]['artifactId'] = 'another artifact'
        with self.assertRaisesRegex(ValueError, 'Invalid Intake file representation'):
            IntakeIngress._representations(job, files)
