import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
import uuid
from unittest.mock import AsyncMock, patch

import sys
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from files import identity, native
from files.store import FileError, FileMaterializationError, FileStore, deliver

class CacheRevocation(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.addCleanup(os.umask, os.umask(0o077))
        self.uid = os.getuid()
        self.enterContext(patch.object(identity, 'PUBLISHER_UID', self.uid))
        self.base = Path(self.enterContext(tempfile.TemporaryDirectory(dir=Path.cwd())))
        self.home, self.cache = self.base/'home', self.base/'private'
        self.results, self.ingress = self.home/'results', self.base/'ingress'
        self.aid = str(uuid.uuid4())
        self.source = self.cache/self.aid/'film.mov'
        self.path = self.results/self.aid/'film.mov'
        for p in (self.results, self.source.parent, self.ingress, self.home/'workspace'):
            p.mkdir(mode=0o700, parents=True)
        self.source.write_bytes(b'movie')
        self.item = dict(artifactId=self.aid, filename='film.mov', localPath=str(self.source), mimeType='video/quicktime',
                         sizeBytes=5,sha256=hashlib.sha256(b'movie').hexdigest())
        self.profile = dict(userId='synthetic-owner', home=str(self.home),profileId='test-profile')
        self.deleted = {**self.item,'status':'deleted','ownerId':self.profile['userId']}
        self.control = AsyncMock()
        self.control.call.return_value = self.item
        self.cfg = dict(artifactCacheRoots={str(self.uid):str(self.cache)}, stagingRoot=str(self.base/'staging'),
                        ingressUid=self.uid, ingressDeliveryRoot=str(self.ingress))
        self.port = identity.OwnerFiles(self.cfg,self.control)

    def purge(self):
        return self.port.purge_publisher_copy(self.uid,self.profile,self.deleted)

    async def test_replay_clears_recorded_home_and_ingress_retains_independent_copy(self):
        await self.port.fetch(self.uid,self.profile,{'artifactId':self.aid})
        delivered = await self.port.fetch(self.uid,self.profile,{'artifactId':self.aid},ingress=True)
        own = self.home/'workspace'/'own.mov'
        own.write_bytes(self.path.read_bytes())
        with self.assertRaises(PermissionError):
            self.port.purge_publisher_copy(self.uid,self.profile,{**self.deleted,'ownerId':'another'})
        self.assertEqual(self.purge(),'cleared')
        self.port = identity.OwnerFiles(self.cfg,self.control)
        self.assertEqual(self.purge(),'absent')
        for area in ('home','ingress'):
            self.assertEqual(self.port.retire_profile_copy(self.uid,self.profile,area,self.deleted),'cleared')
            self.assertEqual(self.port.retire_profile_copy(self.uid,self.profile,area,self.deleted),'absent')
        self.assertFalse(self.path.exists())
        self.assertFalse(Path(delivered['localPath']).exists())
        self.assertEqual(own.read_bytes(),b'movie')
        self.source.parent.mkdir()
        self.source.write_bytes(b'movie')  # Simulate a delayed write or stale trusted response.
        with self.assertRaisesRegex(FileNotFoundError,'ARTIFACT_DELETED'):
            self.port.materialize(self.uid,self.profile,self.item)
        with self.assertRaisesRegex(FileNotFoundError,'ARTIFACT_DELETED'):
            await self.port.fetch(self.uid,self.profile,{'artifactId':self.aid},ingress=True)

    async def test_reserved_slot_uses_artifact_id_and_bytes_without_creation_history(self):
        self.path.parent.mkdir()
        self.path.write_bytes(b'movie')
        await self.port.fetch(self.uid,self.profile,{'artifactId':self.aid})
        with self.assertRaises(FileNotFoundError):
            self.port.retire_profile_copy(self.uid,self.profile,'home',self.deleted)
        # The owner installed different bytes at the reserved path.
        self.path.write_bytes(b'other')
        with self.assertRaisesRegex(PermissionError,'CACHE_DESTINATION_CHANGED'):
            await self.port.fetch(self.uid,self.profile,{'artifactId':self.aid})
        self.assertEqual(self.path.read_bytes(),b'other')
        self.purge()
        self.assertEqual(self.port.retire_profile_copy(self.uid,self.profile,'home',self.deleted),'preserved')
        delivery=self.results/'.delivery'/('a'*64)/('0-'+self.aid+'.mov')
        delivery.parent.mkdir(parents=True)
        delivery.write_bytes(b'movie')
        for p in (delivery,self.path):
            with self.assertRaisesRegex(FileNotFoundError,'ARTIFACT_DELETED'):
                await self.port.publish(self.uid,self.profile,dict(path=str(p),requestId='task'))
        self.assertEqual({a.args[0] for a in self.control.call.await_args_list},{'artifacts.fetch'})
        self.assertEqual(self.path.read_bytes(),b'other')

    async def test_preexisting_result_clears_only_exact_reserved_copy(self):
        self.path.parent.mkdir()
        self.path.write_bytes(b'movie')
        other = self.path.with_name('another.mov')
        other.write_bytes(b'movie')
        project = self.home/'workspace'/'film.mov'
        project.write_bytes(b'movie')
        self.purge()
        for expected in ('cleared', 'absent'):
            self.assertEqual(self.port.retire_profile_copy(self.uid,self.profile,'home',self.deleted), expected)
        self.assertEqual(other.read_bytes(), b'movie')
        self.assertEqual(project.read_bytes(), b'movie')

    async def test_preserve_uncertain_privileged_copy_and_deny_reads_after_restart(self):
        self.source.write_bytes(b'other')
        self.assertEqual(self.purge(),'preserved')
        self.assertEqual(self.purge(),'preserved')
        self.assertEqual(self.source.read_bytes(),b'other')
        self.assertTrue((self.cache/self.port.marker_name(self.profile,self.aid)).is_file())
        with self.assertRaisesRegex(FileNotFoundError,'ARTIFACT_DELETED'):
            await self.port.read_text(self.uid,self.profile,{'artifactId':self.aid})

    async def test_managed_delivery_recovery_preserves_changed_file_and_old_output_set(self):
        self.path.parent.mkdir()
        self.path.write_bytes(b'movie')
        class Backend:
            deleted = False
            def call(inner, method, params, **kwargs):
                if method == 'files.get':
                    return {**self.item, 'status':'deleted' if inner.deleted else 'ready'}
                if method == 'files.fetch' and not inner.deleted:
                    return {**self.item,'localPath':str(self.path)}
                raise RuntimeError('NOT_READY')
        backend=Backend()
        files=FileStore(self.base/'state',self.results,self.profile['userId'],backend)
        with patch.object(native,'_store',files):
            def rendered(op):
                output=native.final_text('MEDIA:artifact:'+self.aid,op)
                return Path(json.loads(output.removeprefix('MEDIA:')))
            first=rendered('one')
            second=rendered('two')
            third=rendered('three')
            replacement=self.base/'replacement'
            replacement.write_bytes(b'movie')
            os.replace(replacement,second)
            third.chmod(0o600)
            third.write_bytes(b'altered')
            self.assertNotIn('MEDIA:',native.final_text('MEDIA:artifact:'+self.aid,'three'))
            extra=self.results/'.delivery'/('e'*64)/('7-'+self.aid+'.mov')
            extra.parent.mkdir()
            extra.write_bytes(b'movie')
            with files.db() as db:
                db.execute('DELETE FROM aliases')
            sibling=first.with_suffix('.txt')
            sibling.write_bytes(b'movie')
            with self.assertRaisesRegex(FileError, 'FILE_REFERENCE_MISMATCH'):
                files.resolve(sibling, 'different-extension')
            with self.assertRaisesRegex(PermissionError, 'Artifact mismatch'):
                await self.port.publish(self.uid,self.profile,{'path':str(sibling),'requestId':'sibling'})
            backend.deleted=True
            reports=files.retire_delivery_copies(self.aid)
            self.assertEqual(reports[str(first)],'cleared')
            self.assertEqual(reports[str(second)],'cleared')
            self.assertEqual(reports[str(extra)],'cleared')
            self.assertEqual(reports[str(third)],'preserved')
            self.assertNotIn(str(first),files.retire_delivery_copies(self.aid))
            items,mode=native.output_items([str(third)])
            sender=AsyncMock()
            with self.assertRaisesRegex(FileMaterializationError,'ARTIFACT_DELETED'):
                await deliver(files,'old-delivery',items,sender,mode)
            sender.assert_not_called()
            native.release_set(items[0]['_setId'])
            self.assertEqual(sibling.read_bytes(), b'movie')
            self.assertFalse(second.exists())
            self.assertEqual(third.read_bytes(),b'altered')

    async def test_worker_fails_closed_without_aliases_for_delivery_and_recovery(self):
        self.path.parent.mkdir()
        self.path.write_bytes(b'legacy')
        delivery=self.results/'.delivery'/('b'*64)/('12-'+self.aid+'.mov')
        delivery.parent.mkdir(parents=True)
        delivery.write_bytes(b'old delivery')
        deleted_id = self.aid
        class Port:
            def __init__(self):
                self.calls=[]
                self.status='deleted'
            def call(self, method,args,**kwargs):
                self.calls.append(method)
                if method=='files.get':
                    status = 'deleted' if args['artifactId'] == deleted_id else self.status
                    return dict(artifactId=args['artifactId'],status=status)
                raise RuntimeError('NOT_READY')
        backend=Port()
        files=FileStore(self.base/'state',self.results,'owner',backend)
        alias=self.home/'workspace'/'linked.mov'
        alias.symlink_to(self.path)
        for p in (self.path,delivery,alias):
            with self.assertRaisesRegex(FileError,'ARTIFACT_DELETED'):
                files.publish(p,'repeat')
            with self.assertRaisesRegex(FileError,'ARTIFACT_DELETED'):
                files.resolve(p,'resolve')
        sender=AsyncMock()
        ref={k:self.item[k] for k in ('artifactId','filename','sizeBytes','sha256','mimeType')}
        with self.assertRaisesRegex(FileMaterializationError,'ARTIFACT_DELETED'):
            await deliver(files,'send',[{'file':ref,'caption':'','presentation':'document'}],sender)
        sender.assert_not_called()
        with files.db() as db:
            db.execute('INSERT INTO publications VALUES (?,?,0)',('retry',str(delivery)))
        # A different, still-in-flight artifact keeps its receipt for retry.
        other=str(uuid.uuid4())
        transient=self.results/other/'other.mov'
        with files.db() as db:
            db.execute('INSERT INTO publications VALUES (?,?,0)',('transient',str(transient)))
        backend.status='pending'
        with self.assertRaisesRegex(FileError,'ARTIFACTS_UNAVAILABLE'):
            files.resume_publications()
        with files.db() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM publications WHERE confirmed=0").fetchone()[0],1)
        backend.status='deleted'
        files.resume_publications()
        with files.db() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM publications').fetchone()[0],0)
        self.assertNotIn('files.publish',backend.calls)
        with files.db() as db:
            db.execute('INSERT OR REPLACE INTO aliases VALUES (?,?,?)',(str(self.path),self.aid,'{}'))
        files.cleanup('unrelated')
        self.assertEqual(self.path.read_bytes(),b'legacy')


if __name__ == '__main__':
    unittest.main()
