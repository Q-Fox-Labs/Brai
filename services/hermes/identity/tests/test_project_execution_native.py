# ABOUTME: Проверяет согласование версий и границу программ Hermes и кода проекта.
# ABOUTME: Использует настоящие broker и обработку аргументов с синтетическим Auth.
import json
from pathlib import Path
import os
import sys
import tempfile
import zipfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch

from services.hermes.identity import broker, native_policy, project_execution_product as product


class ProjectWorkerProtocol(unittest.IsolatedAsyncioTestCase):
    async def test_mixed_worker_protocol_preserves_old_shape_and_closes_raw_terminal(self):
        uid = 1234
        identity = {'userId':'synthetic', 'profileId':'fixture', 'generation':3,'role':'user','status':'active'}
        current = {key:identity[key] for key in ('generation', 'role')}
        bootstrap = {**current, 'staged':False, 'backgroundsSuspended':False}
        async def control(method, _args):
            if method == 'permissions.bootstrap':
                return bootstrap
            raise AssertionError(method)
        server = broker.Broker({'ingressUid':1235,'registryPath':'/etc/brai-dev/identity/registry.json',
                                'stagingRoot':'/unused'}, SimpleNamespace(call=control))
        server.profiles = lambda: {uid:identity}
        server.authorize = AsyncMock(return_value=identity)
        async def rpc(method, params):
            request = {'id':'test','method':method,'params':params,'jsonrpc':'2.0'}
            response = await broker.rpc_request(server,uid,request)
            return response['result']
        self.assertEqual(await rpc('permissions.bootstrap', {}), bootstrap)
        self.assertEqual(await rpc('permissions.bootstrap', {'capabilities':True}), {**bootstrap,'isolatedProjectExecution':True})
        for method in ('native.catalog', 'native.authorize'):
            for name in ('terminal', 'execute_code', 'process_manage'):
                self.assertFalse((await rpc(method, {'name':name}))['allowed'])
            self.assertTrue((await rpc(method, {'name':'terminal', 'productSkillOnly':True}))['allowed'])

    def test_bootstrap_fallback_only_for_older_schema(self):
        denied = ConnectionError()
        denied.rpc_code = -32602
        with patch.object(native_policy, 'broker_call', side_effect=[denied, {'role':'user'}]) as requests:
            self.assertEqual(native_policy.bootstrap_state(), {'role':'user'})
            self.assertEqual(requests.call_args.args, ('permissions.bootstrap', {}))
        with patch.object(native_policy, 'broker_call', side_effect=ConnectionError()) as requests:
            with self.assertRaises(ConnectionError):
                native_policy.bootstrap_state()
            requests.assert_called_once()


class ProductHelperTest(unittest.TestCase):
    def test_installed_program_only_and_literal_arguments(self):
        args = {'command':'python "${HERMESCUSTOM_ROOT}/skill-scripts/office/spreadsheets/scripts/xlsx.py" --input "my table.json" --output out.xlsx'}
        argv = product.product_command(args)
        self.assertEqual(argv[:3], [sys.executable, '-I', '-B'])
        self.assertEqual(argv[3:], [str(product.ROOT/'office/spreadsheets/scripts/xlsx.py'), '--input', 'my table.json', '--output', 'out.xlsx'])
        for command in ('python skills/render.py', 'python -m user_skill', 'cc source.c'):
            result = json.loads(product.execute({'command':command}))
            self.assertIn('personal_project', result['error'])

    def test_spreadsheet_skill_writes_a_real_workbook_through_restricted_terminal(self):
        programs = Path(product.__file__).resolve().parents[1]/'extensions/skill-scripts'
        with tempfile.TemporaryDirectory() as folder, patch.object(product, 'ROOT', programs), \
                patch.dict(os.environ, {'HERMES_HOME':folder}), patch.object(product,'terminal_settings',return_value=(180,600)), \
                patch.object(native_policy, '_startup_state', {'isolatedProjectExecution':True}):
            workspace = Path(folder)/'workspace'
            workspace.mkdir()
            (workspace/'data.json').write_text(json.dumps({'sheets':[{'name':'Fixture','rows':[['A',1]]}]}))
            script = programs/'office/spreadsheets/scripts/xlsx.py'
            args = {'command':f'python "{script}" --input data.json --output sheet.xlsx'}
            raw = Mock()
            receipt = json.loads(native_policy.project_terminal('terminal', args, raw))
            self.assertEqual(receipt['exit_code'], 0, receipt)
            raw.assert_not_called()
            with zipfile.ZipFile(workspace/'sheet.xlsx') as workbook:
                self.assertIn('xl/workbook.xml', workbook.namelist())

    def test_trusted_skill_uses_existing_foreground_policy_for_long_jobs(self):
        cmd = 'python ${HERMESCUSTOM_ROOT}/skill-scripts/media/youtube-content/scripts/video_workflow.py info fixture'
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, {'HERMES_HOME':home}), \
                patch.object(product, 'terminal_settings', return_value=(180, 600)), \
                patch.object(product, '_background', return_value={'status':'running','session_id':'prod'}) as bg:
            (Path(home)/'workspace').mkdir()
            result = json.loads(product.execute({'command':cmd, 'timeout':1900}, 'fixture'))
            self.assertEqual(result['session_id'], 'prod')
            self.assertEqual(bg.call_args.args[2:], ('fixture', True))

    def test_project_dispatch_never_calls_native_shell_and_cron_prompt_remains_available(self):
        raw = Mock()
        with patch.object(native_policy, '_startup_state', {'isolatedProjectExecution':True}):
            row = native_policy.project_terminal('terminal', {'command':'python skills/render.py'}, raw)
            self.assertIn('personal_project', json.loads(row)['error'])
            raw.assert_not_called()
            self.assertTrue(native_policy.arguments_permitted('cronjob_manage', {'action':'create','prompt':'remind me'}, {'role':'user'}))
            self.assertFalse(native_policy.arguments_permitted('cronjob_manage', {'script':'report.py'}, {'role':'user'}))
            self.assertFalse(native_policy.personal_code_enabled())


if __name__ == '__main__':
    unittest.main()
