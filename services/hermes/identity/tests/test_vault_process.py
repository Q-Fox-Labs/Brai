"""End-to-end Unix boundary test. Run as root only in a disposable CI Linux VM."""
import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from identity.broker import Broker, rpc_frame
from identity.ipc import peer_uid
from identity.vault_grant import change


@unittest.skipUnless(os.getenv('BRAI_VAULT_DISPOSABLE_CI') == '1' and os.getuid() == 0,
                     'Requires an explicitly disposable Linux environment')
class VaultProcesses(unittest.IsolatedAsyncioTestCase):
    async def test_both_clients_share_only_their_bound_profile(self):
        service_uid, owner_uid, other_uid, bb_uid = range(60101, 60105)
        with tempfile.TemporaryDirectory(dir='/run', prefix='brai-vault-test-') as name:
            root = Path(name)
            root.chmod(0o711)
            state = root / 'state'
            state.mkdir(mode=0o700)
            os.chown(state, service_uid, service_uid)
            socket = state / 'service.sock'
            registry = root / 'brai-vault-connections/dev/grants.json'
            registry.parent.mkdir(mode=0o700, parents=True)
            registry.write_text('{"version":1,"grants":{}}')
            registry.chmod(0o600)
            broker_socket = root / 'broker.sock'
            config_path = root / 'brai-dev/identity/broker.json'
            config_path.parent.mkdir(mode=0o700, parents=True)
            profiles = {uid: dict(userId=str(uuid.uuid4()), profileId=str(uuid.uuid4()),
                                  role=role, generation=1, status='active', home=f'/home/{uid}',
                                  telegramId=str(uid), homeScope=str(uid), memoryEpoch=str(uid),
                                  authorId=str(uid), cubes=[str(uid)])
                        for uid, role in ((owner_uid, 'creator'), (other_uid, 'user'))}
            profiles_path = config_path.with_name('registry.json')
            profiles_path.write_text(json.dumps({'version':1, 'profiles':profiles}))
            profiles_path.chmod(0o600)
            configuration = dict(ingressUid=60105, vaultServiceUid=service_uid, vaultServiceSocket=str(socket),
                                 vaultDelegationsPath=str(registry), registryPath=str(profiles_path), socketPath=str(broker_socket))
            config_path.write_text(json.dumps(configuration))
            config_path.chmod(0o600)
            locations = {'config_root':root, 'client_root':root/'clients'}
            connection = change('dev', 'pair', 'bvc-dev-fixture', profiles[owner_uid]['profileId'], 'manage', **locations)
            self.assertEqual(change('dev', 'pair', 'bvc-dev-fixture', profiles[owner_uid]['profileId'], 'manage', **locations), connection)
            with self.assertRaises(PermissionError):
                change('dev', 'pair', 'bvc-dev-fixture', profiles[other_uid]['profileId'], 'manage', **locations)

            class Auth:
                async def call(self, method, params, *, timeout):
                    assert method == 'authorize'
                    return profiles[params['uid']].copy()

            broker = Broker(configuration, Auth())

            async def request(reader, writer):
                try:
                    result = await rpc_frame(broker, peer_uid(writer), await reader.readline())
                    writer.write(json.dumps(result).encode() + b'\n')
                    await writer.drain()
                finally:
                    writer.close()
                    await writer.wait_closed()

            daemon = await asyncio.create_subprocess_exec(sys.executable, '-sPB', '-m', 'identity.vault_service',
                '--state', str(state), '--socket', str(socket), user=service_uid, group=service_uid, extra_groups=[],
                env={'PYTHONPATH': os.environ['PYTHONPATH'], 'HERMES_HOME': str(state), 'HOME': str(state)})
            try:
                async with asyncio.timeout(10):
                    while not socket.exists():
                        if daemon.returncode is not None:
                            self.fail('Vault process exited during startup')
                        await asyncio.sleep(0.05)
                server = await asyncio.start_unix_server(request, broker_socket)
                os.chmod(broker_socket, 0o666)
                async with server:
                    async def client(uid, module, tool, args):
                        proc = await asyncio.create_subprocess_exec(sys.executable, '-sPB', '-m', 'identity.' + module,
                            user=uid, group=uid, extra_groups=[], stdin=-1, stdout=-1,
                            env={'PYTHONPATH': os.environ['PYTHONPATH'], 'BRAI_VAULT_CONNECTION': str(connection),
                                 'BRAI_IDENTITY_BROKER': str(broker_socket)})
                        message = {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call',
                                   'params': {'name': tool, 'arguments': args}}
                        out, _ = await proc.communicate(json.dumps(message).encode() + b'\n')
                        self.assertEqual(proc.returncode, 0)
                        return json.loads(out)

                    def structured(reply):
                        self.assertIn('result', reply)
                        return json.loads(reply['result']['content'][0]['text'])

                    sample = dict(identifier='fixture', identifier_type='username', label='Work',
                                  origin='https://accounts.example.test', login_steps=['email_code'])
                    own = structured(await client(owner_uid, 'tool_client', 'brai_vault_remember_account', sample))
                    self.assertEqual(structured(await client(bb_uid, 'vault_mcp', 'brai_vault_accounts', {})),
                                     {'accounts': [own['account']]})
                    self.assertEqual(structured(await client(other_uid, 'tool_client', 'brai_vault_accounts', {})),
                                     {'accounts': []})
                    self.assertIn('error', await client(other_uid, 'vault_mcp', 'brai_vault_accounts', {}))
                    key = state / profiles[owner_uid]['profileId'] / 'vault.key'
                    self.assertEqual(key.stat().st_uid, service_uid)
                    for uid in (owner_uid, other_uid, bb_uid):
                        check = await asyncio.create_subprocess_exec('/usr/bin/test', '-r', str(key),
                                                                     user=uid, group=uid, extra_groups=[])
                        self.assertEqual(await check.wait(), 1)
                    self.assertEqual(change('dev', 'revoke', 'bvc-dev-fixture', **locations), 'revoked')
                    self.assertIn('error', await client(bb_uid, 'vault_mcp', 'brai_vault_accounts', {}))
            finally:
                if daemon.returncode is None:
                    daemon.terminate()
                await daemon.wait()


if __name__ == '__main__':
    unittest.main()
