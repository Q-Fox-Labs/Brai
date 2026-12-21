# ABOUTME: Проверяет переносимые части Hermes 1 на чистом архиве целевого коммита.
# ABOUTME: Копия изолирована от профилей и от родительского Git-дерева Brai.
"""Запускать интерпретатором с зависимостями целевого Hermes. См. README расширений."""
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
REVISION = 'a6a705983d77be85fa50121eb5f7768f4f6c321d'
REPOSITORY = os.environ.get('BRAI_UPGRADE_REPOSITORY')
PATCHES = ('runtime-isolation.patch', 'memory-recall.patch', 'profile-defaults.patch',
           'consent.patch', 'turn-request-budget.patch', 'core.patch', 'files.patch',
           'notices.patch', 'identity.patch')


@unittest.skipUnless(REPOSITORY, 'Укажите BRAI_UPGRADE_REPOSITORY с объектами Hermes 1')
class UpgradeTests(unittest.TestCase):
    def test_clean_archive_and_contracts(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            engine, home = root / 'engine', root / 'home'
            engine.mkdir()
            home.mkdir()
            fixtures = root / 'fixtures'
            fixtures.mkdir()
            (fixtures / 'identity').symlink_to(ROOT.parent / 'identity', target_is_directory=True)
            (fixtures / 'files').symlink_to(ROOT.parent / 'files', target_is_directory=True)
            (fixtures / 'brai_files.py').write_text(
                'from files import native\ndef __getattr__(name):\n    return getattr(native, name)\n')
            env = dict(PATH='/usr/bin:/bin', HOME=str(home), HERMES_HOME=str(home),
                       PYTHONPATH=os.pathsep.join(map(str, (engine, fixtures))),
                       BRAI_QUOTA_NATIVE_ENGINE=str(engine), BRAI_SCHEDULED_NATIVE_ENGINE=str(engine), GIT_CEILING_DIRECTORIES=str(root),
                       BRAI_NATIVE_ENGINE=str(engine), HERMES_TEST_ENGINE=str(engine),
                       HERMESCUSTOM_ROOT=str(ROOT), BRAI_UPGRADE_ENGINE=str(engine))
            with tempfile.TemporaryFile() as archive:
                subprocess.run(['git', '--no-replace-objects', '-C', str(Path(REPOSITORY).resolve()),
                                'archive', REVISION], stdout=archive, env=env, check=True)
                archive.seek(0)
                with tarfile.open(fileobj=archive) as files:
                    files.extractall(engine, filter='data')
            for name in PATCHES:
                path = ROOT / 'patches/v1' / name
                subprocess.run(['git', 'apply', '--check', path], cwd=engine, env=env, check=True)
                subprocess.run(['git', 'apply', path], cwd=engine, env=env, check=True)
            for test in ('tests/test_runtime_isolation.py', 'tests/test_native_memory.py',
                         'plugins/memos-rest/tests/test_recall_delivery.py', 'tests/test_memory_scope_v1.py',
                         'tests/test_native_conversation.py', 'tests/test_consent_v1.py',
                         'tests/test_native_turn_budget.py', 'tests/test_identity_v1.py',
                         '../identity/tests/test_native_scheduled_messages.py',
                         'tests/test_notices_v1.py'):
                with self.subTest(test=test):
                    file = ROOT / test
                    self.assertTrue(file.is_file(), test)
                    subprocess.run([sys.executable, '-sPB', '-m', 'unittest', 'discover',
                                    '-s', file.parent, '-p', file.name], cwd=engine, env=env, check=True)


if __name__ == '__main__':
    unittest.main()
