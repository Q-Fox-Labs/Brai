# ABOUTME: Проверяет ошибочные и повторные команды на синтетических профилях и изолированных записях.
import types
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock

from identity import storage_cleanup as cleanup


class StorageCleanup(IsolatedAsyncioTestCase):
    def setUp(self):
        self.profile = {'userId':'test','uid':101,'profileId':'test-profile','generation':4,'role':'guest','telegramId':'123'}
        self.row = dict(area='artifact',id='artifact-id',version='b'*64,name='clip.mp4',size=32)
        self.items = [{k:self.row[k] for k in ('area','id','version')}]
        self.calls = []
        async def call(_, params, **kwargs):
            self.calls.append(params)
            if params['op']=='notice': return {'messageId':23}
            if params['op']=='apply': return {'status':'deleted'}
            return {'entries':[self.row],'matches':[self.row]}
        self.broker = types.SimpleNamespace(resolve=AsyncMock(return_value=self.profile),storage_offers={},storage_locks={},
            turns={},control=types.SimpleNamespace(call=call))
        self.turn('удали clip.mp4')

    def turn(self, text, n=1, reply=None):
        self.broker.turns[101] = dict(storageText=text,inputId=str(n)*64,messageId=str(10+n),chatId='123',
            telegramId='123',storageReply=reply,storageBinding=('test','test-profile','guest',4),privateChat=True)

    async def run_remove(self):
        return await cleanup.request(self.broker,101,self.profile,dict(items=self.items))

    async def test_explicit_exact_and_retry(self):
        self.assertEqual((await self.run_remove())['items'][0]['status'],'deleted')
        await self.run_remove()
        self.assertEqual([c['op'] for c in self.calls],['select','apply','apply'])
        self.assertEqual(self.calls[-2],self.calls[-1])

    async def test_guest_exact_command_routes_retained_objects_to_archived_owner(self):
        from unittest.mock import patch
        from identity import project_compose_archive, project_publication
        cases = (
            ('docker','retained-engine',project_compose_archive,'remove'),
            ('publication','old-site/'+'b'*64,project_publication,'remove_retained_revision'),
        )
        for idx,(area,object_id,module,method) in enumerate(cases):
            with self.subTest(area=area):
                self.row.update(area=area,id=object_id,name=object_id)
                self.items = [{k:self.row[k] for k in ('area','id','version')}]
                self.turn('удали '+object_id,idx+2)
                expected = 'active' if area == 'publication' else 'deleted'
                with patch.object(module,method,new_callable=AsyncMock,return_value={'status':expected}) as remove:
                    result = (await self.run_remove())['items'][0]
                    self.assertEqual(result['status'],expected)
                    if expected == 'active':
                        self.assertIn('Отзыв публикации',result['message'])
                    remove.assert_awaited_once()
                    self.assertEqual(remove.await_args.args[:3],(self.broker,101,self.profile))
                self.assertFalse(any(c['op']=='apply' for c in self.calls))

    async def test_real_confirmation(self):
        self.turn('Что занимает много места?')
        self.assertEqual((await self.run_remove())['status'],'awaiting_confirmation')
        self.assertIn('clip.mp4',self.calls[-1]['message'])
        self.turn('да',30,'23')
        self.assertEqual((await self.run_remove())['items'][0]['status'],'deleted')

    async def test_unrelated_yes_and_rebinding(self):
        self.turn('Можно удалить clip.mp4?')
        await self.run_remove()
        self.turn('да',30,'24')
        self.assertEqual((await self.run_remove())['status'],'awaiting_confirmation')
        self.broker.resolve.return_value = {**self.profile,'generation':7}
        with self.assertRaises(PermissionError):
            await self.run_remove()
        self.assertFalse(any(c['op']=='apply' for c in self.calls))

    def test_only_own_original_text(self):
        ns=types.SimpleNamespace
        raw=ns(chat=ns(type='private',id=123),from_user=ns(is_bot=False,id=123),message_id=170,text='удали clip.mp4')
        event=ns(raw_message=raw,message_id=170,text='удали другой файл')
        self.assertEqual(cleanup.human_input(event,self.profile),{'storageText':'удали clip.mp4'})
        raw.forward_date=True
        self.assertEqual(cleanup.human_input(event,self.profile),{})

    def test_managed_site_uses_saved_marker_date_across_scans(self):
        import os
        import tempfile
        from pathlib import Path
        from unittest.mock import patch
        from identity import storage_managed as managed
        with tempfile.TemporaryDirectory() as base:
            storage = Path(base)
            root = storage/'publications'/managed.publication.key('test')/'site'/'revisions'/('e'*64)
            root.mkdir(parents=True)
            stamp = 1700000000
            marker = root/'static'
            marker.write_text('35')
            os.utime(marker,(stamp,stamp))
            with (patch.object(managed.publication,'STORAGE',storage),
                  patch.object(managed.execution,'_protected_directory'),
                  patch.object(managed.execution,'verify_volume')):
                first = list(managed.publication_rows('test','user',{'volumeUuid':'synthetic'}))
                next_scan = list(managed.publication_rows('test','user',{'volumeUuid':'synthetic'}))
                self.assertEqual(first,next_scan)
                self.assertEqual(first[0]['modified'],'2023-11-14T22:13:20+00:00')
                self.assertEqual(first[0]['sizeBytes'],35)
                guest, = managed.publication_rows('test','guest',{'volumeUuid':'synthetic'})
                self.assertEqual(guest['project'],'site')
                self.assertEqual(guest['status'],'retained')
                self.assertEqual(guest['sizeBytes'],35)
        self.assertIsNone(managed.row('docker','Docker','engine',30,'usage')['modified'])

    def test_retained_engine_confirmation_names_destructive_scope(self):
        from identity.storage_selection import Entry
        pages = cleanup.notice_pages([Entry('docker','retained-engine','Сохранённый Docker целиком','d'*64,42)])
        self.assertIn('тома с базами данных', pages[0])
        self.assertIn('retained-engine', pages[0])
        self.assertIn('42 Б', pages[0])

    def test_long_selection_lists_every_entry_before_final_confirmation(self):
        from identity.storage_selection import Entry
        entries = [Entry('project','edit/'+str(i),'名'*120,'a'*64,i) for i in range(300)]
        pages = cleanup.notice_pages(entries)
        self.assertGreater(len(pages),1)
        self.assertTrue(all(len(p.encode('utf-16-le'))<=8192 for p in pages))
        self.assertEqual(''.join(pages).count('• Проект'),300)
        self.assertIn('ответьте «да»',pages[-1])
        self.assertEqual(len(cleanup.validated([dict(area=e.area,id=e.id,version=e.version) for e in entries])),300)

    def test_selected_descriptor_is_close_on_exec(self):
        import os
        import socket
        import tempfile
        from identity.storage_project_file import _receive
        with tempfile.TemporaryFile() as source:
            a,b=socket.socketpair(type=socket.SOCK_SEQPACKET)
            with a,b:
                socket.send_fds(a,[b'{}'],[source.fileno()])
                fd,metadata=_receive(b)
                try:
                    self.assertEqual(metadata,{})
                    self.assertFalse(os.get_inheritable(fd))
                finally:
                    os.close(fd)
