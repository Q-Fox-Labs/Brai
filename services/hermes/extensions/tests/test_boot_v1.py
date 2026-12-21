# ABOUTME: Запускает настоящие правила инструментов в отдельном процессе для каждой роли.
# ABOUTME: Подменяет подтверждение личности, системные каталоги и настройки локального STT.
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


def bootstrap(role):
    """Проверить загрузку адаптеров до запуска шлюза и запрет действия без разрешения."""
    from identity import worker, skills, native_policy as policy
    from files import native
    home = Path(os.environ['HOME'])
    product = Path(os.environ['HERMESCUSTOM_ROOT']).parent
    with (patch.object(skills, 'system_root', return_value=home / 'common'),
          patch.object(skills, 'protected_root'), patch.object(skills, 'BUNDLED_SKILLS', home / 'bundled')):
        skills.install_policy()
    sys.modules['brai_files'] = native
    config = {'stt': {'enabled': True, 'provider': 'brai_local_ai',
                      'providers': {'brai_local_ai': {'type': 'command'}}}}

    def fixture_path(value, *args):
        return {'/opt/brai-profile/runtime/services/hermes/telegram': product / 'telegram',
                '/opt/brai-profile/profile-config.json': home / 'config.json'}.get(str(value), Path(value, *args))

    (home / 'config.json').write_text('{}')
    state = {'role': role, 'isolatedProjectExecution': True}
    with (patch.object(policy, 'Path', side_effect=fixture_path), patch.object(policy, 'bootstrap_state', return_value=state),
          patch.object(policy, 'protected_config', return_value=config)):
        assert policy.install(cold_start=True)
    from agent import tool_executor
    from speech.transcription import transcriber
    assert worker.Worker and policy.role_state() == role
    assert transcriber._load_stt_config()['provider'] == 'brai_local_ai'
    with patch.object(policy, 'execution_grant', return_value=None):
        call = SimpleNamespace(blocked=False)
        result = tool_executor._dispatch_authorized_once(
            None, call, SimpleNamespace(name='terminal', args={}), execute=None, scope_block=None,
            display_index=0, begin_execution=None, authorization_gate=None, emit_tool_start=False)
        assert call.blocked and 'error' in result


@unittest.skipUnless(os.environ.get('BRAI_UPGRADE_ENGINE'), 'Нужна полная сборка Hermes v1')
class BootstrapTests(unittest.TestCase):
    def test_user_and_guest(self):
        for role in ('user', 'guest'):
            with self.subTest(role=role), tempfile.TemporaryDirectory() as directory:
                env = dict(os.environ, HOME=directory, HERMES_HOME=directory,
                           BRAI_IDENTITY_MODE='worker', BRAI_DIALOGUES_REQUIRED='1')
                subprocess.run([sys.executable, '-sPB', __file__, role], env=env, check=True)


if __name__ == '__main__' and sys.argv[1:] in (['user'], ['guest']):
    bootstrap(sys.argv[1])
