# ABOUTME: Проверяет тракт выбранного файла от MCP до Telegram на локальных сокетах.
import asyncio
from contextlib import asynccontextmanager, redirect_stderr
from io import StringIO
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
from types import SimpleNamespace as NS
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from identity import artifact_read, broker, project_file_delivery as delivery, storage_project_file, telegram_runtime, tool_client
from identity.ipc import Peer
from identity.routes import RouteLedger


UID, CHAT, THREAD, MESSAGE = 10001, '123', '17', '55'
ROUTE = (CHAT, THREAD)
TURN, INPUT = 'fixture-turn', '5' * 64
DEV = '/etc/brai-dev/identity/registry.json'
ITEM = {'id': 'reports/diagram.bin', 'version': '9' * 64}
PAYLOAD = b'\x00\xfffixture\x10'


class SnapshotHelperTest(unittest.TestCase):
    def test_standalone_helper_accepts_only_fixed_instances(self):
        for instance in ('dev', 'release', '../other'):
            with self.subTest(instance=instance):
                parent, child = socket.socketpair(type=socket.SOCK_SEQPACKET)
                with parent, child:
                    result = subprocess.run(['/usr/bin/python3', '-I', '-B', storage_project_file.__file__, str(child.fileno())],
                        pass_fds=(child.fileno(),), env={'BRAI_IDENTITY_INSTANCE':instance},
                        input=b'{', capture_output=True, timeout=5)
                    child.close()
                    if instance == '../other':
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn(b'Unknown project storage instance', result.stderr)
                    else:
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertEqual(parent.recv(32), b'failed')


class ProjectFileDeliveryTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.read_socket, self.ingress_socket = root / 'broker.sock', root / 'ingress.sock'
        self.file = root / 'fixture.bin'
        self.file.write_bytes(PAYLOAD)
        self.config = {'registryPath': DEV, 'ingressUid': os.getuid(), 'controlConfigPath': '/fixture/control.json'}
        self.profile = {'uid': UID, 'userId': 'owner-a', 'profileId': 'profile-a', 'role': 'user',
                        'generation': 3, 'telegramId': CHAT}
        self.control = AsyncMock()
        self.control.call.return_value = {'role': 'user', 'tools': [], 'generation': 3}
        self.broker = broker.Broker(self.config, self.control)
        self.broker.authorize = AsyncMock(side_effect=lambda _uid, **_kwargs: dict(self.profile))
        self.broker.resolve = AsyncMock(side_effect=lambda _telegram, **_kwargs: dict(self.profile))
        self.broker.turns[UID] = {'turnId': TURN, 'inputId': INPUT, 'threadId': int(THREAD),
            'privateChat': True, 'messageId': MESSAGE, 'telegramId': CHAT, 'chatId': CHAT,
            'storageText': 'Пришли diagram.bin', 'storageBinding': ('owner-a', 'profile-a', 'user', 3)}

        self.bot = NS(send_document=AsyncMock(side_effect=self.send_document))
        self.resolver = telegram_runtime.Resolver(NS(_bot=self.bot), ledger=RouteLedger(root / 'routes.sqlite3'))
        self.addCleanup(self.resolver.ledger.close)
        self.resolver.turns[UID] = {'id': TURN, 'inputId': INPUT, 'messageId': MESSAGE, 'route': ROUTE,
                                    'metadata': {'message_thread_id': int(THREAD)}, 'chatGeneration': 0}
        self.resolver.ledger.admit(self.profile, ROUTE, {}, MESSAGE)
        self.file_metadata = []
        self.sent = []

        telegram = NS(InputMediaPhoto=NS, InputMediaVideo=NS, InputMediaAudio=NS, InputMediaDocument=NS)
        self.start_patch(patch.dict(sys.modules, telegram=telegram))
        self.start_patch(patch.dict(os.environ, BRAI_IDENTITY_BROKER=str(self.read_socket)))
        self.start_patch(patch.object(artifact_read, 'peer_uid', return_value=0))
        self.start_patch(patch.object(broker, 'project_file_read_enabled', return_value=True))
        self.start_patch(patch.object(broker.project_ports, 'allowed',
                                      side_effect=lambda _config, _role, name: name == 'personal_project'))
        self.start_patch(patch.object(delivery, 'open_selected', self.open_selected))
        self.start_patch(patch.object(delivery, 'ingress_path', return_value=str(self.ingress_socket)))
        self.start_patch(patch.object(telegram_runtime, 'broker_call', self.ingress_broker))

        async def read_port(reader, writer):
            try:
                await broker.artifact_response(self.broker, self.config['ingressUid'],
                                               json.loads(await reader.readline()), writer)
            finally:
                writer.close()
                await writer.wait_closed()

        async def send_port(reader, writer):
            await Peer(reader, writer, {delivery.PORT: self.resolver.send_project_file}).run()

        for socket, accept in ((self.read_socket, read_port), (self.ingress_socket, send_port)):
            server = await asyncio.start_unix_server(accept, socket)
            self.addAsyncCleanup(server.wait_closed)
            self.addAsyncCleanup(server.close)

    def start_patch(self, operation):
        self.addCleanup(operation.stop)
        return operation.start()

    @asynccontextmanager
    async def open_selected(self, _broker, uid, profile, item):
        self.assertEqual((uid, profile['userId'], item), (UID, 'owner-a', ITEM))
        with self.file.open('rb') as stream:
            self.file_metadata.append(stream)
            yield stream.fileno(), {'filename': 'diagram.bin', 'sizeBytes': self.file.stat().st_size,
                                    'version': item['version']}

    async def ingress_broker(self, method, params, **_options):
        if method == 'identity.resolve':
            self.assertEqual(params, {'telegramId': CHAT})
            return dict(self.profile)
        self.assertEqual(method, 'ingress.status')
        self.assertEqual(params, {'uid': UID, 'turnId': TURN, 'inputId': INPUT})
        return {}

    async def send_document(self, **params):
        document = params.pop('document')
        self.sent.append((document.name, document.read(), dict(params), document))
        return NS(chat_id=int(CHAT), message_thread_id=int(THREAD), message_id=777)

    async def rpc(self, params=None):
        frame = {'jsonrpc': '2.0', 'id': 'fixture', 'method': delivery.DELIVERY_METHOD,
                 'params': ITEM if params is None else params}
        with redirect_stderr(StringIO()):
            return await broker.rpc_request(self.broker, UID, frame)

    async def test_alias_uses_the_stable_owner_for_the_ledger_and_current_chat_for_delivery(self):
        self.profile['authorTelegramId'] = '456'
        self.resolver.ledger.admit(self.profile, ROUTE, {}, MESSAGE)
        self.assertEqual((await self.rpc())['result']['status'], 'sent')
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(str(self.sent[0][2]['chat_id']), CHAT)
        self.assertTrue(self.resolver.ledger.owns(self.profile, ROUTE, '777', outgoing=True))

    async def test_verified_file_delivered_once_as_reply_in_exact_private_topic(self):
        expected = {'status': 'sent', 'filename': 'diagram.bin', 'sizeBytes': len(PAYLOAD),
                    'mimeType': 'application/octet-stream', 'version': ITEM['version'], 'messageId': '777'}
        self.assertEqual((await self.rpc())['result'], expected)
        self.assertEqual((await self.rpc())['result'], expected)
        [(filename, data, params, source)] = self.sent
        self.assertEqual((filename, data), ('diagram.bin', PAYLOAD))
        self.assertEqual(params, {'chat_id': 123, 'message_thread_id': 17, 'reply_to_message_id': 55,
                                  'allow_sending_without_reply': False, 'caption': None, 'parse_mode': None})
        self.assertTrue(source.closed)
        self.assertTrue(all(stream.closed for stream in self.file_metadata))
        self.assertTrue(self.resolver.ledger.owns(self.profile, ROUTE, '777', outgoing=True))

    async def test_large_file_returns_channel_limit_and_size_without_send(self):
        size = 50 * 1024**2 + 1
        with self.file.open('r+b') as target:
            target.truncate(size)
        result = (await self.rpc())['result']
        self.assertEqual(result, {'status': 'too_large', 'filename': 'diagram.bin', 'sizeBytes': size,
                                 'mimeType': 'application/octet-stream', 'version': ITEM['version'],
                                 'limitBytes': size - 1, 'reason': 'CHANNEL_FILE_TOO_LARGE'})
        self.bot.send_document.assert_not_awaited()
        self.assertTrue(self.file_metadata[0].closed)

    async def test_legacy_ingress_refuses_without_opening_grant_or_sending(self):
        methods = []
        chat_control = AsyncMock()

        class LegacyPeer(Peer):
            async def _one(self, obj):
                methods.append(obj['method'])
                return await super()._one(obj)

        async def legacy(reader, writer):
            await LegacyPeer(reader, writer, {'chats.control': chat_control}).run()

        path = self.ingress_socket.with_name('legacy.sock')
        server = await asyncio.start_unix_server(legacy, path)
        with patch.object(delivery, 'ingress_path', return_value=str(path)), \
                patch.object(delivery, 'open_granted', wraps=delivery.open_granted) as open_grant:
            async with server:
                result = (await self.rpc())['result']
            open_grant.assert_not_awaited()
        self.assertEqual(result['status'], 'unavailable')
        self.assertEqual(methods, [delivery.PORT])
        chat_control.assert_not_awaited()
        self.bot.send_document.assert_not_awaited()
        self.assertNotIn(delivery.GRANT, self.broker.turns[UID])
        self.assertEqual(len(self.file_metadata), 1)
        self.assertTrue(self.file_metadata[0].closed)

        with patch.object(tool_client, 'broker_call', return_value=result):
            answer = tool_client.handle('tools/call', {'name': tool_client.PROJECT_FILE_SEND, 'arguments': ITEM})
        self.assertEqual(answer['structuredContent'], result)
        self.assertEqual(answer['content'], [{'type': 'text', 'text': 'Отправка файлов проекта в Telegram сейчас недоступна.'}])

    async def test_worker_cannot_choose_destination_and_guest_cannot_send(self):
        self.assertEqual((await self.rpc({**ITEM, 'chatId': '999'}))['error']['code'], -32602)
        self.profile['role'] = 'guest'
        self.assertIn('error', await self.rpc())
        self.assertFalse(self.file_metadata)

    async def test_project_file_requires_a_single_request_to_a_private_turn(self):
        frame = {'jsonrpc': '2.0', 'method': delivery.DELIVERY_METHOD, 'params': ITEM}
        self.assertIsNone(await broker.rpc_request(self.broker, UID, frame))
        batch = [{**frame, 'id': 'fixture'}]
        result = await broker.rpc_frame(self.broker, UID, json.dumps(batch).encode())
        self.assertEqual(result[0]['error']['code'], -32600)
        self.broker.turns[UID]['privateChat'] = False
        self.assertIn('error', await self.rpc())
        self.assertFalse(self.file_metadata)

    async def test_revoke_after_descriptor_prevents_send_and_closes_it(self):
        async def revoke(params, version):
            metadata, descriptor = await artifact_read.receive_project_file(params, version)
            self.descriptor = descriptor
            self.profile['generation'] += 1
            return metadata, descriptor

        with patch.object(telegram_runtime, 'receive_project_file', revoke):
            self.assertEqual((await self.rpc())['result']['status'], 'unavailable')
        self.bot.send_document.assert_not_awaited()
        self.assertTrue(self.descriptor.closed)

    async def test_nonmatching_topic_metadata_denied_before_upload(self):
        self.resolver.turns[UID]['metadata']['message_thread_id'] = 18
        self.assertEqual((await self.rpc())['result']['status'], 'unavailable')
        self.bot.send_document.assert_not_awaited()

    async def test_receipt_from_an_unexpected_topic_does_not_confirm_delivery(self):
        self.bot.send_document.side_effect = None
        self.bot.send_document.return_value = NS(chat_id=int(CHAT), message_thread_id=18, message_id=777)
        with patch.object(telegram_runtime, '_private_topic_failure', return_value=None):
            self.assertEqual((await self.rpc())['result']['status'], 'outcome_unknown')
        self.assertEqual((await self.rpc())['result']['status'], 'outcome_unknown')
        self.assertFalse(self.resolver.ledger.owns(self.profile, ROUTE, '777', outgoing=True))
        self.bot.send_document.assert_awaited_once()

    async def test_lost_telegram_response_remains_unknown_after_ledger_reopen(self):
        self.bot.send_document.side_effect = TimeoutError()
        with patch.object(telegram_runtime, '_private_topic_failure', return_value=None):
            self.assertEqual((await self.rpc())['result']['status'], 'outcome_unknown')
        before = self.resolver.ledger
        path = Path(before.db.execute('PRAGMA database_list').fetchone()[2])
        before.close()
        self.resolver.ledger = RouteLedger(path)
        self.addCleanup(self.resolver.ledger.close)
        self.assertEqual((await self.rpc())['result']['status'], 'outcome_unknown')
        self.bot.send_document.assert_awaited_once()

    async def test_optional_operator_permissions_preserve_other_mcp_tools(self):
        denied = MagicMock()
        denied.__truediv__.return_value.is_file.side_effect = PermissionError
        with patch.object(broker, 'project_file_read_enabled', storage_project_file.enabled), \
                patch.object(storage_project_file, 'OPERATOR', denied):
            result = await self.broker.call(UID, 'tools.list', {})
        with patch.object(tool_client, 'broker_call', return_value=result):
            tools = {tool['name'] for tool in tool_client.handle('tools/list', {})['tools']}
        self.assertNotIn(tool_client.PROJECT_FILE_SEND, tools)
        self.assertIn('storage_files', tools)
        self.assertIn('publish_file', tools)
        self.assertIn('personal_project', tools)

    async def test_mcp_only_accepts_selection_and_returns_delivery_status(self):
        catalog = await self.broker.call(UID, 'tools.list', {})
        with patch.object(tool_client, 'broker_call', return_value=catalog):
            tools = tool_client.handle('tools/list', {})['tools']
        tool = next(tool for tool in tools if tool['name'] == tool_client.PROJECT_FILE_SEND)
        self.assertEqual(set(tool['inputSchema']['properties']), set(ITEM))
        with patch.object(tool_client, 'broker_call', return_value={'status': 'sent'}) as call:
            result = tool_client.handle('tools/call', {'name': tool_client.PROJECT_FILE_SEND, 'arguments': ITEM})
        call.assert_called_once_with(delivery.DELIVERY_METHOD, ITEM, timeout=None)
        self.assertEqual(result['structuredContent'], {'status': 'sent'})
