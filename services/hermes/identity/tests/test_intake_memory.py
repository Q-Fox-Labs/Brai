# ABOUTME: Проверяет MemOS owner API, точный read-back и восстановление неизвестной записи.
# ABOUTME: Не читает пользовательские профили и не вызывает работающий MemOS.
import copy
import hashlib
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[4]))

from services.hermes.identity.broker import Broker, rpc_request
from services.hermes.identity.intake_memory import Journal, digest
from services.hermes.identity.memory_gateway import Boundary, Denied, UnconfirmedWrite

OWNER = 'owner'
PROFILE_ID = '11111111-1111-4111-8111-111111111111'
PACKET = '22222222-2222-4222-8222-222222222222'
PROFILE = {'userId': OWNER, 'profileId': PROFILE_ID, 'role': 'user', 'authorId': '42', 'telegramId': '42',
           'status': 'active', 'homeScope': 'home', 'memoryEpoch': 'epoch', 'cubes': ['main']}
SCOPE = {'userId': OWNER, 'profileId': PROFILE_ID, 'role': 'user', 'generation': 3, 'authorTelegramId': '42'}
UNDERSTANDING = {'resultRef': 'understanding:unique', 'version': 1, 'agentReady': True,
                 'provenance': {'packetId': PACKET, 'materialId': 'message/1', 'revision': 2, 'inputHash': 'a' * 64},
                 'source': {'direction': 'incoming', 'inboxRef': 'inbox-a'},
                 'summary': {'title': 'Материал', 'short': 'Краткий текст', 'detailed': 'Точный текст понимания'},
                 'representations': [{'kind': 'original', 'text': 'Исходный текст'}], 'coverage': []}


class MemOS:
    def __init__(self):
        self.writes = []
        self.rows = []
        self.loss = False
        self.write_row = True
        self.readiness = []
        self.database_available = True

    def client(self, config):
        class Port:
            def request(_self, path, body=None, **options):
                if path == '/product/memory_capabilities':
                    return {'data': {'memory_stream': 1, 'recall_index': 1}}
                if path != '/product/add':
                    raise AssertionError(path)
                self.writes.append(copy.deepcopy(body))
                cube = config['cube_id']
                row = {'id': 'mem-1', 'memory': 'user: [time]: ' + body['messages'][0]['content'],
                       'metadata': {'user_id': body['user_id'], 'session_id': body['session_id'],
                                    'info': body['info']}}
                if self.write_row:
                    self.rows.append(copy.deepcopy(row))
                if self.loss:
                    raise ConnectionError('synthetic response lost')
                return {'data': [{'memory_id': row['id'], 'cube_id': cube}]}

            def iter_memory(_self, request, deadline):
                self.readiness.append(copy.deepcopy(request))
                if not self.database_available:
                    raise ConnectionError('synthetic MemOS database outage')
                yield from ()

            def _memory_read(_self, request, timeout):
                cube = config['cube_id']
                self.last_filter = request['filter']
                self.read_count += 1
                return {'data': {'text_mem': [{'cube_id': cube, 'memories': copy.deepcopy(self.rows)}]}}

        return Port()

    read_count = 0


class IntakeMemoryTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = directory.name
        self.memos = MemOS()
        self.profile = copy.deepcopy(PROFILE)
        self.generation = 3
        self.request = {'scope': copy.deepcopy(SCOPE), 'understanding': copy.deepcopy(UNDERSTANDING)}
        self.gateway = self.new_gateway()

    def new_gateway(self):
        def authorize(owner, profile_id, generation=None):
            return (owner, profile_id) == (OWNER, PROFILE_ID) and generation in (None, self.generation)

        return Boundary('synthetic', 'http://127.0.0.1:1', authorize=authorize, cursor_key=b'x' * 32,
                        registry_loader=lambda _: {1001: self.profile}, clients=self.memos.client,
                        intake_journal=Journal(self.directory))

    def commit(self):
        return self.gateway.admin(0, '/admin/intake/commit', self.request)

    def test_read_only_readiness_checks_infrastructure_and_exact_owner(self):
        route = '/admin/intake/status'
        with patch('services.hermes.identity.intake_memory.protected_directory', side_effect=Path):
            system = self.gateway.admin(0, route, {})
            owner = self.gateway.admin(0, route, {'scope': SCOPE})
            self.generation = 4
            denied = self.gateway.admin(0, route, {'scope': SCOPE})
        self.assertEqual(system, {'gatewayJournal': True, 'memos': True, 'ownerWriteAdmission': None})
        self.assertEqual(owner, {'gatewayJournal': True, 'memos': True, 'ownerWriteAdmission': True})
        self.assertEqual(denied, {'gatewayJournal': True, 'memos': True, 'ownerWriteAdmission': False})
        self.assertEqual([request['user_id'] for request in self.memos.readiness], ['bootstrap', OWNER, 'bootstrap'])
        self.assertTrue(all(request['filter']['id'] == '' for request in self.memos.readiness))
        self.assertEqual(self.memos.readiness[1]['filter']['info.hermes_memory_epoch'], PROFILE['memoryEpoch'])
        self.assertEqual(self.memos.writes, [])
        self.assertEqual(list(Path(self.directory).iterdir()), [])

    def test_readiness_does_not_treat_database_or_unprotected_journal_as_ready(self):
        self.memos.database_available = False
        result = self.gateway.admin(0, '/admin/intake/status', {})
        self.assertEqual(result, {'gatewayJournal': False, 'memos': False, 'ownerWriteAdmission': None})
        with self.assertRaisesRegex(Denied, 'INTAKE_MEMORY_INVALID'):
            self.gateway.admin(0, '/admin/intake/status', {'scope': None})
        with self.assertRaisesRegex(Denied, 'ADMIN_PEER_DENIED'):
            self.gateway.admin(1001, '/admin/intake/status', {})
        self.assertEqual(self.memos.writes, [])

    def test_confirmed_mem_os_result_has_immutable_provenance_and_id(self):
        expected = {'resultRef': 'memos:mem-1', 'provenance': UNDERSTANDING['provenance'],
                    'understandingRef': UNDERSTANDING['resultRef']}
        self.assertEqual(self.commit(), expected)
        self.gateway = self.new_gateway()
        self.assertEqual(self.commit(), expected)
        self.assertEqual(len(self.memos.writes), 1)
        self.assertEqual(self.memos.read_count, 3)
        request, = self.memos.writes
        self.assertEqual(request['writable_cube_ids'], [PROFILE_ID + '__main'])
        expected_origin = {key: UNDERSTANDING[key] for key in ('resultRef', 'version', 'source', 'provenance')}
        self.assertEqual(request['info']['hermes_intake_understanding'], expected_origin)
        self.assertEqual(request['info']['hermes_kind'], 'intake_material')
        self.assertNotIn('hermes_fact_text', request['info'])
        self.assertEqual(request['info']['hermes_intake_sha256'], digest(UNDERSTANDING))
        self.assertEqual(request['messages'], [{'role': 'user', 'content': 'Краткий текст'}])
        self.assertNotIn('Исходный текст', str(request))
        self.assertEqual(request['info']['hermes_intake_generation'], 3)
        self.assertEqual(self.memos.last_filter['info.hermes_profile_id'], PROFILE_ID)
        self.assertEqual(self.memos.last_filter['info.hermes_memory_epoch'], 'epoch')
        self.assertNotIn(b'understanding:unique', b''.join(p.read_bytes() for p in Path(self.directory).glob('*.json')))

    def test_legacy_fact_readback_after_lost_response_stays_idempotent(self):
        expected = self.commit()
        row, = self.memos.rows
        info = row['metadata']['info']
        value = UNDERSTANDING['summary']['detailed']
        info.update(hermes_kind='fact', hermes_intake_understanding=copy.deepcopy(UNDERSTANDING),
                    hermes_fact_text=value, hermes_fact_sha256=hashlib.sha256(value.encode()).hexdigest())
        row['memory'] = 'user: [time]: ' + value
        key = digest([OWNER, UNDERSTANDING['provenance'], UNDERSTANDING['resultRef']])
        journal = self.gateway.intake_journal
        with journal.transaction(key) as path:
            journal.save(path, {'binding': digest(info)})
        self.gateway = self.new_gateway()
        self.assertEqual(self.commit(), expected)
        self.assertEqual(len(self.memos.writes), 1)
        self.memos.rows.clear()
        with self.assertRaises(UnconfirmedWrite):
            self.commit()
        self.assertEqual(len(self.memos.writes), 1)

    def test_lost_response_is_reconciled_after_gateway_restart_without_add(self):
        self.memos.loss = True
        with self.assertRaises(ConnectionError):
            self.commit()
        self.gateway = self.new_gateway()
        self.assertEqual(self.commit()['resultRef'], 'memos:mem-1')
        self.assertEqual(len(self.memos.writes), 1)

    def test_absence_after_unconfirmed_write_does_not_cause_a_second_add(self):
        self.memos.loss = True
        self.memos.write_row = False
        with self.assertRaises(ConnectionError):
            self.commit()
        self.gateway = self.new_gateway()
        with self.assertRaises(UnconfirmedWrite):
            self.commit()
        self.assertEqual(len(self.memos.writes), 1)

    def test_stale_generation_and_foreign_uid_are_denied_before_mem_os(self):
        self.generation = 4
        with self.assertRaisesRegex(Denied, 'INTAKE_MEMORY_SCOPE_DENIED'):
            self.commit()
        self.assertEqual(self.memos.read_count, 0)
        self.assertEqual(self.memos.writes, [])
        with self.assertRaisesRegex(Denied, 'ADMIN_PEER_DENIED'):
            self.gateway.admin(1001, '/admin/intake/commit', self.request)

    def test_wrong_memory_text_understanding_and_changed_epoch_fail_readback(self):
        self.commit()
        row = self.memos.rows[0]
        pristine = copy.deepcopy(row)
        row['memory'] = 'Другой текст'
        with self.assertRaisesRegex(Denied, 'INTAKE_MEMORY_READBACK_CONFLICT'):
            self.commit()
        self.memos.rows[0] = row = copy.deepcopy(pristine)
        row['metadata']['info']['hermes_intake_understanding']['version'] = 2
        with self.assertRaisesRegex(Denied, 'INTAKE_MEMORY_READBACK_CONFLICT'):
            self.commit()
        self.memos.rows[0] = pristine
        self.profile['memoryEpoch'] = 'after-recovery'
        with self.assertRaisesRegex(Denied, 'INTAKE_MEMORY_BINDING_CONFLICT'):
            self.commit()
        self.assertEqual(len(self.memos.writes), 1)

    def test_personal_write_cannot_forge_intake_proof_metadata(self):
        for info in ({'hermes_event_id': 'intake-memory/foreign'}, {'hermes_intake_sha256': 'synthetic'}):
            with self.subTest(info=info), self.assertRaisesRegex(Denied, 'INTAKE_MEMORY_METADATA_RESERVED'):
                self.gateway.handle(1001, 'POST', '/product/add', {'writable_cube_ids': ['main'], 'info': info})
        self.assertEqual(self.memos.writes, [])

    def test_represented_material_without_summary_and_outgoing_role(self):
        self.request['understanding']['source']['direction'] = 'outgoing'
        self.request['understanding']['summary'] = None
        self.request['understanding']['representations'] += [
            {'kind': 'caption', 'text': 'Исходный текст'}, {'kind': 'ocr', 'text': 'Другая страница'}]
        self.assertEqual(self.commit()['resultRef'], 'memos:mem-1')
        self.assertEqual(self.memos.writes[0]['messages'], [{'role': 'assistant', 'content': 'Исходный текст\n\nДругая страница'}])


class IntakeMemoryAuthorizationTest(unittest.IsolatedAsyncioTestCase):
    async def test_broker_expected_generation_is_exact_and_private(self):
        broker = Broker({'ingressUid': 995, 'registryPath': '/unused'}, None)
        broker.authorize = AsyncMock(return_value={'generation': 7})
        broker.profiles = lambda: {}
        async def authorized(peer, **params):
            method = 'intake.memory-authorize' if params else 'authorize'
            return await rpc_request(broker, peer, {'jsonrpc': '2.0', 'id': 1, 'method': method,
                                                    'params': {'uid': 1001, **params}})
        self.assertEqual((await authorized(0))['result'], {'allowed': True})
        self.assertEqual((await authorized(0, expectedGeneration=7))['result'], {'allowed': True})
        self.assertEqual((await authorized(0, expectedGeneration=6))['result'], {'allowed': False})
        self.assertEqual((await authorized(0, expectedGeneration=True))['error']['code'], -32602)
        self.assertIn('error', await authorized(1001, expectedGeneration=7))
