// ABOUTME: Проверяет вызовы Дневника от личного профиля и привязку к установленному контейнеру.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOwnerDiary } from '../diary.mjs';

const user = {userId:'first-user',profileId:'first-profile'};
const id = 'a'.repeat(64);
const endpoint = {enabled:true, owners:[user],imageId:'sha256:'+'b'.repeat(64),packageDigest:'c'.repeat(64)};
const mounts = [
 ['/workspace','/opt/brai-components/release/diary/'+endpoint.packageDigest,false],
 ['/run/diary.json','/etc/brai-release/personal-services/diary/runtime.json',false],
 ['/run/diary-audio/runtime','/opt/brai-shared/diary-audio-runtime/'+'d'.repeat(64),false],
 ['/audio','/var/lib/brai-release/diary/audio-spool',true],
].map(([Destination,Source,RW])=>({Destination,Source,RW,Type:'bind'}));
function inspection(overrides={}) {
 const state = [id,'/brai-release-diary',endpoint.imageId,true,'healthy','1000:1000',
  {'com.docker.compose.project':'brai-release-diary','com.docker.compose.service':'diary'},
  ['/usr/local/bin/node'],['src/main.mjs'],mounts,
  {brai_release_artifacts_internal:{},brai_release_database_private:{},brai_release_nats_private:{}},{},true,1234];
 return Buffer.from(Object.assign(state,overrides).map(v=>JSON.stringify(v)).join('\n'));
}
test('Diary is listed only for an exact owner and profile; calls resolve the container afresh',async()=>{
 const calls=[];
 const docker=async(args, options)=>{
  if(args[0]==='inspect'){calls.push('inspect');return inspection();}
  assert.deepEqual(args.slice(0,5),['exec','-i','--user','1000:1000',id]);
  const message=JSON.parse(options.input);
  assert.equal(message.userId,user.userId);
  assert.equal(message.profileId,user.profileId);
  calls.push(message);
  return Buffer.from('{"entry":{"state":"ready"}}');
 };
 for(const profile of [{...user,userId:'other'},{...user,profileId:'other'}])
  assert.equal(createOwnerDiary(profile,endpoint,docker),null);
 const client=createOwnerDiary(user,endpoint,docker,async pid=>assert.equal(pid,1234));
 assert.deepEqual(client.list().map(t=>t.name),['diary_list','diary_get','diary_create_text']);
 const uuid='3ca93f4f-dd7a-49ce-aa00-870185914124';
 await client.call('diary_create_text',{requestId:uuid,text:'Первая строка.\nПоследняя строка.'});
 await client.call('diary_get',{id:uuid});
 await client.call('diary_list',{offset:50});
 assert.deepEqual(calls.filter(c=>c==='inspect'),['inspect','inspect','inspect']);
 assert.deepEqual(calls.filter(c=>c.path).map(c=>c.path),['/v1/entries','/v1/entry/'+uuid,'/v1/entries?offset=50']);
 await assert.rejects(client.call('diary_list',{ownerId:'other'}),/INVALID_ARGUMENT/);
 await assert.rejects(client.call('diary_get',{id:'../../health'}),/INVALID_ARGUMENT/);
});
test('Diary fails closed when the selected image, mount or network changes',async()=>{
 for (const override of [{2:'other-image'},{9:mounts.slice(1)},{10:{}},{11:{'3012/tcp':[]}}]) {
  const client=createOwnerDiary(user,endpoint,async args=>{
   assert.equal(args[0],'inspect');return inspection(override);
  });
  await assert.rejects(client.call('diary_list',{}),/UPSTREAM_UNAVAILABLE/);
 }
});

test('replacing a live Diary binding stops before a write or a read result', async()=>{
 let checks=0, executions=0;
 const client=createOwnerDiary(user,endpoint,async args=>{
  if(args[0]==='inspect')return inspection();
  executions++;return Buffer.from('{"entries":[]}');
 },async()=>{if(++checks>=2)throw Error('fixture mount changed');});
 await assert.rejects(client.call('diary_list',{}),/UPSTREAM_UNAVAILABLE/);
 assert.equal(executions,1);
 await assert.rejects(client.call('diary_create_text',{requestId:'3ca93f4f-dd7a-49ce-aa00-870185914124',text:'День'}),/OUTCOME_UNKNOWN/);
 assert.equal(executions,1);
});
