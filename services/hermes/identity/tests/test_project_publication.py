# ABOUTME: Проверяет содержимое версий сайта, связь с владельцем, отзыв и восстановление маршрута.
# ABOUTME: Синтетический Caddy при наличии бинарника работает только на случайном порту loopback.
import asyncio
from contextlib import ExitStack, contextmanager
import errno
import json
from http.client import HTTPConnection
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

from services.hermes.identity import project_compose, project_publication as publication, project_publication_edge as edge, storage_cleanup, tool_client


class PublicationTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        sandbox = tempfile.TemporaryDirectory()
        self.addCleanup(sandbox.cleanup)
        self.root = Path(sandbox.name)
        self.uid = os.getuid()
        self.host = 'alice.projects.example.test'
        self.project = 'client'
        self.owner = 'owner-a'
        self.scope = {'userId':self.owner, 'profileId':'profile-a', 'role':'user', 'generation':3}
        self.hosts = {self.host:(self.owner, self.project)}
        self.source = self.root / 'projects' / publication.key(self.owner)
        self.build = self.source / self.project / 'dist'
        self.build.mkdir(parents=True)
        self.file = self.build / 'index.html'
        self.file.write_text('first')
        self.public = self.root / 'publications' / publication.key(self.owner)
        self.public.mkdir(parents=True)
        self.broker = SimpleNamespace(config={'registryPath':'/etc/brai-dev/identity/registry.json'},
                                      profiles=lambda:{17:{**self.scope, 'status':'active'}},
                                      authorize=AsyncMock(side_effect=lambda *_, **__:dict(self.scope)))
        stack = ExitStack()
        self.addCleanup(stack.close)
        for name, value in [('STORAGE', self.root), ('ACTIVE', self.root / 'active'), ('EDGE', self.root / 'edge')]:
            stack.enter_context(patch.object(publication, name, value))
        stack.enter_context(patch.object(publication, 'enabled', return_value=True))
        stack.enter_context(patch.object(publication, 'read_assignments', side_effect=lambda:self.hosts))
        stack.enter_context(patch.object(publication, '_check_storage', return_value=(self.source, self.uid)))
        stack.enter_context(patch.object(publication.execution, '_protected_directory', side_effect=self.trusted))
        stack.enter_context(patch.object(publication.execution, 'admission_lock',
                                         side_effect=lambda *args:os.open(os.devnull, os.O_RDONLY)))

    def trusted(self, path):
        if (not path.is_relative_to(self.root) or not path.is_dir() or path.is_symlink()
                or path.lstat().st_uid != self.uid):
            raise PermissionError('Untrusted fixture directory')

    async def call(self, action, **params):
        return await publication.request(self.broker, 17, dict(self.scope),
                                         {'action':action, 'project':self.project, **params})

    @property
    def link(self):
        return publication.ACTIVE / publication.key(self.owner) / self.project / publication.selector_name(self.host)

    async def test_select_snapshot_rollback_purge_and_resume_after_restart(self):
        initial = await self.call('publish_static', source='dist')
        first = initial['active']
        self.assertEqual(initial['url'], 'https://' + self.host)
        self.assertEqual((self.link / 'site/index.html').read_text(), 'first')
        self.assertEqual((await self.call('publish_static', source='dist'))['versions'], initial['versions'])
        self.file.write_text('second')
        self.assertEqual((self.link / 'site/index.html').read_text(), 'first')
        second = (await self.call('publish_static', source='dist'))['active']
        self.assertNotEqual(first, second)
        self.assertEqual((await self.call('rollback', revision=first))['active'], first)
        shutil.rmtree(publication.ACTIVE)
        self.assertEqual(await publication.reconcile(self.broker), {'state':'ready'})
        self.assertEqual((self.link / 'site/index.html').read_text(), 'first')
        current = AsyncMock()
        async def remove(revision):
            return await publication.remove_revision(self.broker, 17, self.scope, self.project, revision, current)
        with patch.object(storage_cleanup, 'request', new_callable=AsyncMock, return_value={'status':'awaiting_confirmation'}) as consent:
            self.assertEqual(await self.call('purge', revision=second), {'status':'awaiting_confirmation'})
            consent.assert_awaited_once_with(self.broker, 17, self.scope, {'items':[{
                'area':'publication', 'id':self.project + '/' + second, 'version':second}]})
        self.assertEqual(len((await self.call('status'))['versions']), 2)
        self.assertEqual(await remove(first), {'status':'active'})
        current.assert_awaited_once()
        current.side_effect = PermissionError('Grant revoked')
        with self.assertRaises(PermissionError):
            await remove(second)
        self.assertEqual(len((await self.call('status'))['versions']), 2)
        current.side_effect = None
        self.assertEqual(await remove(second), {'status':'deleted'})
        self.assertEqual(await remove(second), {'status':'absent'})
        self.assertIsNone((await self.call('unpublish'))['active'])
        self.assertFalse(self.link.exists())
        self.assertEqual(await remove(first), {'status':'deleted'})
        self.assertEqual((await self.call('status'))['versions'], [])
        await publication.reconcile(self.broker)
        self.assertFalse(self.link.exists())

    def test_guest_archive_requires_both_uid_markers_and_matching_quota(self):
        owner_key = publication.key(self.owner)
        registry = self.root / 'owners'
        registry.mkdir()
        for filename, value in ((owner_key, '17'), ('17', owner_key)):
            marker = registry / filename
            marker.write_text(value + '\n')
            marker.chmod(0o600)
        original_stat = os.fstat
        def operator_file(fd):
            info = original_stat(fd)
            return SimpleNamespace(st_uid=0, st_nlink=info.st_nlink, st_dev=info.st_dev, st_mode=info.st_mode)
        with patch.object(publication.execution,'load_settings',return_value={'volumeUuid':'fixture'}), \
                patch.object(publication.execution,'verify_volume'), patch.object(os,'fstat',side_effect=operator_file), \
                patch.object(publication,'project_number',return_value=3) as quota:
            publication._retained_storage(self.broker,self.scope,17)
            quota.side_effect = [3,4]
            with self.assertRaises(PermissionError):
                publication._retained_storage(self.broker,self.scope,17)
            (registry/'17').write_text('another-owner\n')
            with self.assertRaises(PermissionError):
                publication._retained_storage(self.broker,self.scope,17)

    async def test_guest_cleans_only_retained_inactive_static_versions(self):
        revision = (await self.call('publish_static', source='dist'))['active']
        self.scope.update(role='guest', generation=4)
        async def remove():
            return await publication.remove_retained_revision(self.broker, 17, self.scope, self.project, revision, AsyncMock())
        with patch.object(publication.execution, 'enabled', return_value=True):
            with patch.object(publication, '_retained_storage', side_effect=PermissionError('Wrong owner')):
                with self.assertRaises(PermissionError):
                    await remove()
            with patch.object(publication, '_retained_storage'), patch.object(publication.execution, 'admission_lock', side_effect=AssertionError):
                self.assertEqual(await remove(), {'status':'active'})
                publication.revoke(self.owner)
                self.assertEqual(await remove(), {'status':'deleted'})
                self.assertEqual(await remove(), {'status':'absent'})
        self.assertTrue(self.file.exists())

    async def test_restored_publication_uses_grant_after_relink(self):
        self.scope.update(generation=4, appliedGeneration=3)
        await self.call('publish_static', source='dist')
        grant = json.loads((self.public / self.project / 'desired.json').read_text())['grant']
        self.assertEqual(grant['generation'], 3)
        self.scope['generation'] = 5
        await publication.reconcile(self.broker)
        self.assertTrue(self.link.exists())
        self.scope['appliedGeneration'] = 5
        await publication.reconcile(self.broker)
        self.assertFalse(self.link.exists())

    async def test_restore_data_and_revalidate_original_binding(self):
        revision = (await self.call('publish_static', source='dist'))['active']
        backup = self.root / 'backup'
        shutil.copytree(self.public, backup)
        shutil.rmtree(publication.ACTIVE)
        shutil.rmtree(self.public)
        shutil.copytree(backup, self.public)
        self.assertEqual(await publication.reconcile(self.broker), {'state':'ready'})
        self.assertEqual((self.link / 'site/index.html').read_text(), 'first')
        self.assertEqual((await self.call('status'))['active'], revision)
        desired = self.public / self.project / 'desired.json'
        desired.write_text('{')
        self.assertEqual(await publication.reconcile(self.broker), {'state':'pending'})
        self.assertFalse(self.link.exists())

    async def test_recheck_admission_inside_project_lock(self):
        calls = []
        def lease(*_):
            calls.append(None)
            if len(calls) == 3:
                raise PermissionError('Publication grant was withdrawn while waiting')
            return os.open(os.devnull, os.O_RDONLY)
        with patch.object(publication.execution, 'admission_lock', side_effect=lease):
            with self.assertRaises(PermissionError):
                await self.call('publish_static', source='dist')
        self.assertFalse(self.link.exists())
        self.assertEqual(len(calls), 3)

    async def test_unreadable_snapshot_catalog_withdraws_runtime_selection(self):
        await self.call('publish_static', source='dist')
        original = publication._bindings
        def scan(root, active):
            if not active:
                raise PermissionError('Snapshot catalog unavailable')
            return original(root, active)
        with patch.object(publication, '_bindings', side_effect=scan):
            self.assertEqual(await publication.reconcile(self.broker), {'state':'pending'})
        self.assertFalse(self.link.exists())
        self.assertEqual(await publication.reconcile(self.broker), {'state':'ready'})
        self.assertTrue(self.link.exists())

    async def test_quota_failure_reaches_agent_with_owner_usage(self):
        await self.call('publish_static', source='dist')
        with patch.object(publication, '_prepare_revision', side_effect=OSError(errno.EDQUOT, 'quota')):
            with self.assertRaises(OSError) as failure:
                await self.call('publish_static', source='dist')
        self.assertEqual(failure.exception.diagnostic, {'reason':'OWNER_QUOTA_EXCEEDED', 'stage':'broker'})
        self.assertEqual((self.link / 'site/index.html').read_text(), 'first')
        usage = {'usedBytes':512, 'limitBytes':512, 'availableBytes':0}
        with patch.object(tool_client, 'handle', side_effect=failure.exception):
            with patch.object(tool_client, 'broker_call', return_value=usage) as measure:
                response = tool_client._one({'jsonrpc':'2.0', 'id':1, 'method':'tools/call'})
        measure.assert_called_once_with('storage.usage', {})
        self.assertTrue(response['result']['isError'])
        self.assertEqual(json.loads(response['result']['content'][0]['text'])['storage'], usage)

    async def test_unassigned_or_changed_generation_closes_only_volatile_route(self):
        await self.call('publish_static', source='dist')
        desired = self.public / self.project / 'desired.json'
        self.hosts.clear()
        self.assertEqual(await publication.reconcile(self.broker), {'state':'ready'})
        self.assertFalse(self.link.exists())
        self.hosts[self.host] = (self.owner, self.project)
        self.broker.authorize.side_effect = ConnectionError()
        self.assertEqual(await publication.reconcile(self.broker), {'state':'pending'})
        self.assertTrue(desired.is_file())
        self.broker.authorize.side_effect = lambda *_, **__:dict(self.scope)
        await publication.reconcile(self.broker)
        self.assertTrue(self.link.exists())
        self.scope['generation'] += 1
        self.scope['role'] = 'guest'
        await publication.reconcile(self.broker)
        self.assertFalse(self.link.exists())
        publication.revoke(self.owner)
        self.assertFalse(desired.exists())
        self.assertTrue(self.file.exists())

    async def test_account_and_endpoint_are_chosen_by_operator(self):
        for args in ({'host':self.host}, {'upstream':'http://localhost'}, {'source':'../client'}):
            with self.assertRaises(ValueError):
                await self.call('publish_static', **{'source':'dist', **args})
        self.hosts[self.host] = ('owner-b', self.project)
        with self.assertRaises(PermissionError):
            await self.call('publish_static', source='dist')
        self.hosts[self.host] = (self.owner, self.project)
        with patch.object(project_compose, 'backend_authorized', return_value=False):
            with self.assertRaises(PermissionError):
                await self.call('publish_app')
        self.assertFalse(self.link.exists())
        self.assertEqual((await self.call('status'))['versions'], [])

    async def test_unavailable_app_preserves_current_site_and_version_list(self):
        before = await self.call('publish_static', source='dist')
        with patch.object(project_compose, 'backend_authorized', return_value=True), \
                patch.object(edge, 'connect_backend', side_effect=ConnectionRefusedError()):
            with self.assertRaises(ConnectionRefusedError):
                await self.call('publish_app')
        self.assertEqual(await self.call('status'), before)
        self.assertEqual((self.link / 'site/index.html').read_text(), 'first')

    async def test_app_stops_while_a_snapshot_holds_the_revisions_lock(self):
        before = await self.call('publish_static', source='dist')
        versions = self.public / self.project / 'revisions'
        lock = publication.locked_directory
        loop = asyncio.get_running_loop()
        waiting = loop.create_future()

        @contextmanager
        def observe(path):
            if path == versions:
                loop.call_soon_threadsafe(waiting.set_result, None)
            with lock(path):
                yield

        directory = os.open(self.root, publication.DIRECTORY)
        self.addCleanup(os.close, directory)
        with socket.socket(socket.AF_UNIX) as app, \
                patch.object(publication, 'locked_directory', observe), \
                patch.object(project_compose, 'backend_authorized', return_value=True), \
                patch.object(edge, 'connect_backend', side_effect=lambda *_:edge._connect_verified(directory, self.uid)):
            app.bind(str(self.root / 'http.sock'))
            app.listen()
            with lock(versions):
                task = asyncio.create_task(self.call('publish_app'))
                await asyncio.wait([task, waiting], return_when=asyncio.FIRST_COMPLETED)
                app.close()
            with self.assertRaises(ConnectionRefusedError):
                await task
            self.assertTrue(waiting.done())
        self.assertEqual(await self.call('status'), before)
        self.assertEqual((self.link / 'site/index.html').read_text(), 'first')

    async def test_source_is_a_closed_tree_of_regular_owned_files(self):
        await self.call('publish_static', source='dist')
        (self.build / 'redirect').symlink_to(self.root)
        with self.assertRaises(PermissionError):
            await self.call('publish_static', source='dist')
        self.assertEqual((self.link / 'site/index.html').read_text(), 'first')
        (self.build / 'redirect').unlink()
        (self.build / '.env').touch()
        with self.assertRaises(ValueError):
            await self.call('publish_static', source='dist')
        self.assertFalse((self.link / 'site/.env').exists())

    async def test_switch_assignment_and_volatile_relay(self):
        await self.call('publish_static', source='dist')
        old = self.link
        del self.hosts[self.host]
        self.host = 'renamed.projects.example.test'
        self.hosts[self.host] = (self.owner, self.project)
        await publication.reconcile(self.broker)
        self.assertFalse(old.exists() or self.link.exists())
        with patch.object(project_compose, 'backend_authorized', return_value=True), \
                patch.object(edge, 'connect_backend', side_effect=lambda *args:socket.socket(socket.AF_UNIX)):
            result = await self.call('publish_app')
        self.assertEqual(result['active'], next(item['revision'] for item in result['versions'] if item['kind']=='dynamic'))
        self.assertTrue((self.link / 'dynamic').is_file())
        publication.suspend_backend(self.owner, self.project)
        self.assertFalse(self.link.exists())
        self.assertTrue(self.file.exists())

    def test_authoritative_registry_normalization(self):
        reg = {'zone':'projects.example.test','assignments':[{'host':self.host, 'owner':self.owner, 'project':self.project}]}
        self.assertEqual(publication.assignments(reg), self.hosts)
        for host in ('dev.example.test','*.projects.example.test','sub.other.projects.example.test','a:443.projects.example.test'):
            with self.assertRaises(ValueError):
                publication.assignments({**reg, 'assignments':[{**reg['assignments'][0], 'host':host}]})
        with self.assertRaises(ValueError):
            publication.assignments({**reg, 'assignments':reg['assignments'] * 2})
        self.assertIn('http://' + self.host + ':8080 {', edge.render(self.hosts, upstream_http=True))
        self.assertNotIn(str(publication.BACKENDS), edge.render(self.hosts))

    def test_pinned_backend_socket_reports_kernel_peer(self):
        sockdir = self.root / 'backend'
        sockdir.mkdir()
        with socket.socket(socket.AF_UNIX) as server:
            server.bind(str(sockdir / 'http.sock'))
            server.listen()
            fd = os.open(sockdir, publication.DIRECTORY)
            try:
                with edge._connect_verified(fd, os.getuid()) as client, server.accept()[0] as received:
                    client.sendall(b'GET /')
                    self.assertEqual(received.recv(5), b'GET /')
                with self.assertRaises(PermissionError):
                    edge._connect_verified(fd, os.getuid() + 1)
            finally:
                os.close(fd)

    async def test_unpublishing_closes_an_existing_dynamic_connection(self):
        await self.assert_stream_withdrawn(False)
        await self.assert_stream_withdrawn(True)

    async def assert_stream_withdrawn(self, revoke):
        selected = self.root / 'active-test'
        selected.symlink_to(self.build)
        fence = self.root / 'revoked-test'
        watch = edge.watch_selection(selected, fence)
        self.addCleanup(os.close, watch)
        client, relay_in = socket.socketpair()
        relay_out, app = socket.socketpair()
        with client, relay_in, relay_out, app:
            task = asyncio.create_task(edge.forward_selected(relay_in, relay_out, watch, selected, fence))
            client.sendall(b'hello')
            self.assertEqual(await asyncio.to_thread(app.recv, 5), b'hello')
            if revoke:
                fence.touch()
            else:
                selected.unlink()
            await asyncio.wait_for(task, 2)
            self.assertEqual(await asyncio.to_thread(app.recv, 1), b'')
            self.assertEqual(await asyncio.to_thread(client.recv, 1), b'')

    async def serve_one_application(self, get):
        backend_dir = self.root / 'app-runtime'
        backend_dir.mkdir()
        publication.EDGE.mkdir()
        frontend = publication.EDGE / (publication.route_key(self.owner, self.project) + '.sock')
        with socket.socket(socket.AF_UNIX) as app, socket.socket(socket.AF_UNIX) as front:
            app.bind(str(backend_dir / 'http.sock'))
            front.bind(str(frontend))
            app.listen()
            front.listen()
            directory = os.open(backend_dir, publication.DIRECTORY)
            self.addCleanup(os.close, directory)
            def connect(*_):
                return edge._connect_verified(directory, self.uid)
            def server():
                with app.accept()[0] as probe:
                    self.assertEqual(probe.recv(1), b'')  # Admission verifies the peer before publishing.
                with app.accept()[0] as client:
                    with client.makefile('rb') as request:
                        self.assertTrue(request.readline().startswith(b'GET / '))
                        while request.readline() not in (b'\r\n', b''):
                            pass
                    client.sendall(b'HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\nlive')
            def relay_once():
                with front.accept()[0] as client:
                    edge.relay(self.host, self.owner, self.project, client)
            app_task = asyncio.create_task(asyncio.to_thread(server))
            relay_task = None
            try:
                with patch.object(project_compose, 'backend_authorized', return_value=True), \
                        patch.object(edge, 'connect_backend', side_effect=connect), \
                        patch.object(edge.pwd, 'getpwnam', return_value=SimpleNamespace(pw_uid=self.uid)):
                    await self.call('publish_app')
                    relay_task = asyncio.create_task(asyncio.to_thread(relay_once))
                    self.assertEqual(await asyncio.to_thread(get, self.host), (200, b'live'))
                    await relay_task
                    await app_task
                publication.suspend_backend(self.owner, self.project)
                self.assertEqual(await asyncio.to_thread(get, self.host), (404, b''))
            finally:
                app.shutdown(socket.SHUT_RDWR)
                front.shutdown(socket.SHUT_RDWR)
                await asyncio.gather(*(task for task in (app_task, relay_task) if task), return_exceptions=True)

    async def test_real_caddy_serves_only_assigned_active_build(self):
        binary = os.environ.get('BRAI_TEST_CADDY') or shutil.which('caddy')
        if not binary:
            self.skipTest('Caddy binary not supplied')
        with socket.socket() as reserve:
            reserve.bind(('127.0.0.1', 0))
            port = reserve.getsockname()[1]
        source = edge.render(self.hosts).replace(self.host + ' {', f'http://{self.host}:{port} {{\n    bind 127.0.0.1')
        config = self.root / 'Caddyfile'
        config.write_text('{\n admin off\n auto_https off\n}\n' + source)
        env = {**os.environ, 'HOME':str(self.root), 'XDG_DATA_HOME':str(self.root/'data'), 'XDG_CONFIG_HOME':str(self.root/'config')}
        checked = subprocess.run([binary, 'validate', '--adapter', 'caddyfile', '--config', config],
                                 env=env, capture_output=True, text=True)
        self.assertEqual(checked.returncode, 0, checked.stderr)
        def get(host):
            connection = HTTPConnection('127.0.0.1', port, timeout=2)
            try:
                connection.request('GET', '/', headers={'Host':host})
                response = connection.getresponse()
                return response.status, response.read()
            finally:
                connection.close()
        proc = subprocess.Popen([binary, 'run', '--adapter', 'caddyfile', '--config', config],
                                env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            for _ in range(100):
                try:
                    self.assertEqual(get(self.host)[0], 404)
                    break
                except ConnectionRefusedError:
                    await asyncio.sleep(.03)
            else:
                self.fail('Caddy did not start')
            first = (await self.call('publish_static', source='dist'))['active']
            self.assertEqual(get(self.host), (200, b'first'))
            fence = publication.revocation_marker(self.owner)
            fence.touch()
            self.assertEqual(get(self.host), (404, b''))
            fence.unlink()
            self.assertEqual(get(self.host), (200, b'first'))
            self.assertNotEqual(get('service.example.test')[1], b'first')
            self.file.write_text('second')
            await self.call('publish_static', source='dist')
            self.assertEqual(get(self.host), (200, b'second'))
            await self.call('rollback', revision=first)
            self.assertEqual(get(self.host), (200, b'first'))
            await self.serve_one_application(get)
            await self.call('unpublish')
            self.assertEqual(get(self.host)[0], 404)
        finally:
            proc.terminate()
            proc.wait()


if __name__ == '__main__':
    unittest.main()
