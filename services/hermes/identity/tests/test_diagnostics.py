# ABOUTME: Проверяет сохранение безопасной причины STT через реальные Python RPC-порты.
# ABOUTME: Использует кадры в памяти и временное аудио; реальные профили и службы не затрагивает.
import asyncio
import contextlib
import io
import json
from pathlib import Path
import struct
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from identity.broker import ControlPort, rpc_request
from identity.ipc import safe_failure
from identity.tool_client import broker_call
from identity.transcribe import transcribe_file

MODEL = {'modelId':'fixture','revision':'fixture','profileId':'fixture'}
AID = '11111111-1111-4111-8111-111111111111'


class DiagnosticTests(unittest.IsolatedAsyncioTestCase):
    async def test_tool_incident_binds_generated_id_to_control_payload(self):
        from identity.tool_client import _one
        class Broker:
            config = {'controlCommand': ['node', '/opt/brai-components/release/hermes/' + 'a'*64 +
                                         '/services/hermes/identity/runtime.mjs', '--stdio']}
            async def call(self, uid, method, params):
                if params['name'] == 'dialogues_exchange':
                    return {'isError': True, 'content': [{'type': 'text', 'text': '{"code":"DEADLINE_EXCEEDED"}'}]}
                raise TimeoutError('private')

        request = {'jsonrpc':'2.0','id':'spoof','method':'tools.call',
                   'params':{'name':'history_list','args':{'run_id':AID,'text':'private'}}}
        with contextlib.redirect_stderr(io.StringIO()) as stream:
            reply = await rpc_request(Broker(), 1001, request)
        hint = reply['error']['data']['bug_hunt']
        self.assertNotIn('private', stream.getvalue())
        self.assertEqual(json.loads(stream.getvalue().splitlines()[-1]), {'event':'hermes_tool_failed', **hint})
        self.assertEqual(hint['deployment_revision'], 'RELEASE@'+'a'*64)
        self.assertEqual(hint['error_code'], 'DEADLINE_EXCEEDED')
        self.assertNotEqual(hint['run_id'], AID)
        conn = MagicMock()
        conn.__enter__.return_value = conn
        conn.getsockopt.return_value = struct.pack('3i', 1, 0, 0)
        conn.sendall.side_effect = lambda raw: reply.update(id=json.loads(raw)['id'])
        conn.makefile.return_value.__enter__.return_value.readline.side_effect = lambda size: json.dumps(reply).encode()+b'\n'
        with patch('identity.tool_client.socket.socket', return_value=conn), patch.dict(
                'os.environ', {'BRAI_IDENTITY_BROKER':'/fixture.sock'}):
            result = _one({'jsonrpc':'2.0','id':1,'method':'tools/call','params':{'name':'history_list'}})
        self.assertEqual(json.loads(result['result']['content'][0]['text'])['bug_hunt'], hint)
        request['params']['name'] = 'dialogues_exchange'
        with contextlib.redirect_stderr(io.StringIO()) as stream:
            reply = await rpc_request(Broker(), 1001, request)
        self.assertEqual(json.loads(reply['result']['content'][0]['text'])['bug_hunt']['run_id'],
                         json.loads(stream.getvalue())['run_id'])
        with patch('sys.stderr.write', side_effect=BrokenPipeError):
            reply = await rpc_request(Broker(), 1001, request)
            self.assertEqual(json.loads(reply['result']['content'][0]['text']), {'code':'DEADLINE_EXCEEDED'})
            request['params']['name'] = 'history_list'
            reply = await rpc_request(Broker(), 1001, request)
            self.assertEqual(reply['error']['data']['reason'], 'DEADLINE_EXCEEDED')
            self.assertNotIn('bug_hunt', reply['error']['data'])
        request['params']['name'] = 'bug_hunt_report'
        with contextlib.redirect_stderr(io.StringIO()) as stream:
            reply = await rpc_request(Broker(), 1001, request)
        self.assertNotIn('bug_hunt', reply['error']['data'])
        self.assertNotIn('hermes_tool_failed', stream.getvalue())

    async def test_control_broker_client_preserve_only_safe_reason(self):
        reader = asyncio.StreamReader()
        reader.feed_data(json.dumps({'jsonrpc':'2.0','id':1,'error':{
            'code':-32603,'message':'secret audio and credentials',
            'data':{'reason':'OUTCOME_UNKNOWN','stage':'control','secret':'private'}}}).encode()+b'\n')
        reader.feed_eof()
        port = ControlPort(['unused'], 'unused')
        port.process = SimpleNamespace(stdout=reader)
        future = asyncio.get_running_loop().create_future()
        port.pending[1] = future
        await port.read()
        class Broker:
            async def call(self, uid, method, params):
                return await future
        request = {'jsonrpc':'2.0','id':'request','method':'tools.call',
            'params':{'name':'local_ai_invoke_transcribe','args':{}}}
        with contextlib.redirect_stderr(io.StringIO()):
            reply = await rpc_request(Broker(), 1001, request)
        self.assertEqual(reply['error']['data'], {'reason':'OUTCOME_UNKNOWN','stage':'control'})
        self.assertNotIn('secret', json.dumps(reply))
        conn = MagicMock()
        conn.__enter__.return_value = conn
        conn.getsockopt.return_value = struct.pack('3i', 1, 0, 0)
        conn.sendall.side_effect = lambda raw: reply.update(id=json.loads(raw)['id'])
        conn.makefile.return_value.__enter__.return_value.readline.side_effect = (
            lambda size: json.dumps(reply).encode()+b'\n')
        with patch('identity.tool_client.socket.socket', return_value=conn):
            with self.assertRaises(ConnectionError) as raised:
                broker_call('tools.call', {}, path='/fixture.sock')
        self.assertEqual(raised.exception.diagnostic, reply['error']['data'])
        self.assertNotIn('secret', str(raised.exception))

    async def test_unknown_diagnostic_fields_are_not_forwarded(self):
        self.assertEqual(safe_failure('SECRET_VALUE', 'private-path'),
            {'reason':'INTERNAL','stage':'broker'})

    async def test_stt_logs_operation_without_audio_or_exception_text_or_retry(self):
        with tempfile.TemporaryDirectory() as tmp:
            source, output = Path(tmp)/'private.ogg', Path(tmp)/'result.txt'
            source.write_bytes(b'OggSprivateaudio')
            calls = []
            def call(method, params, **kwargs):
                calls.append((method, params))
                if method == 'files.publish':
                    return {'artifactId':AID,'mimeType':'audio/ogg'}
                error = ConnectionError('secret-token-and-audio')
                error.diagnostic = {'reason':'OUTCOME_UNKNOWN','stage':'control'}
                raise error
            with self.assertLogs('identity.transcribe', level='WARNING') as captured:
                with self.assertRaises(ConnectionError):
                    transcribe_file(source, output, MODEL, call=call)
            log = '\n'.join(captured.output)
            args = calls[-1][1]['args']
            self.assertIn(args['clientIdempotencyKey'], log)
            self.assertIn('"requestId": null', log)
            self.assertIn('OUTCOME_UNKNOWN', log)
            self.assertNotIn('secret-token', log)
            self.assertNotIn(str(source), log)
            self.assertFalse(output.exists())
            self.assertEqual([m for m,_ in calls], ['files.publish','tools.call'])

    async def test_all_declared_local_ai_reasons_survive_the_python_boundary(self):
        schema = Path(__file__).resolve().parents[3]/'local-ai/schemas/messages.schema.json'
        reasons = json.loads(schema.read_text())['definitions']['ServiceErrorCode']['enum']
        for reason in reasons:
            self.assertEqual(safe_failure(reason,'control'),{'reason':reason,'stage':'control'})

    async def test_native_profile_stdio_command_starts_without_package_context(self):
        import subprocess
        from identity.profiles import native_profile
        root = Path(__file__).resolve().parents[4]
        config = native_profile({'home':'/fixture'}, instructions_root=str(root), model='fixture')
        entry = config['mcp_servers']['brai']
        request = {'jsonrpc':'2.0','id':1,'method':'initialize','params':{}}
        result = subprocess.run([entry['command'], *entry['args']], input=json.dumps(request)+'\n',
            text=True, capture_output=True, env={'PYTHONDONTWRITEBYTECODE':'1'}, timeout=15)
        self.assertEqual(result.returncode,0,result.stderr)
        self.assertEqual(result.stderr,'')
        response = json.loads(result.stdout)
        self.assertEqual(response['id'],1)
        self.assertEqual(response['result']['serverInfo']['name'],'brai-identity')
