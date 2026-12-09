import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createPublisher } from '../dist/publisher.js';
import { subjects } from '../../artifacts/contracts/index.mjs';

test('private publisher rejects stale GET and idempotent publish even with matching cache bytes', async t => {
  const root = await mkdtemp(join(process.cwd(), 'publisher-fixture-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const id = randomUUID(), owner = 'fixture-owner', input = join(root, 'input'), cache = join(root, 'cache');
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const name = 'source.txt', bytes = Buffer.from('existing');
  await mkdir(input); await mkdir(join(cache,id),{recursive:true});
  const pending = join(input,name), local = join(cache,id,name);
  await writeFile(pending,bytes); await writeFile(local,bytes);
  const artifact = {artifactId:id,ownerId:owner,filename:name,status:'ready',sha256:sha(bytes),sizeBytes:bytes.length,
    mimeType:'text/plain',internalUrl:'http://files.test/files/'+id,details:{agentPublisher:{sha256:sha(bytes),sizeBytes:bytes.length}}};
  let gets = 0;
  const port = {
    request: async subject => {
      if(subject === subjects.get) {gets++; return artifact;}
      assert.equal(subject,subjects.prepare);
      return {artifact, uploadUrl:'http://files.test/upload/fixture'};
    },
    fetch: async () => assert.fail('no HTTP during a revoked cache replay')
  };
  const publisher = await createPublisher({ownerId:owner,resultRoot:cache,allowedReadRoots:[input],
    artifacts:{baseUrl:'http://files.test',nats:{servers:[]}}},port,owner);
  t.after(() => publisher.close());
  assert.equal((await publisher.fetchFile({artifactId:id})).localPath,local);
  await writeFile(join(cache,'.deleted-'+sha(owner)+'-'+id),'');
  await assert.rejects(publisher.fetchFile({artifactId:id}),{code:'ARTIFACT_DELETED'});
  await assert.rejects(publisher.publishFile({path:pending,requestId:'stable'}),{code:'ARTIFACT_DELETED'});
  assert.deepEqual(await readFile(pending),bytes);
  assert.ok(gets>=3);
});
