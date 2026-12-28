# ABOUTME: Проверяет границу персонального исполнителя на временных проектах и квитанциях.
# ABOUTME: Отдельный процесс получает команду только после живой проверки роли на контрольной точке.
import asyncio
import fcntl
import errno
import io
from contextlib import closing, ExitStack
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch
import uuid

from services.hermes.identity import project_execution as runtime, project_execution_command as command


OWNER = {'userId': 'synthetic-owner', 'profileId': 'synthetic-profile', 'role': 'user', 'generation': 1}
VOLUME = '66fc671d-c094-4cd7-ad8b-3f28f1e40b4e'


class ProjectStorageTest(unittest.TestCase):
    def test_citations_only_from_installed_bundle(self):
        target = '/opt/brai-profile/skills/research/grounded-citations/scripts'
        with tempfile.TemporaryDirectory() as folder:
            module = Path(folder) / 'runtime/services/hermes/identity/project_execution_command.py'
            module.parent.mkdir(parents=True)
            module.touch()
            source = Path(folder) / 'skills/research/grounded-citations/scripts'
            source.mkdir(parents=True)
            for name in ('sources.py', '_hermes_home.py', 'citation_ledger.py',
                         'citation_reports.py', 'citation_provenance.py'):
                (source / name).touch(mode=0o444)
            with self.assertRaises(PermissionError):
                runtime.citation_mount(module)
            real = Path.lstat
            def installed(path):
                info = real(path)
                return SimpleNamespace(st_mode=info.st_mode, st_uid=0)
            with patch.object(runtime, '_protected_directory') as protect, patch.object(Path, 'lstat', installed):
                self.assertEqual(runtime.citation_mount(module), f'BindReadOnlyPaths={source}:{target}')
                protect.assert_called_once_with(source)
                (source / 'extra').touch()
                with self.assertRaises(PermissionError):
                    runtime.citation_mount(module)
                (source / 'extra').unlink()
                (source / 'sources.py').unlink()
                (source / 'sources.py').symlink_to(module)
                with self.assertRaises(PermissionError):
                    runtime.citation_mount(module)

    def test_release_process_isolates_project_roots_accounts_and_units(self):
        script = """
from services.hermes.identity import project_execution as e, project_compose as c, project_publication as p
from services.hermes.identity import storage_project_file as f, project_compose_runtime as docker
assert docker.ENGINE_SOCKET == 'api.sock'
assert len(bytes(docker.DOCKER / ('f' * 64) / docker.ENGINE_SOCKET)) <= 107
assert len(bytes(p.EDGE / ('f' * 64 + '.sock'))) <= 107
from services.hermes.identity.project_compose_spec import identity_key
assert e.installed_instance({'registryPath':'/etc/brai-release/identity/registry.json'})
assert not e.installed_instance({'registryPath':'/etc/brai-dev/identity/registry.json'})
assert not e.installed_instance({'registryPath':'/etc/brai/identity/registry.json'})
for path in [e.STORAGE,e.SANDBOX,e.SETTINGS,c.STATE,p.CONFIG,p.ACTIVE,p.EDGE,p.BACKENDS,f.OPERATOR,f.LEDGER]:
    assert 'release' in str(path) and 'dev' not in str(path), path
print(e.scope(%r)[0], identity_key('synthetic-owner','one'), e.SLICE)
""" % OWNER
        import subprocess
        from services.hermes.identity.project_compose_spec import identity_key
        result = subprocess.check_output([sys.executable, '-B', '-c', script],
            cwd=Path(__file__).resolve().parents[4], env={**os.environ,'BRAI_IDENTITY_INSTANCE':'release'}, text=True)
        from services.hermes.identity import project_compose_runtime as docker
        self.assertEqual(docker.ENGINE_SOCKET, 'docker.sock')
        self.assertLessEqual(len(bytes(docker.DOCKER / ('f' * 64) / docker.ENGINE_SOCKET)), 107)
        account, app, group = result.strip().split()
        self.assertNotEqual(runtime.scope(OWNER)[0], account)
        self.assertNotEqual(identity_key('synthetic-owner','one'), app)
        self.assertNotEqual(runtime.SLICE, group)

    def test_roles_and_identity_are_distinct(self):
        account, key = runtime.scope(OWNER)
        self.assertTrue(account.startswith('bproj-'))
        self.assertNotEqual(runtime.scope({**OWNER, 'userId': 'synthetic-other'}), (account, key))
        for change in ({'role': 'guest'}, {'role': 'welcome'}, {'generation': None}, {'userId': ''}):
            with self.subTest(change=change), self.assertRaises(PermissionError):
                runtime.scope({**OWNER, **change})

    def test_persistent_projects_in_separate_owner_roots(self):
        with tempfile.TemporaryDirectory() as folder:
            for number in (1, 2):
                root = Path(folder) / str(number)
                root.mkdir()
                name = 'project-' + str(number)
                for _ in range(2):
                    self.assertEqual(command.operate(root, {'action':'create', 'project':name}), {'project':name})
                (root/name/'source.py').write_text(str(number))
            for number in (1, 2):
                root = Path(folder) / str(number)
                name, = command.operate(root, {'action':'list'})['projects']
                self.assertEqual((root/name/'source.py').read_text(), str(number))

    def test_storage_boundary_reports_personal_quota_or_full_device(self):
        for number, reason in ((errno.EDQUOT, 'OWNER_QUOTA_EXCEEDED'), (errno.ENOSPC, 'STORAGE_FULL')):
            with self.subTest(number=number), ExitStack() as stack:
                stack.enter_context(patch.object(command.os, 'getuid', return_value=1234))
                stack.enter_context(patch.object(command.os, 'geteuid', return_value=1234))
                stack.enter_context(patch.object(command.os, 'umask'))
                stack.enter_context(patch.object(command, 'operate', side_effect=OSError(number, 'fixture')))
                stack.enter_context(patch.object(sys, 'argv', ['project_command.py']))
                stack.enter_context(patch.object(sys, 'stdin', io.StringIO('{"action":"create","project":"demo"}')))
                stack.enter_context(patch.object(sys, 'stdout', io.StringIO()))
                stderr = stack.enter_context(patch.object(sys, 'stderr', io.StringIO()))
                with self.assertRaises(SystemExit):
                    command.main()
                self.assertEqual(stderr.getvalue().splitlines()[0], reason)

    def test_node_mount_rejects_arbitrary_host_directories(self):
        for path in ('/opt', '/usr/local', '/opt/node-latest', '/home/user/node'):
            with self.subTest(path=path), self.assertRaises(ValueError):
                runtime.verify_node(path)

    def test_project_must_be_single_ordinary_owned_directory(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root/'alias').symlink_to(root)
            self.assertEqual(command.operate(root, {'action':'list'}), {'projects':[]})
            with self.assertRaises(OSError):
                command.operate(root, {'action':'create','project':'alias'})
            for name in ('../unknown', '/project', '.hidden', 'a/b', 'x\x00'):
                with self.subTest(name=name), self.assertRaises(ValueError):
                    command.operate(root, {'action':'create', 'project':name})
            self.assertFalse((root/'unknown').exists())

    def test_aggregated_resource_policy_is_checked_on_the_owner_slice(self):
        name = 'braiproject-' + runtime.scope(OWNER)[1] + '.slice'
        for memory, cpu, allowed in (('4294967296', '1s', True), ('infinity', '1s', False),
                                     ('4294967296', 'infinity', False)):
            properties = f'CPUQuotaPerSecUSec={cpu}\nMemoryMax={memory}\nLoadState=loaded\n'
            with patch.object(runtime.subprocess, 'check_output', return_value=properties) as show:
                if allowed:
                    runtime.verify_slice(name)
                else:
                    with self.assertRaises(PermissionError):
                        runtime.verify_slice(name)
                self.assertIn(name, show.call_args.args[0])

    def test_revocation_lock_and_generation_gate_dispatch(self):
        key = runtime.scope(OWNER)[1]
        with tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
            base = Path(folder)
            grants = base/'project-grants'
            grants.mkdir()
            lockfile = grants/(key+'.lock')
            lockfile.touch(mode=0o600)
            stack.enter_context(patch.object(runtime, 'SETTINGS', base/'project-runner.json'))
            stack.enter_context(patch.object(runtime, '_protected_directory'))
            fstat = os.fstat
            def fixture_stat(fd):
                info = fstat(fd)
                return SimpleNamespace(st_mode=info.st_mode, st_uid=0, st_nlink=info.st_nlink)
            stack.enter_context(patch.object(runtime.os, 'fstat', fixture_stat))
            grant = stack.enter_context(patch('services.hermes.identity.broker.protected_json', return_value=OWNER))
            held = runtime.admission_lock(key, OWNER)
            try:
                with lockfile.open() as admin, self.assertRaises(BlockingIOError):
                    fcntl.flock(admin, fcntl.LOCK_EX | fcntl.LOCK_NB)
            finally:
                os.close(held)
            with lockfile.open() as admin:
                fcntl.flock(admin, fcntl.LOCK_EX | fcntl.LOCK_NB)
                with self.assertRaises(BlockingIOError):
                    runtime.admission_lock(key, OWNER)
            changed = {**OWNER, 'generation':2, 'appliedGeneration':1}
            os.close(runtime.admission_lock(key, changed))
            grant.return_value = {**OWNER, 'generation':2}
            with self.assertRaises(PermissionError):
                runtime.admission_lock(key, changed)
            with self.assertRaises(PermissionError):
                runtime.admission_lock(key, OWNER)

    def test_reconstructed_receipts_keep_duplicate_run_closed(self):
        with tempfile.TemporaryDirectory() as folder:
            primary, restore = (Path(folder)/part for part in ('source.sqlite3', 'backup.sqlite3'))
            key = runtime.scope(OWNER)[1]
            token = str(uuid.uuid4())
            self.assertIsNone(runtime._reserve(primary, key, token, 'hash'))
            runtime._finish(primary, key, token, 0)
            pending = str(uuid.uuid4())
            self.assertIsNone(runtime._reserve(primary, key, pending, 'other-hash'))
            with closing(sqlite3.connect(primary)) as source, closing(sqlite3.connect(restore)) as target:
                source.backup(target)
                self.assertEqual(target.execute('PRAGMA integrity_check').fetchone(), ('ok',))
            self.assertEqual(runtime._reserve(restore, key, token, 'hash')['state'], 'already_finished')
            self.assertEqual(runtime._reserve(restore, key, pending, 'other-hash')['state'], 'outcome_unknown')

    def test_project_volume_requires_exact_xfs_mount_with_quota(self):
        root = runtime.STORAGE/'projects'/'k'
        normal = {'target':str(runtime.STORAGE), 'fsroot':'/', 'fstype':'xfs', 'uuid':VOLUME,
                  'options':'rw,nodev,nosuid,prjquota'}
        for change in ({}, {'fstype':'ext4'}, {'options':'rw,nodev,nosuid'}, {'target':str(root)}, {'uuid':str(uuid.uuid4())}):
            with patch.object(runtime.subprocess, 'check_output',
                              return_value=json.dumps({'filesystems':[{**normal, **change}]})) as find:
                if not change:
                    runtime.verify_volume(root, VOLUME)
                else:
                    with self.subTest(change=change), self.assertRaises(PermissionError):
                        runtime.verify_volume(root, VOLUME)
                self.assertIn(str(root), find.call_args.args[0])


class ProjectRunTest(unittest.IsolatedAsyncioTestCase):
    real_properties = staticmethod(runtime.unit_properties)

    def setUp(self):
        self.context = ExitStack()
        self.addCleanup(self.context.close)
        base = Path(self.context.enter_context(tempfile.TemporaryDirectory()))
        self.db = base/'receipts.sqlite3'
        self.projects = base/'projects'
        self.projects.mkdir()
        self.launches = 0
        usage = {'usedBytes':22, 'limitBytes':5000000000, 'availableBytes':4999999978}
        self.broker = SimpleNamespace(config={}, authorize=AsyncMock(return_value=dict(OWNER)),
                                      control=SimpleNamespace(call=AsyncMock(return_value=usage)))
        self.spawn = asyncio.create_subprocess_exec
        self.context.enter_context(patch.object(runtime, 'load_settings', return_value={}))
        self.context.enter_context(patch.object(runtime, 'unit_properties', return_value=[]))
        self.context.enter_context(patch.object(runtime, 'admission_lock', side_effect=lambda *_: os.open(os.devnull, os.O_RDONLY)))
        self.context.enter_context(patch('services.hermes.identity.broker._secure_login_state_path', return_value=str(self.db)))
        self.context.enter_context(patch.object(runtime.asyncio, 'create_subprocess_exec', self.spawn_test_process))

    async def spawn_test_process(self, *args, **kwargs):
        if args[:2] == ('/usr/bin/systemctl', 'stop'):
            return await self.spawn('/usr/bin/true', **kwargs)
        self.assertEqual(args[0], '/usr/bin/systemd-run')
        self.assertEqual(args[-1], '/project_command.py')
        self.last_args = args
        self.launches += 1
        # Separate unprivileged subprocess with ordinary pipe framing. No system manager or network calls.
        source = ('import json,sys;from pathlib import Path;from services.hermes.identity.project_execution_command import operate;'
                  'print("BRAI_PROJECT_READY",flush=True);q=json.load(sys.stdin);'
                  'print(json.dumps(operate(Path(sys.argv[1]),q)))')
        return await self.spawn(sys.executable, '-B', '-c', source, str(self.projects), **kwargs)

    async def request(self, params):
        return await runtime.request(self.broker, os.getuid(), dict(OWNER), params)

    async def test_only_explicit_citation_script_requests_get_the_readonly_mount(self):
        source = '/opt/brai-profile/skills/research/grounded-citations/scripts/sources.py'
        helper = Path(runtime.__file__).resolve().with_name('project_execution_command.py')
        owner = SimpleNamespace(pw_uid=43210, pw_gid=43210)
        directory = runtime.STORAGE / 'projects' / runtime.scope(OWNER)[1]
        real_lstat = Path.lstat

        def metadata(path):
            if path == directory:
                return SimpleNamespace(st_uid=43210, st_gid=43210, st_mode=0o040700)
            if path == helper:
                return SimpleNamespace(st_uid=0, st_mode=0o100444)
            return real_lstat(path)

        with (patch.object(runtime, 'citation_mount', return_value='BindReadOnlyPaths=/fixed:/skill') as mount,
              patch.object(runtime, 'unit_properties', self.real_properties),
              patch.object(runtime, 'load_settings', return_value={'volumeUuid': VOLUME}),
              patch.object(runtime, 'verify_slice'), patch.object(runtime, 'verify_volume'),
              patch.object(runtime, '_protected_directory'), patch.object(Path, 'lstat', metadata),
              patch.object(runtime.pwd, 'getpwnam', return_value=owner),
              patch.object(runtime.os, 'getgrouplist', return_value=[43210])):
            await self.request({'action':'create', 'project':'demo'})
            for path in (source + '.bak', '/tmp/sources.py', source):
                await self.request({'action':'run', 'project':'demo', 'requestId':str(uuid.uuid4()),
                                    'argv':['/usr/bin/true', path]})
                self.assertEqual('--property=BindReadOnlyPaths=/fixed:/skill' in self.last_args, path == source)
            mount.assert_called_once_with(helper)

    async def test_run_preserves_state_and_has_one_receipt_across_reopen(self):
        create = {'action':'create','project':'demo'}
        self.assertEqual(await self.request(create), {'project':'demo'})
        cmd = {'action':'run','project':'demo','requestId':str(uuid.uuid4()),
               'argv':['/bin/sh', '-c', 'echo built > result && echo done && echo message >&2']}
        result = await self.request(cmd)
        self.assertEqual((result['exitCode'],result['stdout'],result['stderr'],result['truncated']),
                         (0,'done\n','message\n',False))
        self.assertEqual((self.projects/'demo/result').read_text(), 'built\n')
        self.assertTrue((self.projects/'demo/.tmp').is_dir())
        prior = await self.request(cmd)
        self.assertEqual(prior, {'state':'already_finished', 'requestId':cmd['requestId'], 'exitCode':0})
        self.assertEqual(self.launches, 2)
        with self.assertRaises(ValueError):
            await self.request({**cmd,'argv':['/bin/true']})
        self.assertEqual(self.launches, 2)
        with closing(sqlite3.connect(self.db)) as db:
            dump = ''.join(db.iterdump())
        self.assertNotIn('echo built', dump)
        self.assertNotIn('message', dump)

    async def test_failed_build_includes_measured_quota(self):
        await self.request({'action':'create', 'project':'demo'})
        cmd = {'action':'run', 'project':'demo', 'requestId':str(uuid.uuid4()), 'argv':['/bin/false']}
        result = await self.request(cmd)
        self.assertEqual(result['exitCode'], 1)
        self.assertEqual(result['storage']['usedBytes'], 22)
        self.broker.control.call.assert_awaited_once_with('storage.usage', {'uid':os.getuid()})
        self.broker.control.call.side_effect = ConnectionError()
        result = await self.request({**cmd, 'requestId':str(uuid.uuid4())})
        self.assertEqual(result['exitCode'], 1)
        self.assertNotIn('storage', result)

    async def test_turn_revoked_before_release_never_executes_and_can_retry(self):
        await self.request({'action':'create','project':'demo'})
        cmd = {'action':'run', 'project':'demo', 'requestId':str(uuid.uuid4()), 'argv':['/bin/sh', '-c', 'echo ok > built']}
        self.broker.authorize.return_value = {**OWNER, 'role':'guest', 'generation':2}
        with self.assertRaises(PermissionError):
            await self.request(cmd)
        self.assertFalse((self.projects/'demo/built').exists())
        self.broker.authorize.return_value = dict(OWNER)
        self.assertEqual((await self.request(cmd))['state'], 'finished')
        self.assertEqual((self.projects/'demo/built').read_text(), 'ok\n')

    async def test_unconfirmed_reservation_cannot_repeat(self):
        key = runtime.scope(OWNER)[1]
        token = str(uuid.uuid4())
        self.assertIsNone(runtime._reserve(self.db, key, token, 'digest'))
        self.assertEqual(runtime._reserve(self.db, key, token, 'digest'), {'state':'outcome_unknown', 'requestId':token})

    async def test_malformed_request_is_rejected_before_launch(self):
        for opts in ({'action':'run','project':'demo','argv':['/bin/true']},
                     {'action':'create','project':'demo','requestId':None},
                     {'action':'run','project':'demo','requestId':str(uuid.uuid4()),'argv':['\x00']},
                     {'action':'run','project':'demo','requestId':str(uuid.uuid4()),'argv':'/bin/true'}):
            with self.subTest(opts=opts), self.assertRaises(ValueError):
                await self.request(opts)
        self.assertEqual(self.launches, 0)

    async def test_output_remains_within_the_existing_json_frame(self):
        data = b'\x00' * runtime.MAX_FRAME
        stream = asyncio.StreamReader()
        stream.feed_data(data)
        stream.feed_eof()
        text, cut = await runtime._output(stream)
        self.assertTrue(cut)
        self.assertLess(len(json.dumps({'stdout':text,'stderr':text}).encode()),runtime.MAX_FRAME)


if __name__ == '__main__':
    unittest.main()
