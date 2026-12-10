"""Two profiles, independently revocable connector bindings, no production data."""
import copy
import hashlib
from pathlib import Path
import secrets
import sys
import unittest
from unittest.mock import patch
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from identity.vault_bridge import delegated_call, validate_action
from identity.vault_mcp import handle


class Broker:
    config = {'ingressUid': 10, 'vaultServiceUid': 11, 'vaultDelegationsPath': '/synthetic/dev/grants.json'}

    def __init__(self):
        self.accounts = {
            21: dict(userId='alice', profileId='profile-a', role='creator', generation=2),
            22: dict(userId='bob', profileId='profile-b', role='user', generation=7),
        }

    def profiles(self):
        return self.accounts

    async def authorize(self, uid):
        return self.accounts[uid]


class VaultConnections(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.broker = Broker()
        verify = patch('identity.vault_bridge.pwd.getpwuid', side_effect=lambda uid: SimpleNamespace(
            pw_name=f'bvc-dev-{uid}', pw_uid=uid, pw_dir='/nonexistent', pw_shell='/usr/sbin/nologin'))
        verify.start()
        self.addCleanup(verify.stop)
        self.grants = {'version': 1, 'grants': {}}
        self.connections = []
        for worker, connector in ((21, 31), (22, 32)):
            profile = self.broker.accounts[worker]
            token = secrets.token_urlsafe(32)
            grant = secrets.token_hex(16)
            self.grants['grants'][grant] = {**profile, 'workerUid': worker, 'connectorUid': connector, 'connectorAccount': f'bvc-dev-{connector}',
                'tokenSha256': hashlib.sha256(token.encode()).hexdigest(), 'scopes': ['read', 'manage']}
            self.connections.append({'grant': grant, 'token': token, 'action': 'list', 'arguments': {}})

    async def call(self, peer, params, hook=None):
        async def send(uid, profile, action, args):
            if hook:
                hook()
            return {'accounts': [profile['profileId']]}
        return await delegated_call(self.broker, peer, params,
                                   read_grants=lambda _: copy.deepcopy(self.grants), send=send)

    async def test_linked_profile_and_connector(self):
        a, b = self.connections
        self.assertEqual(await self.call(31, a), {'accounts': ['profile-a']})
        self.assertEqual(await self.call(32, b), {'accounts': ['profile-b']})
        for peer in (0, 10, 11, 21, 22, 32):
            with self.assertRaises(PermissionError):
                await self.call(peer, a)
        with self.assertRaises(PermissionError):
            await self.call(31, {**a, 'token': b['token']})
        with self.assertRaises(ValueError):
            await self.call(31, {**a, 'profileId': 'profile-b'})

    async def test_revocation_and_role_changes_hide_results(self):
        a = self.connections[0]
        with self.assertRaises(PermissionError):
            await self.call(31, a, lambda: self.broker.accounts[21].update(generation=3))
        self.broker.accounts[21].update(generation=2, role='guest')
        with self.assertRaises(PermissionError):
            await self.call(31, a)
        self.broker.accounts[21].update(role='creator')
        with self.assertRaises(PermissionError):
            await self.call(31, a, lambda: self.grants['grants'].pop(a['grant']))
        with self.assertRaises(PermissionError):
            await self.call(31, a)

    async def test_manage_requires_scope_and_typed_non_secret_fields(self):
        a = self.connections[0]
        self.grants['grants'][a['grant']]['scopes'] = ['read']
        with self.assertRaises(PermissionError):
            await self.call(31, {**a, 'action': 'update_steps',
                'arguments': {'handle': 'vault_' + 'a'*12, 'login_steps': ['passkey']}})
        for arguments in ({'password': 'example'}, {'profileId': 'other'}):
            with self.assertRaises(ValueError):
                validate_action('list', arguments)
        self.assertEqual({s['name'] for s in handle('tools/list', {})['tools']},
                         {'brai_vault_accounts', 'brai_vault_update_steps', 'brai_vault_remember_account', 'brai_vault_forget_account'})

    async def test_service_cannot_share_an_ingress_or_profile_uid(self):
        for uid in (0, 10, 21, 22):
            self.broker.config = {**self.broker.config, 'vaultServiceUid': uid}
            with self.assertRaises(PermissionError):
                await self.call(31, self.connections[0])


class ManagedAccounts(unittest.TestCase):
    """Exercise the protected service using the actual pinned engine in integration runs."""

    @classmethod
    def setUpClass(cls):
        try:
            from agent.vault_store import VaultStore
        except ModuleNotFoundError as exc:
            if exc.name in ('agent', 'agent.vault_store'):
                raise unittest.SkipTest('Requires the admitted Hermes engine') from exc
            raise

    def setUp(self):
        import tempfile
        import uuid
        from identity.vault_service import private_root
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = private_root(Path(self.temp.name))
        self.a, self.b = str(uuid.uuid4()), str(uuid.uuid4())
        self.args = {'identifier': 'fixture', 'identifier_type': 'username',
                     'origin': 'https://accounts.example.test', 'label': 'Work', 'login_steps': ['email_code']}

    def operation(self, profile, action, args):
        from identity.vault_service import handle as service_handle
        return service_handle(self.root, {'profileId': profile, 'action': action, 'arguments': args})

    def test_remember_manage_remove_isolation(self):
        first = self.operation(self.a, 'remember', self.args)['account']
        self.assertEqual(self.operation(self.a, 'remember', self.args)['account'], first)
        second = self.operation(self.b, 'remember', self.args)['account']
        self.assertNotEqual(first['handle'], second['handle'])
        self.assertEqual(self.operation(self.a, 'list', {}), {'accounts': [first]})
        self.assertFalse(self.operation(self.a, 'forget', {'handle': second['handle']})['removed'])
        self.assertEqual(self.operation(self.b, 'update_steps', {'handle': second['handle'],
                         'login_steps': ['passkey']})['account']['login_steps'], ['passkey'])
        self.assertTrue(self.operation(self.a, 'forget', {'handle': first['handle']})['removed'])
        self.assertEqual(self.operation(self.a, 'list', {}), {'accounts': []})
        self.assertEqual(len(self.operation(self.b, 'list', {})['accounts']), 1)

    def test_encrypted_enrollment_is_operator_only_and_metadata_only(self):
        import json
        from identity.vault_bridge import validate_response
        password = secrets.token_urlsafe(32)
        payload = {**self.args, 'login_steps': ['password'], 'secret': {'password': password}}
        with self.assertRaises(ValueError):
            validate_action('enroll', payload)
        response = self.operation(self.a, 'enroll', payload)
        validate_response('remember', response)
        self.assertNotIn(password, json.dumps(response))
        self.assertNotIn(password.encode(), (self.root / self.a / 'vault.json.enc').read_bytes())
        with self.assertRaises(ValueError):
            validate_response('remember', {'account': {**response['account'], 'password': password}})
        for unsafe in ('../outside', self.a.upper()):
            with self.assertRaises(ValueError):
                self.operation(unsafe, 'list', {})

    def test_secret_and_owner_fields_rejected(self):
        for key in ('profileId', 'password', 'otp_secret', 'session'):
            with self.assertRaises(ValueError):
                self.operation(self.a, 'remember', {**self.args, key: 'invalid'})

class ConnectorIdentity(unittest.TestCase):
    def test_linux_connector_is_unique_to_its_instance(self):
        from identity.vault_bridge import verify_connector
        record = SimpleNamespace(pw_name='bvc-dev-one', pw_uid=100, pw_dir='/nonexistent', pw_shell='/usr/sbin/nologin')
        with patch('identity.vault_bridge.pwd.getpwuid', return_value=record):
            verify_connector('bvc-dev-one', 100, 'dev')
            for name in ('bvc-dev-one', 'bvc-release-one'):
                with self.assertRaises(PermissionError):
                    verify_connector(name, 100, 'release')
