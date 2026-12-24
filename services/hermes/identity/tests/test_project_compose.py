# ABOUTME: Exercise owner app restoration, managed volumes and public routing eligibility on temporary data.
# ABOUTME: The Compose config check uses the installed client with an unavailable local socket and never creates containers.
import asyncio
from copy import deepcopy
import json
import os
from pathlib import Path
import shutil
import sqlite3
import socketserver
import threading
from http.server import BaseHTTPRequestHandler
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from services.hermes.identity import project_compose as apps
from services.hermes.identity import project_compose_runtime as runtime
from services.hermes.identity import project_compose_engine as engine
from services.hermes.identity.project_compose_spec import compile_manifest


OWNER = {'userId':'example-owner', 'profileId':'example-profile', 'generation':3, 'role':'admin', 'uid':1100}
MANIFEST = {'services':{'db':{'image':'postgres:16', 'volumes':['pgdata:/var/lib/postgresql/data'],
                               'environment':{'POSTGRES_DB':'sample'}},
                       'site':{'image':'example-site:dev', 'depends_on':['db'],
                               'command':['run','literal ${HOME}'], 'environment':{'EXAMPLE':'${USER}'}}},
            'volumes':{'pgdata':{}}}
FIRST = 'fd3dea63-5afa-4632-9556-bd977793c702'
SECOND = '7c68806e-0e47-4d62-b23d-8dcb9d530828'


class ManifestTests(unittest.TestCase):
    def test_private_stack_with_named_data_and_known_http_socket(self):
        out = json.loads(compile_manifest(MANIFEST, 'site', '/assigned', 'tag'))
        self.assertEqual(out['networks']['default'], {'internal':True})
        self.assertEqual(out['volumes'], {'pgdata':{}})
        db = out['services']['db']
        self.assertEqual(db['volumes'][0], {'type':'volume','source':'pgdata','target':'/var/lib/postgresql/data','read_only':False})
        site = out['services']['site']
        self.assertEqual(site['user'], '0:0')
        self.assertEqual(site['volumes'], [{'type':'bind','source':'/assigned','target':'/run/brai-app',
                                          'bind':{'create_host_path':False,'propagation':'rprivate'}}])
        for service in out['services'].values():
            self.assertEqual(service['pull_policy'], 'never')
            self.assertEqual(service['restart'], 'no')
            self.assertNotIn('ports', service)

    def test_local_compose_v2_accepts_manifest_and_preserves_literal_user_input(self):
        if not shutil.which('docker'):
            self.skipTest('Docker CLI unavailable')
        if subprocess.run(['docker','compose','version'], capture_output=True).returncode:
            self.skipTest('Docker Compose unavailable')
        with tempfile.TemporaryDirectory() as td:
            data = compile_manifest(MANIFEST, 'site', td, 'fixture')
            result = subprocess.run(['/usr/bin/docker', '--host=unix://' + td + '/unavailable.sock', 'compose',
                '--project-name', 'fixture', '--env-file', '/dev/null', '--project-directory', '/',
                '-f', '-', 'config', '--format', 'json'], input=data, capture_output=True,
                env={**runtime.PATH_ENV,'DOCKER_CONFIG':td,'COMPOSE_DISABLE_ENV_FILE':'1','USER':'test-interpolation-must-not-escape'})
            self.assertEqual(result.returncode, 0, result.stderr.decode())
            spec = json.loads(result.stdout)
            self.assertEqual(spec['volumes']['pgdata']['name'], 'fixture_pgdata')
            self.assertTrue(spec['networks']['default']['internal'])
            # The canonical config escapes a literal dollar for another Compose parser.
            self.assertEqual(spec['services']['site']['environment']['EXAMPLE'], '$${USER}')
            self.assertNotIn(b'test-interpolation-must-not-escape',result.stdout)

    def test_manifest_lists_only_supported_owner_resources(self):
        for key, val in (('ports',['8080:80']),('privileged',True),('network_mode','host'),('devices',['fixture']),
                         ('env_file','other.env'),('extends',{'service':'other'}),('build','.'),('volumes_from',['other'])):
            sample=deepcopy(MANIFEST)
            sample['services']['site'][key] = val
            with self.subTest(key=key), self.assertRaises(ValueError):
                compile_manifest(sample, 'site', '/assigned', 'tag')
        for mounts in (['unregistered:/var/lib'], ['/outside:/data'], ['pgdata:/proc'], ['pgdata:/run/brai-app']):
            sample=deepcopy(MANIFEST)
            sample['services']['site']['volumes']=mounts
            with self.assertRaises(ValueError):
                compile_manifest(sample,'site','/assigned','tag')
        sample=deepcopy(MANIFEST)
        sample['volumes']['pgdata']={'external':True}
        with self.assertRaises(ValueError):
            compile_manifest(sample,None,'/assigned','tag')

    def test_non_root_web_container_does_not_match_owner_peer(self):
        value=deepcopy(MANIFEST)
        value['services']['site']['user']='1000'
        with self.assertRaises(ValueError):
            compile_manifest(value,'site','/assigned','tag')


class RuntimeTests(unittest.IsolatedAsyncioTestCase):
    def service(self):
        app = runtime.Runtime.__new__(runtime.Runtime)
        app.account = SimpleNamespace(pw_uid=80123,pw_gid=80123)
        app.key = 'f' * 64
        app.profile = OWNER
        app.project = 'demo'
        app.settings = {'volumeUuid':'fixture'}
        app.name = 'brai-example'
        app.unit = app.name+'.service'
        return app

    async def test_compose_connects_only_to_verified_rootless_socket_and_preserves_other_volumes(self):
        app = self.service()
        path = Path('/run/example/rootless.sock')
        standard = b'["name=seccomp","name=rootless"]|' + os.fsencode(runtime.execution.STORAGE/'docker'/app.key/'engine') + b'\n'
        command = AsyncMock(side_effect=[(0,standard,b'',False),(0,b'',b'',False)])
        with patch.object(runtime,'_docker_socket',return_value=path), patch.object(runtime,'_verify_peer',AsyncMock()) as peer, \
                patch.object(runtime,'_command',command), patch.object(runtime.execution,'verify_volume') as verify, \
                patch.object(runtime,'_verify_data_root'):
            await app.stop('compose',{'manifest':MANIFEST},remove_containers=True)
        peer.assert_awaited_once_with(path,app.account)
        verify.assert_called_once_with(runtime.execution.STORAGE/'docker'/app.key/'engine','fixture')
        for call in command.await_args_list:
            self.assertIn('--host=unix://'+str(path),call.args[0])
            self.assertIs(call.kwargs['account'],app.account)
            self.assertEqual(call.kwargs['env']['DOCKER_CONFIG'],'/nonexistent')
        action=command.await_args_list[-1]
        self.assertIn(app.name,action.args[0])
        self.assertEqual(action.args[0][-2:],['down','--remove-orphans'])
        self.assertNotIn('--volumes',action.args[0])

    def test_private_quota_root_remains_closed_when_dockerd_sets_its_graph_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            owner_root = Path(tmp) / 'owner'
            project = Path(tmp) / 'projects'
            owner_root.mkdir(mode=0o700)
            project.mkdir()
            account = SimpleNamespace(pw_uid=os.getuid(), pw_gid=os.getgid())
            graph = owner_root / 'engine'
            with patch.object(runtime.execution, '_protected_directory'), patch.object(runtime, '_quota', return_value=123):
                self.assertFalse(runtime._verify_data_root(project, owner_root, account))
                graph.mkdir(mode=0o700)
                for mode in (0o700, 0o710):
                    graph.chmod(mode)
                    self.assertTrue(runtime._verify_data_root(project, owner_root, account))
                owner_root.chmod(0o710)
                with self.assertRaises(PermissionError):
                    runtime._verify_data_root(project, owner_root, account)
                owner_root.chmod(0o700)
                graph.chmod(0o755)
                with self.assertRaises(PermissionError):
                    runtime._verify_data_root(project, owner_root, account)
                graph.chmod(0o710)
                with patch.object(runtime, '_quota', side_effect=[123, 123, 124]), self.assertRaises(PermissionError):
                    runtime._verify_data_root(project, owner_root, account)
                (owner_root / 'unexpected').touch()
                with self.assertRaises(PermissionError):
                    runtime._verify_data_root(project, owner_root, account)

    async def test_restarting_http_stack_resets_only_the_reserved_listener_after_stop(self):
        app = self.service()
        spec = {'manifest':MANIFEST,'webService':'site'}
        calls = []
        async def compose(_, action):
            calls.append(action)
        with patch.object(app, 'project_ready'), patch.object(app, '_ensure_engine', AsyncMock()), \
                patch.object(app, '_check_image_mounts', AsyncMock()), patch.object(app, '_compose', compose), \
                patch.object(app, '_stop_containers',
                AsyncMock(side_effect=lambda: calls.append('stop'))), patch.object(runtime, '_clear_backend',
                side_effect=lambda *_: calls.append('clear')):
            await app.start('compose', spec, FIRST)
        self.assertEqual(calls[0], 'stop')
        self.assertEqual(calls[1], 'clear')
        self.assertEqual(calls[2][0], 'up')

    async def test_refuses_system_daemon_before_compose(self):
        app=self.service()
        for info in [b'[]|/var/lib/docker', b'["name=rootless"]|/var/lib/docker',
                     b'["name=rootless"]|' + os.fsencode(runtime.execution.STORAGE/'docker'/app.key)]:
            command=AsyncMock(return_value=(0,info,b'',False))
            with patch.object(runtime,'_docker_socket',return_value=Path('/fixture')), \
                    patch.object(runtime,'_verify_peer',AsyncMock()), patch.object(runtime,'_command',command):
                with self.assertRaises(PermissionError):
                    await app.stop('compose',{'manifest':MANIFEST},remove_containers=True)
            self.assertEqual(command.await_count,1)

    async def test_image_declared_data_always_has_a_named_owner_volume(self):
        app = self.service()
        spec = {'manifest':{'services':{'db':{'image':'db','volumes':['pgdata:/data']}},'volumes':{'pgdata':{}}}}
        inspect = AsyncMock(return_value=(0,b'{"/data":{}}',b'',False))
        with patch.object(app,'_docker_client',AsyncMock(return_value=(['/usr/bin/docker'],{}))), \
                patch.object(runtime,'_command',inspect):
            await app._check_image_mounts(spec)
            del spec['manifest']['services']['db']['volumes']
            with self.assertRaises(ValueError):
                await app._check_image_mounts(spec)

    async def test_application_uses_shared_sandbox_and_fixed_socket_mount(self):
        app=self.service()
        runner=AsyncMock(return_value=(0,b'',b'',False))
        with patch.object(app,'project_ready'), patch.object(runtime,'check_grant'), \
                patch.object(app,'_unit_state',AsyncMock(return_value={'state':'stopped'})), \
                patch.object(runtime,'_command',runner), patch.object(runtime,'prepare_backend',return_value=Path('/assigned/project')), \
                patch.object(runtime.execution,'unit_properties',return_value=['PrivateNetwork=yes','User=bproj-fixture']) as shared:
            await app.start('app',{'command':['/usr/bin/sample','literal$arg','space here']},FIRST)
        shared.assert_called_once_with(OWNER,app.settings)
        args=runner.await_args.args[0]
        self.assertIn('--property=BindPaths=/assigned/project:/run/brai-app',args)
        self.assertIn('--property=PrivateNetwork=yes',args)
        self.assertIn('--unit=brai-example.service',args)
        self.assertEqual(args[-5:],['--run','demo','/usr/bin/sample','literal$arg','space here'])
        self.assertIn('--expand-environment=no',args)
        self.assertIn('--property=ExecStartPre=/usr/bin/rm -f -- /run/brai-app/http.sock',args)


    def test_archive_hands_the_opened_inode_to_docker_and_checks_source_ownership(self):
        account = SimpleNamespace(pw_uid=os.getuid())
        with tempfile.TemporaryDirectory() as td, patch.object(runtime, '_quota', return_value=123):
            root = Path(td)
            project = root / 'demo'
            project.mkdir()
            archive = project / 'image.tar'
            archive.write_bytes(b'image-fixture')
            with runtime._archive(root, 'demo', 'image.tar', account) as opened:
                self.assertEqual(os.read(opened, 32), b'image-fixture')
                self.assertEqual(os.fstat(opened).st_ino, archive.stat().st_ino)
            link = project / 'link.tar'
            link.symlink_to(archive)
            with self.assertRaises(OSError), runtime._archive(root, 'demo', 'link.tar', account):
                pass
            with self.assertRaises(PermissionError), runtime._archive(root, 'demo', 'image.tar',
                                                                       SimpleNamespace(pw_uid=os.getuid()+1)):
                pass
            with self.assertRaises(RuntimeError), runtime._archive(root, 'demo', 'image.tar', account):
                archive.write_bytes(b'updated-source')


class EngineUsageTests(unittest.TestCase):
    def test_current_unix_peer_is_checked_and_system_disk_usage_is_read_only(self):
        if os.getuid() == 0:
            self.skipTest('Requires the actual unprivileged peer UID')
        requests=[]
        expected='/fixture/data'
        image_id = 'sha256:' + 'a'*64
        image_row = {'Id':image_id, 'RepoTags':['fixture:one'], 'Size':1200}
        delete_results=iter((409,200,404))
        volume_results=iter((409,204))
        ns = 'brai-' + 'c'*64
        volname = ns + '_pgdata'
        volume = {'Name':volname,'CreatedAt':'2026-01-01T12:00:00Z','Scope':'local','Driver':'local','Options':{},
                  'Labels':{'com.docker.compose.project':ns,'com.docker.compose.volume':'pgdata',
                            'com.brai.volume-instance':FIRST, 'com.brai.project-name':'demo'},'UsageData':{'Size':44}}
        volume_path = '/v1.52/volumes/'+volname
        class Handler(BaseHTTPRequestHandler):
            def log_message(self,*args):
                pass
            def do_GET(self):
                requests.append(self.path)
                if self.path == '/v1.52/info':
                    payload={'DockerRootDir':expected,'SecurityOptions':['name=rootless']}
                elif self.path == volume_path:
                    payload = volume
                elif self.path == '/v1.52/system/df?type=volume&verbose=true':
                    payload = {'VolumeUsage':{'Items':[volume]}}
                elif self.path == '/v1.52/images/json?all=true':
                    payload=[image_row]
                elif self.path == '/v1.52/system/df?verbose=false':
                    payload={category:{'TotalSize':size} for category,size in (
                        ('ImageUsage',111),('ContainerUsage',222),('VolumeUsage',333),('BuildCacheUsage',444))}
                else:
                    self.send_error(404)
                    return
                raw=json.dumps(payload).encode()
                self.send_response(200)
                self.send_header('Content-Length',str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            def do_DELETE(self):
                expected_path = '/v1.52/images/' + image_id + '?force=false&noprune=true'
                if self.path == expected_path:
                    code=next(delete_results)
                elif self.path == volume_path + '?force=false':
                    code=next(volume_results)
                else:
                    self.send_error(404)
                    return
                self.send_response(code)
                self.send_header('Content-Length','0')
                self.end_headers()
        with tempfile.TemporaryDirectory() as temp:
            path=str(Path(temp)/'daemon.sock')
            with socketserver.UnixStreamServer(path,Handler) as server:
                worker=threading.Thread(target=server.serve_forever,daemon=True)
                worker.start()
                try:
                    self.assertEqual(engine.measure(path,expected,runtime.MAX_FRAME),1110)
                    with self.assertRaises(PermissionError):
                        engine.measure(path,'/unexpected',runtime.MAX_FRAME)
                    listing = engine.images(path,expected,runtime.MAX_FRAME,'')
                    self.assertEqual(listing, {'items':[{'id':image_id,'tags':['fixture:one'],'sizeBytes':1200}],
                                               'nextCursor':None})
                    for status in ('busy','removed','absent'):
                        self.assertEqual(engine.remove_image(path,expected,runtime.MAX_FRAME,image_id),{'status':status})
                    vols=engine.volumes(path,expected,runtime.MAX_FRAME,'')['items']
                    self.assertEqual(vols[0]['sizeBytes'],44)
                    version = vols[0]['version']
                    for outcome in ('busy','removed'):
                        self.assertEqual(engine.remove_volume(path,expected,runtime.MAX_FRAME,volname,version),
                                         {'status':outcome})
                    self.assertEqual(engine.remove_volume(path,expected,runtime.MAX_FRAME,volname,'d'*64),
                                     {'status':'changed'})
                    with self.assertRaises(ValueError):
                        engine.remove_image(path,expected,runtime.MAX_FRAME,'fixture:one')
                finally:
                    server.shutdown()
                    worker.join()
        self.assertEqual(requests,['/v1.52/info','/v1.52/system/df?verbose=false','/v1.52/info',
                                   '/v1.52/info','/v1.52/images/json?all=true',*(['/v1.52/info']*3),
                                   '/v1.52/info','/v1.52/system/df?type=volume&verbose=true',
                                   *(['/v1.52/info',volume_path]*3)])


class FakeRuntime:
    applications = {}
    events = []

    def __init__(self, profile, project, settings):
        self.key=(profile['userId'],project)

    def project_ready(self):
        return None

    async def load_image(self, archive, reserve):
        await reserve()
        self.events.append(('import',self.key,archive))

    async def start(self, kind, spec, revision):
        self.events.append(('start', self.key, kind, revision))
        self.applications[self.key]=kind

    async def stop(self, kind, spec, *, remove_containers):
        self.events.append(('stop',self.key,kind,'containers' if remove_containers else False))
        self.applications.pop(self.key,None)

    async def status(self, kind, spec):
        return {'state':'running' if self.key in self.applications else 'stopped'}

    async def logs(self, kind, cursor):
        return {'entries':[{'message':self.key[0]}], 'nextCursor':'cursor', 'hasMore':False}


class ApplicationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        # Bootstrap the production schema in a private fixture. Ownership checks on real roots are separate.
        patches = [patch.object(apps,'STATE',root), patch.object(apps,'_directory'),
                   patch.object(apps,'Runtime', FakeRuntime), patch.object(apps,'_suspend'),
                   patch.object(apps.execution,'load_settings',return_value={}),
                   patch.object(apps.execution,'enabled',return_value=True),
                   patch.object(apps.execution, 'admission_lock', side_effect=lambda *_:os.open('/dev/null',os.O_RDONLY))]
        for target in patches:
            target.start()
            self.addCleanup(target.stop)
        # Trusted files in tmp are owned by the test user. Keep actual schema and locking semantics.
        real_fstat=os.fstat
        def trusted_fixture_fd(fd):
            st=real_fstat(fd)
            if os.path.realpath('/proc/self/fd/' + str(fd)).startswith(str(root)+'/'):
                return SimpleNamespace(st_mode=st.st_mode, st_uid=0, st_nlink=st.st_nlink)
            return st
        check=patch.object(apps.os,'fstat',side_effect=trusted_fixture_fd)
        check.start()
        self.addCleanup(check.stop)
        FakeRuntime.applications.clear()
        FakeRuntime.events.clear()
        self.broker = SimpleNamespace(config={},authorize=AsyncMock(return_value=OWNER))

    async def call(self, action, owner=OWNER, **extra):
        self.broker.authorize.return_value=owner
        return await apps.request(self.broker,owner['uid'],owner,{'action':action,'project':'site',**extra})

    async def test_status_after_start_can_wait_for_the_current_health_check(self):
        await self.call('app.start', command=['/usr/bin/python3', 'site.py'], requestId=FIRST)
        entered, release = asyncio.Event(), asyncio.Event()
        original = FakeRuntime.status

        async def slow_health(runtime, kind, spec):
            entered.set()
            await release.wait()
            return await original(runtime, kind, spec)

        with patch.object(FakeRuntime, 'status', slow_health):
            health = asyncio.create_task(apps.reconcile(self.broker))
            await entered.wait()
            status = asyncio.create_task(self.call('app.status'))
            try:
                await asyncio.sleep(0)
                self.assertFalse(status.done())
                async with apps._owner_state('independent-owner', background=True):
                    pass
            finally:
                release.set()
            self.assertEqual((await health)['state'], 'ready')
            self.assertEqual((await status)['state'], 'running')

    async def test_owner_can_restart_application_and_stale_request_does_not_restart_it(self):
        owner={**OWNER,'role':'user'}
        start={'command':['/usr/bin/python3','site.py'],'requestId':FIRST}
        self.assertEqual((await self.call('app.start',owner,**start))['state'],'running')
        self.assertTrue(apps.backend_authorized(owner['userId'],'site',owner['profileId'],3))
        await self.call('app.stop',owner)
        self.assertFalse(apps.backend_authorized(owner['userId'],'site',owner['profileId'],3))
        events=list(FakeRuntime.events)
        self.assertEqual((await self.call('app.start',owner,**start))['state'],'superseded')
        self.assertEqual(FakeRuntime.events,events)
        await self.call('app.start',owner,command=start['command'],requestId=SECOND)
        FakeRuntime.applications.clear()  # host reboot; only the private intent journal remains
        self.assertEqual((await apps.reconcile(self.broker))['state'],'ready')
        self.assertEqual((await self.call('app.status',owner))['state'],'running')
        self.assertEqual((await self.call('app.logs',owner))['entries'][0]['message'],owner['userId'])
        await self.call('app.remove',owner)
        self.assertEqual((await self.call('app.status',owner))['state'],'absent')

    async def test_transient_auth_outage_after_start_suspends_and_recovers_previous_intent(self):
        self.broker.authorize.side_effect = [OWNER,OWNER,ConnectionError('Auth temporarily unavailable')]
        with self.assertRaises(ConnectionError):
            await self.call('app.start',command=['app'],requestId=FIRST)
        self.assertFalse(FakeRuntime.applications)
        self.assertFalse(apps.backend_authorized(OWNER['userId'],'site',OWNER['profileId'],3))
        self.broker.authorize.side_effect = None
        with apps._database() as db:
            self.assertEqual(apps._saved(db,OWNER['userId'],'site')['desired'],'running')
        self.assertEqual((await apps.reconcile(self.broker))['state'],'ready')
        self.assertTrue(apps.backend_authorized(OWNER['userId'],'site',OWNER['profileId'],3))

    async def test_late_local_revoke_wins_even_when_auth_still_returns_old_registration(self):
        with patch.object(apps,'check_grant',side_effect=PermissionError('grant withdrawn')):
            with self.assertRaises(PermissionError):
                await self.call('app.start',command=['app'],requestId=FIRST)
        self.assertFalse(FakeRuntime.applications)
        self.assertFalse(apps.backend_authorized(OWNER['userId'],'site',OWNER['profileId'],3))
        self.assertEqual((await apps.reconcile(self.broker))['state'],'ready')
        self.assertEqual(FakeRuntime.events[-1][0],'stop')

    async def test_running_watch_reports_only_effective_backend_changes(self):
        self.assertEqual(await apps.reconcile(self.broker), {'state':'ready','watchRunning':False,'changed':False})
        await self.call('compose.start',manifest=MANIFEST,requestId=FIRST)
        self.assertEqual(await apps.reconcile(self.broker), {'state':'ready','watchRunning':True,'changed':False})
        FakeRuntime.applications.clear()
        self.assertEqual(await apps.reconcile(self.broker), {'state':'ready','watchRunning':True,'changed':True})
        self.assertEqual(await apps.reconcile(self.broker), {'state':'ready','watchRunning':True,'changed':False})
        await self.call('compose.stop')
        self.assertEqual(await apps.reconcile(self.broker), {'state':'ready','watchRunning':False,'changed':False})

    async def test_telegram_change_preserves_applied_application(self):
        await self.call('compose.start',manifest=MANIFEST,requestId=FIRST,webService='site')
        after = {**OWNER,'generation':4,'appliedGeneration':3}
        self.broker.authorize.side_effect = [OWNER, after]
        self.assertTrue((await apps.reconcile(self.broker))['watchRunning'])
        self.broker.authorize.side_effect = None
        self.broker.authorize.return_value = after
        self.assertTrue((await apps.reconcile(self.broker))['watchRunning'])
        self.assertTrue(apps.backend_authorized(OWNER['userId'],'site',OWNER['profileId'],3))
        with self.assertRaises(PermissionError):
            await apps._authorize(self.broker, 1001, OWNER, 'compose')

    async def test_downgrade_retires_service_before_any_new_generation_restore(self):
        await self.call('compose.start',manifest=MANIFEST,requestId=FIRST,webService='site')
        self.broker.authorize.return_value={**OWNER,'generation':4,'role':'user'}
        await apps.reconcile(self.broker)
        self.assertFalse(FakeRuntime.applications)
        self.assertFalse(apps.backend_authorized(OWNER['userId'],'site',OWNER['profileId'],3))
        self.assertEqual(FakeRuntime.events[-1][-1],False)
        await apps.reconcile(self.broker)
        self.assertEqual(FakeRuntime.events[-1][0],'stop')

    async def test_restore_after_system_reboot_starts_authorized_owner_daemon(self):
        await self.call('compose.start',manifest=MANIFEST,requestId=FIRST)
        FakeRuntime.applications.clear()
        with patch.object(FakeRuntime, 'status', AsyncMock(side_effect=FileNotFoundError)):
            self.assertEqual((await apps.reconcile(self.broker))['state'],'ready')
        self.assertEqual(FakeRuntime.applications, {(OWNER['userId'], 'site'):'compose'})
        await apps.revoke(OWNER, processes_stopped=True)
        self.assertFalse(apps.backend_authorized(OWNER['userId'],'site',OWNER['profileId'],3))

    async def test_explicit_volume_removal_remains_available_after_container_removal(self):
        await self.call('compose.start',manifest=MANIFEST,requestId=FIRST)
        self.assertFalse(apps.backend_authorized(OWNER['userId'],'site',OWNER['profileId'],3))
        await self.call('compose.remove')
        self.assertTrue((await self.call('compose.status'))['volumesRetained'])
        self.assertEqual(FakeRuntime.events[-1][-1],'containers')
        ns = 'brai-' + apps.identity_key(OWNER['userId'], 'site')
        records = [{'id':'volume:'+ns+'_pgdata','version':'b'*64,'namespace':ns}]
        with patch.object(apps,'owner_docker_volumes',AsyncMock(return_value=records)), \
                patch('services.hermes.identity.storage_cleanup.request', AsyncMock(
                    return_value={'status':'awaiting_confirmation'})) as consent:
            self.assertEqual(await self.call('compose.remove',deleteVolumes=True), {'status':'awaiting_confirmation'})
            self.assertEqual(consent.await_args.args[-1]['items'], [
                {'area':'docker', 'id':records[0]['id'], 'version':'b'*64}])
        self.assertFalse(any(event[-1] is True for event in FakeRuntime.events))
        with apps._database() as db, db:
            apps._forget_removed_volume(db,OWNER['userId'],ns+'_pgdata')
        self.assertEqual((await self.call('compose.status'))['state'],'absent')

    async def test_removed_volume_reference_survives_a_manifest_upgrade(self):
        await self.call('compose.start',manifest=MANIFEST,requestId=FIRST)
        updated = {'services':{'site':{'image':'sample'}}}
        await self.call('compose.start',manifest=updated,requestId=SECOND)
        await self.call('compose.start',manifest=updated,requestId=SECOND)
        await self.call('compose.remove')
        self.assertTrue((await self.call('compose.status'))['volumesRetained'])
        with apps._database() as db:
            row = apps._saved(db, OWNER['userId'], 'site')
            self.assertIn('pgdata', json.loads(row['spec'])['manifest']['volumes'])
        with patch.object(apps, 'owner_docker_volumes', AsyncMock(return_value=[])):
            await self.call('compose.remove',deleteVolumes=True)
            self.assertEqual((await self.call('compose.status'))['state'],'absent')

    async def test_role_and_owner_boundaries_and_backups(self):
        for role in ('guest','user'):
            with self.assertRaises(PermissionError):
                await self.call('compose.start',{**OWNER,'role':role},manifest=MANIFEST,requestId=FIRST)
        with self.assertRaises(PermissionError):
            await self.call('app.start',{**OWNER,'role':'guest'},command=['app'],requestId=FIRST)
        await self.call('compose.start',manifest=MANIFEST,requestId=FIRST)
        other={**OWNER,'uid':2000,'userId':'second-example-owner','profileId':'second-example-profile'}
        self.assertEqual(await self.call('compose.status',other),{'state':'absent'})
        await self.call('app.start',other,requestId=FIRST,command=['example'])
        self.assertEqual(len(FakeRuntime.applications),2)
        await apps.revoke(OWNER)
        self.assertEqual(set(FakeRuntime.applications),{(other['userId'],'site')})
        target = Path(self.tmp.name) / 'restore'
        target.mkdir()
        with apps._database() as db, sqlite3.connect(target / 'applications.sqlite3') as backup:
            db.backup(backup)
        os.chmod(target/'applications.sqlite3',0o600)
        with patch.object(apps,'STATE',target):
            self.assertEqual((await self.call('app.status',other))['requestId'],FIRST)
            self.assertFalse(apps.backend_authorized(OWNER['userId'],'site',OWNER['profileId'],3))

    async def test_image_deletion_can_only_enter_through_private_selection(self):
        image_id = 'sha256:' + 'b'*64
        with patch('services.hermes.identity.storage_cleanup.request', AsyncMock(
                return_value={'status':'awaiting_confirmation'})) as consent:
            result = await self.call('compose.remove_image',image=image_id)
            self.assertEqual(result, {'status':'awaiting_confirmation'})
            consent.assert_awaited_once_with(self.broker, OWNER['uid'], OWNER, {'items':[
                {'area':'docker','id':image_id,'version':'b'*64}]})
            for role in ('guest','user'):
                with self.assertRaises(PermissionError):
                    await self.call('compose.remove_image',{**OWNER,'role':role},image=image_id)
            with self.assertRaises(ValueError):
                await self.call('compose.remove_image',image='fixture:latest')
            self.assertEqual(consent.await_count,1)

    async def test_engine_cleanup_rechecks_exact_private_grant_and_receipt(self):
        image = 'sha256:' + 'e'*64
        uid = OWNER['uid']
        turn = {'chatId':'111','telegramId':'111','storageText':'удали ' + image,
                'messageId':'2','inputId':'input-2','privateChat':True,
                'storageBinding':tuple(OWNER[f] for f in ('userId','profileId','role','generation'))}
        self.broker.turns = {uid:turn}
        item = {'area':'docker','id':image,'version':image.removeprefix('sha256:')}
        from services.hermes.identity.storage_cleanup import context
        scope = context(OWNER,turn)
        current = AsyncMock()
        with patch.object(FakeRuntime, 'account', SimpleNamespace(pw_uid=15001), create=True), \
                patch.object(FakeRuntime,'_ensure_engine',AsyncMock(),create=True), \
                patch.object(FakeRuntime,'_docker_client',AsyncMock(),create=True), \
                patch.object(apps,'_docker_socket',return_value=Path('/fixture')), \
                patch.object(apps,'_engine_request',AsyncMock(return_value={'status':'removed'})) as engine_action:
            with self.assertRaises(PermissionError):
                await apps.remove_image(self.broker,uid,OWNER,image,current)
            turn['storageAuthorized']=(scope,turn['inputId'],[item])
            for _ in range(2):
                self.assertEqual(await apps.remove_image(self.broker,uid,OWNER,image,current), {'status':'removed'})
            engine_action.assert_awaited_once()
            self.assertEqual(engine_action.await_args.args[1].name, 'engine')
            turn['inputId']='input-3'
            with self.assertRaises(PermissionError):
                await apps.remove_image(self.broker,uid,OWNER,image,current)

    async def test_image_import_is_role_bound_and_replayed_using_a_receipt(self):
        value={'archive':'images/site.tar','requestId':FIRST}
        for role in ('guest','user'):
            with self.assertRaises(PermissionError):
                await self.call('compose.load_image',{**OWNER,'role':role},**value)
        for bad in ('../image.tar', '/tmp/image.tar', 'images//image.tar'):
            with self.assertRaises(ValueError):
                await self.call('compose.load_image',archive=bad,requestId=FIRST)
        self.assertEqual(await self.call('compose.load_image',**value),{'state':'loaded','requestId':FIRST})
        self.assertEqual(await self.call('compose.load_image',**value),{'state':'loaded','requestId':FIRST})
        self.assertEqual(len(FakeRuntime.events),1)
        with self.assertRaises(ValueError):
            await self.call('compose.load_image',archive='other.tar',requestId=FIRST)
        async def lost(_, archive, reserve):
            await reserve()
            raise ConnectionError('response lost')
        with patch.object(FakeRuntime,'load_image',lost):
            with self.assertRaises(ConnectionError):
                await self.call('compose.load_image',archive='new.tar',requestId=SECOND)
        self.assertEqual((await self.call('compose.load_image',archive='new.tar',requestId=SECOND))['state'],'outcome_unknown')
        self.assertEqual(len(FakeRuntime.events),1)

    async def test_disk_diagnostics_survive_retries_without_repeating_import_or_start(self):
        for stderr, expected in [(b'extract: disk quota exceeded', 'OWNER_QUOTA_EXCEEDED'),
                                 (b'write: no space left on device', 'STORAGE_FULL')]:
            with self.assertRaises(runtime.StorageFailure) as raised:
                runtime._check_cli(1,stderr)
            self.assertEqual(raised.exception.diagnostic, {'reason':expected, 'stage':'broker'})
        async def full_image(_, archive, reserve):
            await reserve()
            FakeRuntime.events.append('load')
            runtime._check_cli(1,b'write: disk quota exceeded')
        with patch.object(FakeRuntime,'load_image',full_image):
            for _ in range(2):
                with self.assertRaises(runtime.StorageFailure) as raised:
                    await self.call('compose.load_image',archive='image.tar',requestId=FIRST)
                self.assertEqual(raised.exception.diagnostic['reason'],'OWNER_QUOTA_EXCEEDED')
        self.assertEqual(FakeRuntime.events, ['load'])
        exhausted = AsyncMock(side_effect=runtime.StorageFailure('STORAGE_FULL'))
        with patch.object(FakeRuntime,'start',exhausted):
            for _ in range(2):
                with self.assertRaises(runtime.StorageFailure) as raised:
                    await self.call('compose.start',manifest=MANIFEST,requestId=SECOND)
                self.assertEqual(raised.exception.diagnostic['reason'],'STORAGE_FULL')
            self.assertEqual((await apps.reconcile(self.broker))['state'],'ready')
        exhausted.assert_awaited_once()
        self.assertEqual((await self.call('compose.status'))['desired'],'stopped')

    async def test_interrupted_start_recovers_from_intent_without_creating_another_project(self):
        init={'manifest':MANIFEST,'requestId':FIRST,'webService':'site'}
        with patch.object(FakeRuntime,'start',AsyncMock(side_effect=ConnectionError)):
            with self.assertRaises(ConnectionError):
                await self.call('compose.start',**init)
        self.assertFalse(apps.backend_authorized(OWNER['userId'],'site',OWNER['profileId'],3))
        self.assertEqual((await apps.reconcile(self.broker))['state'],'ready')
        self.assertTrue(apps.backend_authorized(OWNER['userId'],'site',OWNER['profileId'],3))
        with self.assertRaises(ValueError):
            await self.call('compose.start',manifest={'services':{'other':{'image':'sample'}}},requestId=FIRST)


if __name__ == '__main__':
    unittest.main()
