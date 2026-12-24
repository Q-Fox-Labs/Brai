# ABOUTME: Проверяет стабильность личных UID-профилей и файловые границы systemd.
# ABOUTME: Не создаёт системных пользователей и не меняет runtime.
"""Контракт чистого ядра provisioning."""
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from identity.profiles import native_profile, profile_for_user, plan_users, registry, worker_unit
from identity.browser import browser_unit


class ProfileTests(unittest.TestCase):
    """Проверить входы Auth и исключить наследование общей среды."""

    def profile(self):
        return profile_for_user({'id': 'user-a', 'role': 'user', 'profileId': '11111111-1111-4111-8111-111111111111',
                                 'telegramId': '123', 'status': 'provisioning'},
                                profile_root='/var/lib/brai-dev/identity/profiles')

    def test_invite_retry_preserves_home_epoch_and_account(self):
        self.assertEqual(self.profile(), self.profile())
        self.assertEqual(self.profile()['home'], '/var/lib/brai-dev/identity/profiles/11111111-1111-4111-8111-111111111111')
        self.assertEqual(len(self.profile()['homeScope']), 64)
        self.assertEqual(len(self.profile()['memoryEpoch']), 64)

    def test_all_personal_roles_start_with_video_without_guest_background_access(self):
        for role in ('guest', 'user', 'admin', 'creator'):
            value = native_profile({**self.profile(), 'role': role},
                                   instructions_root='/software/instructions', model='fixture')
            self.assertIs(value['brai_voice_reply_experiment'], True)
            if role == 'guest':
                self.assertFalse(value['cron']['enabled'])
                self.assertFalse(value['delegation']['enabled'])

    def test_native_worker_enables_its_telegram_plugin(self):
        value = native_profile(self.profile(), instructions_root='/software/instructions',
                               model='fixture-model')
        self.assertIn('brai-telegram', value['plugins']['enabled'])

    def test_native_mcp_launcher_excludes_script_and_user_sitecustomize(self):
        source = Path(__file__).resolve().parents[2] / 'identity'
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            managed_root = root / 'managed'
            identity_root = managed_root / 'services/hermes/identity'
            identity_root.mkdir(parents=True)
            for name in ('tool_client.py', 'tool-policy.json'):
                shutil.copyfile(source / name, identity_root / name)

            config = native_profile(self.profile(), instructions_root=str(managed_root),
                                    model='fixture-model')
            mcp = config['mcp_servers']['brai']
            self.assertEqual(mcp['args'][:2], ['-s', '-P'])
            self.assertEqual(mcp['args'][2], str(identity_root / 'tool_client.py'))

            home = root / 'home'
            home.mkdir()
            userbase = root / 'userbase'
            marker = root / 'sitecustomize-ran'
            env = {key: value for key, value in os.environ.items()
                   if key not in ('PYTHONPATH', 'PYTHONNOUSERSITE', 'PYTHONSAFEPATH')}
            env.update(HOME=str(home), PYTHONUSERBASE=str(userbase),
                       SITE_CUSTOMIZE_MARKER=str(marker))
            query = subprocess.run([mcp['command'], '-c',
                                    'import site; print(site.getusersitepackages())'],
                                   cwd=home, env=env, text=True, capture_output=True,
                                   timeout=10, check=True)
            user_site = Path(query.stdout.strip())
            user_site.mkdir(parents=True)
            payload = ('from pathlib import Path\n'
                       'import os\n'
                       'Path(os.environ["SITE_CUSTOMIZE_MARKER"]).write_text("executed")\n')
            (identity_root / 'sitecustomize.py').write_text(payload, encoding='utf-8')
            (user_site / 'sitecustomize.py').write_text(payload, encoding='utf-8')

            request = json.dumps({'jsonrpc': '2.0', 'id': 'ping', 'method': 'ping',
                                  'params': None}) + '\n'
            result = subprocess.run([mcp['command'], *mcp['args']], cwd=home, env=env,
                                    input=request, text=True, capture_output=True,
                                    timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(result.stdout),
                             {'jsonrpc': '2.0', 'id': 'ping', 'result': {}})
            self.assertFalse(marker.exists())

    def test_child_tools_receive_only_the_trusted_proxy_allowlist(self):
        value = native_profile(self.profile(), instructions_root='/software/instructions',
                               model='fixture-model')
        self.assertEqual(value['terminal']['env_passthrough'],
                         ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'])
        self.assertEqual(value['terminal']['cwd'], self.profile()['home'] + '/workspace')
        self.assertNotIn('OPENAI_API_KEY', value['terminal']['env_passthrough'])
        self.assertNotIn('NO_PROXY', value['terminal']['env_passthrough'])

    def test_model_routes_responses_to_named_local_provider(self):
        value = native_profile(self.profile(), instructions_root='/software/instructions',
                               model='fixture-model')
        self.assertEqual(value['browser'], {'backend': 'browser-use'})
        self.assertEqual(value['model'], {'provider': 'brai-model', 'default': 'fixture-model'})
        self.assertEqual(value['providers']['brai-model'], {
            'base_url': 'http://127.0.0.1:18080/model/v1',
            'transport': 'codex_responses',
        })

    def test_invite_requires_provisioning_and_canonical_telegram(self):
        for field, value in [('status', 'active'), ('telegramId', '00123'), ('telegramId', '-1'),
                             ('profileId', '../profile'), ('id', 'x\nUser=root')]:
            user = {'id': 'user-a', 'profileId': self.profile()['profileId'],
                    'telegramId': '123', 'status': 'provisioning', field: value}
            with self.subTest(field=field), self.assertRaises((ValueError, AttributeError)):
                profile_for_user(user, profile_root='/profiles')

    def test_initial_owner_is_explicit_and_keeps_canonical_id(self):
        value = plan_users('123', 'original-owner', [{'telegramId': '456'}, {'telegramId': '123'}],
                           profile_root='/profiles')
        self.assertEqual(value['profiles'][0]['userId'], 'original-owner')
        self.assertEqual([p['role'] for p in value['profiles']], ['admin', 'user'])
        with self.assertRaises(ValueError):
            plan_users('123', 'original-owner', [{'telegramId': '456'}], profile_root='/profiles')

    def test_system_documents_and_code_helpers_are_bound_read_only(self):
        args = dict(engine_root='/software/engine', runtime_root='/software/runtime',
                    python='/software/python/bin/python3.14', ingress_uid=995,
                    broker_socket='/run/broker.sock', memory_socket='/run/memory.sock',
                    egress_socket='/run/egress.sock', instructions_root='/software/instructions',
                    system_skills_root='/shared/system-skills')
        value = worker_unit(self.profile(), **args, skill_script_dirs=['media/example/scripts'])
        self.assertIn('BindReadOnlyPaths=/shared/system-skills:/opt/brai-profile/system-skills', value)
        self.assertIn('BindReadOnlyPaths=/software/instructions/skill-scripts/media/example/scripts:'
                      '/opt/brai-profile/system-skills/skills/media/example/scripts', value)
        self.assertNotIn('BindPaths=/shared/system-skills', value)
        for relative in ('../foreign/scripts', 'scripts\nEnvironment=BAD=yes', '/absolute/scripts', 'bad%u/scripts'):
            with self.subTest(relative=relative), self.assertRaises(ValueError):
                worker_unit(self.profile(), **args, skill_script_dirs=[relative])

    def test_worker_unit_hides_shared_state_and_uses_installed_python(self):
        value = worker_unit(self.profile(), engine_root='/software/engine', runtime_root='/software/runtime',
                            python='/software/python/bin/python3.14', ingress_uid=995,
                            broker_socket='/run/broker.sock', memory_socket='/run/memory.sock',
                            egress_socket='/run/egress.sock', instance='dev',
                            site_packages='/software/site-packages', instructions_root='/software/instructions')
        self.assertIn('ExecStart=/opt/brai-profile/python/bin/python3.14 -s -P -B -m identity.worker', value)
        self.assertIn('PrivateNetwork=yes', value)
        self.assertIn('Environment=BU_CDP_URL=http://127.0.0.1:19364', value)
        environment = dict(line.removeprefix('Environment=').split('=', 1)
                           for line in value.splitlines() if line.startswith('Environment='))
        runtime = Path(environment['BH_RUNTIME_DIR'])
        self.assertEqual(runtime.parent, Path('/tmp'))
        self.assertEqual(environment['BH_RUNTIME_DIR_SHARED'], '1')
        self.assertTrue(environment['PATH'].startswith('/opt/brai-profile/instructions/bin:'))
        self.assertEqual(environment['HERMES_MEDIA_DOWNLOAD_ROOT'], self.profile()['home'] + '/workspace/downloads')
        sockets = [str(runtime / ('bu-' + name + '.sock')) for name in ('default', 'a' * 64, 'b' * 64)]
        self.assertEqual(len(set(sockets)), 3)
        self.assertTrue(all(len(path.encode()) < 104 for path in sockets))
        self.assertIn('PrivateTmp=yes', value)
        self.assertIn('TemporaryFileSystem=/tmp:rw,nosuid,nodev', value)
        self.assertIn('TemporaryFileSystem=/run:ro /var/lib:ro /opt:ro', value)
        self.assertIn('BindPaths=' + self.profile()['home'], value)
        self.assertIn('BindReadOnlyPaths=/software/pm-bootstrap:/opt/brai-profile/pm', value)
        self.assertNotIn('BindPaths=' + self.profile()['home'] + '/pm:', value)
        self.assertIn('BindPaths=/var/lib/brai-dev/identity/pm-locks/' + self.profile()['profileId'] + '.lock:/opt/brai-profile/pm/installs/', value)
        self.assertIn('/.install.lock\n', value)
        self.assertIn('/software/runtime:/opt/brai-profile/runtime', value)
        self.assertIn('/software/site-packages:/opt/brai-profile/site-packages', value)
        browser = 'brai-hermes-dev-browser-' + self.profile()['profileId'] + '.service'
        for key in ('After', 'Requires', 'BindsTo', 'JoinsNamespaceOf'):
            self.assertIn(key + '=' + browser + '\n', value)
        self.assertIn('brai-hermes-dev-identity-broker.service', value)
        self.assertNotIn('EnvironmentFile=', value)
        self.assertNotIn('docker.sock', value)
        self.assertNotIn('\\n', value)

    def test_telegram_sdk_wins_over_runtime_adapter_package(self):
        import os
        import subprocess
        import tempfile
        with tempfile.TemporaryDirectory() as temp:
            roots = {name: Path(temp) / name for name in ('site', 'engine', 'runtime')}
            for root in roots.values():
                root.mkdir()
            for name, value in (('site', 'sdk'), ('runtime', 'adapter')):
                package = roots[name] / 'telegram'
                package.mkdir()
                (package / '__init__.py').write_text('ORIGIN = ' + repr(value), encoding='utf-8')
            unit = worker_unit(self.profile(), engine_root='/engine', runtime_root='/runtime',
                               python='/python/bin/python', ingress_uid=995,
                               broker_socket='/run/broker', memory_socket='/run/memory',
                               egress_socket='/run/egress', site_packages='/site')
            line = next(line for line in unit.splitlines() if line.startswith('Environment=PYTHONPATH='))
            paths = line.removeprefix('Environment=PYTHONPATH=').split(':')
            mapping = {'/opt/brai-profile/site-packages': str(roots['site']),
                       '/opt/brai-profile/engine': str(roots['engine']),
                       '/opt/brai-profile/runtime/services/hermes': str(roots['runtime'])}
            env = {**os.environ, 'PYTHONPATH': ':'.join(mapping[path] for path in paths)}
            result = subprocess.run([sys.executable, '-P', '-B', '-c',
                                     "import telegram; assert telegram.ORIGIN == 'sdk'"],
                                    cwd=temp, env=env, capture_output=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr.decode())

    def test_window_journal_has_its_own_mount_under_shared_network(self):
        unit = browser_unit(self.profile(), chrome_root='/software/chrome',
                            window_helper='/software/identity/browser_windows.py')
        self.assertIn('TemporaryFileSystem=/run/brai-window-journal:rw,nosuid,nodev,noexec,mode=1777', unit)
        self.assertIn('ExecStartPre=/usr/bin/python3 -ISB /opt/brai-browser-windows.py start', unit)
        self.assertIn('ExecStopPost=/usr/bin/python3 -ISB /opt/brai-browser-windows.py stop', unit)
        with self.assertRaises(ValueError):
            browser_unit(self.profile(), chrome_root='/software/chrome', window_helper='/tmp/a:/b/browser_windows.py')

    def test_browser_owns_network_and_keeps_sandbox(self):
        profile = self.profile()
        value = browser_unit(profile, chrome_root='/software/chrome')
        worker = 'brai-hermes-dev-user-' + profile['profileId'] + '.service'
        self.assertIn('PrivateNetwork=yes\n', value)
        self.assertNotIn(worker, value)
        for key in ('JoinsNamespaceOf=', 'BindsTo=', 'PartOf=', 'Requires=', 'After='):
            self.assertNotIn(key, value)
        self.assertIn('User=' + profile['username'], value)
        self.assertIn('TemporaryFileSystem=/run:ro /var/lib:ro /opt:ro', value)
        self.assertIn('BindPaths=' + profile['home'] + '\n', value)
        self.assertIn('Environment=HOME=' + profile['home'] + '\n', value)
        self.assertIn('Environment=TMPDIR=' + profile['home'] + '/browser/tmp', value)
        self.assertNotIn('/var/lib/brai-browser', value)
        self.assertIn('RestrictNamespaces=user pid net', value)
        self.assertIn('--proxy-server=http://127.0.0.1:18080', value)
        self.assertIn('--proxy-bypass-list=<-loopback>', value)
        self.assertNotIn('--no-sandbox', value)
        self.assertNotIn('docker.sock', value)
        with self.assertRaises(ValueError):
            browser_unit(profile, chrome_root='/software/chrome\nUser=root')

    def test_worker_unit_rejects_operator_path_injection(self):
        with self.assertRaises(ValueError):
            worker_unit(self.profile(), engine_root='/engine\nEnvironment=KEY=bad',
                        runtime_root='/runtime', python='/python/bin/python', ingress_uid=995,
                        broker_socket='/run/broker', memory_socket='/run/memory', egress_socket='/run/egress')

    def test_real_telegram_registration_uses_only_identity_factory(self):
        import importlib.util
        import os
        from types import SimpleNamespace
        from unittest.mock import Mock, patch
        path = Path(__file__).resolve().parents[2] / 'telegram/__init__.py'
        spec = importlib.util.spec_from_file_location('brai_identity_telegram_registration', path)
        module = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = module
        spec.loader.exec_module(module)
        register = Mock()
        context = object()
        with patch.dict(os.environ, {'BRAI_IDENTITY_MODE': 'telegram'}, clear=True), \
                patch.dict(sys.modules, {'identity.native_ingress': SimpleNamespace(register=register)}), \
                patch.object(module.Config, 'from_env', side_effect=AssertionError('legacy owner config read')), \
                patch.object(module, 'TelegramPlugin', side_effect=AssertionError('legacy plugin constructed')):
            module.register(context)
        self.assertEqual(register.call_args.args, (context,))
        self.assertEqual(set(register.call_args.kwargs), {'topic_names', 'topic_rename'})
        self.assertTrue(callable(register.call_args.kwargs['topic_names'].topic_update))
        self.assertTrue(callable(register.call_args.kwargs['topic_rename'].rename_arguments))
        self.assertEqual(register.call_count, 1)

    def test_parent_runner_rejects_legacy_mode_before_native_import(self):
        import os
        from unittest.mock import patch
        from identity.parent_runner import main
        with patch.dict(os.environ, {'BRAI_IDENTITY_MODE': 'legacy'}, clear=True):
            with self.assertRaises(PermissionError):
                main()

    def test_registry_requires_real_separate_accounts(self):
        p = self.profile()
        value = registry({'profiles': [p]}, {p['username']: {'uid': 1234, 'gid': 1234}}, active=True)
        self.assertEqual(value['profiles']['1234']['workerSocket'], p['home'] + '/control/worker.sock')
        self.assertEqual(value['profiles']['1234']['status'], 'active')
        with self.assertRaises(ValueError):
            registry({'profiles': [p]}, {p['username']: {'uid': 0, 'gid': 1234}})


if __name__ == '__main__':
    unittest.main()
