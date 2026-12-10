# ABOUTME: Verify offline Docker accounting and whole-root deletion with disposable owner data.
# ABOUTME: Model the installed operator grant while exercising real disk inodes, rename, receipts and restart.
import asyncio
from contextlib import closing,contextmanager,ExitStack
import hashlib
import fcntl
import json
import os
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock,patch

from services.hermes.identity import project_compose_archive as archive


PROFILE = {'userId':'archived-fixture','profileId':'profile','generation':3,'role':'guest'}
SETTINGS = {'volumeUuid':'43878314-a6a2-4199-b415-cc5bd62538ef'}


def open_entry(fd,name,flags):
    return os.open(name,flags|os.O_NOFOLLOW,dir_fd=fd)


class ArchiveTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        stack=ExitStack()
        self.addCleanup(stack.close)
        self.root=Path(stack.enter_context(TemporaryDirectory()))
        self.parent=self.root/'docker'
        self.parent.mkdir()
        (self.root/'owners').mkdir()
        self.key=hashlib.sha256(PROFILE['userId'].encode()).hexdigest()
        self.graph=self.parent/self.key
        self.graph.mkdir(mode=0o700)
        self.engine=self.graph/'engine'
        self.engine.mkdir(mode=0o700)
        self.engine.chmod(0o710)
        (self.engine/'payload').write_bytes(b'x'*8000)
        def trash(parent,_):
            try: os.mkdir('.retired',0o700,dir_fd=parent)
            except FileExistsError: pass
            return open_entry(parent,'.retired',os.O_DIRECTORY)
        @contextmanager
        def held(profile,settings):
            self.assertIn(profile['role'],('user','guest'))
            if not self.graph.exists():
                yield None
                return
            a=os.open(self.parent,os.O_DIRECTORY)
            b=os.open(self.graph,os.O_DIRECTORY)
            try: yield a,self.key,b,open_entry,lambda:None
            finally:
                os.close(a)
                os.close(b)
        @contextmanager
        def database():
            with closing(sqlite3.connect(self.root/'metadata.sqlite')) as db:
                db.row_factory=sqlite3.Row
                db.execute('CREATE TABLE IF NOT EXISTS apps (owner TEXT, kind TEXT, profile TEXT)')
                yield db
        self.production_held=archive._held
        for name,target in (('_database',database),('_held',held),('_quota',lambda *_a,**_k:123),
                            ('_helpers',lambda:(lambda _root,_key:123,open_entry)),('_trash',trash)):
            stack.enter_context(patch.object(archive,name,target))
        stack.enter_context(patch.object(archive.execution,'STORAGE',self.root))
        stack.enter_context(patch.object(archive.execution,'load_settings',return_value=SETTINGS))
        stack.enter_context(patch.object(archive.execution,'_protected_directory'))
        stack.enter_context(patch.object(archive.execution,'verify_volume'))
        stack.enter_context(patch('services.hermes.identity.project_compose_runtime._quota',return_value=123))
        self.current=AsyncMock()
        self.turn={'chatId':'33','telegramId':'33','privateChat':True,'messageId':'900','inputId':'one',
                   'storageText':'да','storageBinding':tuple(PROFILE[k] for k in ('userId','profileId','role','generation'))}
        self.broker=SimpleNamespace(turns={100:self.turn},config={},authorize=AsyncMock(return_value=PROFILE))

    async def select(self):
        row=await archive.inspect(PROFILE,SETTINGS)
        item={'area':'docker','id':archive.ID,'version':row['version']}
        self.turn['storageAuthorized']=(archive.context(PROFILE,self.turn),'one',[item])
        return item

    async def test_physical_blocks_and_version_are_pinned_without_starting_an_engine(self):
        os.link(self.engine/'payload',self.engine/'second-name')
        report=await archive.inspect(PROFILE,SETTINGS)
        self.assertEqual(report['sizeBytes'], (self.graph.stat().st_blocks+self.engine.stat().st_blocks+(self.engine/'payload').stat().st_blocks)*512)
        self.assertEqual(report,await archive.inspect(PROFILE,SETTINGS))
        item=await self.select()
        (self.engine/'payload').write_bytes(b'updated')
        self.assertEqual(await archive.remove(self.broker,100,PROFILE,item,self.current),{'status':'changed'})
        self.assertTrue(self.graph.is_dir())

    async def test_private_authority_and_cold_identity_are_rechecked_before_detach(self):
        item=await self.select()
        self.turn.pop('storageAuthorized')
        with self.assertRaises(PermissionError):
            await archive.remove(self.broker,100,PROFILE,item,self.current)
        item=await self.select()
        self.broker.authorize.side_effect=[PROFILE,{**PROFILE,'role':'creator','generation':4}]
        with self.assertRaises(PermissionError):
            await archive.remove(self.broker,100,PROFILE,item,self.current)
        self.assertTrue(self.graph.is_dir())

    async def test_recovery_finishes_only_the_detached_inode_and_replay_preserves_new_root(self):
        outside=self.root/'public-fixture'
        outside.write_text('keep')
        (self.engine/'symbolic').symlink_to(outside)
        item=await self.select()
        with patch.object(archive,'_empty',side_effect=OSError('interrupted after detach')):
            with self.assertRaises(OSError):
                await archive.remove(self.broker,100,PROFILE,item,self.current)
        self.assertFalse(self.graph.exists())
        self.graph.mkdir()
        (self.graph/'fresh').write_text('later generation')
        with archive._database() as db,db:
            db.executemany('INSERT INTO apps VALUES (?,?,?)',[(PROFILE['userId'],kind,json.dumps({'generation':g}))
                for kind,g in [('compose',2),('compose',4),('app',1)]])
        self.assertFalse(await archive.reconcile(SETTINGS))
        with archive._database() as db:
            self.assertEqual(sorted((r['kind'],json.loads(r['profile'])['generation']) for r in db.execute('SELECT * FROM apps')),
                             [('app',1),('compose',4)])
        self.assertEqual(await archive.remove(self.broker,100,PROFILE,item,self.current),{'status':'deleted'})
        self.assertEqual((self.graph/'fresh').read_text(),'later generation')
        self.assertEqual(outside.read_text(),'keep')
        self.assertEqual(list((self.parent/'.retired').iterdir()),[])

    async def test_hard_links_outside_the_retained_root_leave_all_data_in_place(self):
        os.link(self.engine/'payload',self.root/'other')
        with self.assertRaises(PermissionError):
            await archive.inspect(PROFILE,SETTINGS)

    def test_scan_leaves_operator_free_to_fence_before_final_detach(self):
        self.graph.chmod(0o700)
        grants=self.root/'project-grants'
        grants.mkdir()
        locks=[grants/(self.key+suffix) for suffix in ('.writer','.lock')]
        for path in locks:
            path.touch(mode=0o600)
        ids={p.stat().st_ino for p in locks}
        account=SimpleNamespace(pw_uid=os.getuid(),pw_gid=os.getgid(),pw_name='fixture')
        if not account.pw_uid or not account.pw_gid:
            self.skipTest('Requires a non-root synthetic owner')
        fstat=os.fstat
        def owned(fd):
            row=fstat(fd)
            if row.st_ino in ids:
                return SimpleNamespace(st_uid=0,st_mode=row.st_mode,st_nlink=1)
            return row
        with patch.object(archive.execution,'SETTINGS',self.root/'project-runner.json'), \
                patch.object(archive,'_cold'),patch.object(archive.pwd,'getpwnam',return_value=account), \
                patch.object(archive.os,'getgrouplist',return_value=[account.pw_gid]),patch.object(archive.os,'fstat',owned):
            with self.production_held(PROFILE,SETTINGS) as held, locks[0].open() as writer:
                fcntl.flock(writer,fcntl.LOCK_EX|fcntl.LOCK_NB)
                fcntl.flock(writer,fcntl.LOCK_UN)
                held[-1]()
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(writer,fcntl.LOCK_EX|fcntl.LOCK_NB)
            (grants/(self.key+'.json')).write_text('{}')
            with self.assertRaises(PermissionError), self.production_held(PROFILE,SETTINGS):
                pass

    def test_owner_manager_must_be_offline_even_for_readonly_inspection(self):
        account=SimpleNamespace(pw_uid=1234,pw_gid=1234)
        with patch.object(archive.subprocess,'check_output',return_value='active'):
            with self.assertRaises(BlockingIOError):
                archive._cold(self.key,account)


if __name__=='__main__':
    unittest.main()
