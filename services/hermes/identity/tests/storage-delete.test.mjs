// ABOUTME: Проверяет выбор по версии, персональный guard, права гостя и отображение управляемых данных.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {openCatalogStore,catalogQuery} from '../storage-catalog.mjs';
import {storageDelete} from '../storage-delete.mjs';

const profile={userId:'owner',role:'user',profileId:'profile',generation:4};
const version='a'.repeat(64), id='8bf14d04-6875-4f12-b1dd-43dc062a887f';
const artifact={ownerId:profile.userId,filename:'video.mp4',createdAt:'today',artifactId:id,status:'ready',storage:{committedBytes:48,version}};
const item={area:'artifact',id,version};
test('personal snapshot resolves exact revision and never discloses another generation or owner',async t=>{
  const read=openCatalogStore({db:new DatabaseSync(':memory:'),wire:async()=>({total:1,items:[artifact]}),
    projectFiles:async function*(){yield {...item,id:'edit/video.mp4',area:'project',name:'video.mp4',sizeBytes:24,project:'edit',status:'ready',purpose:'source',modified:'today'};},
    managedFiles:async function*(){yield {id:'engine',name:'Docker',area:'docker',sizeBytes:79,purpose:'dependency',category:'other',version:null,project:null,modified:'today',status:'managed'};}});
  t.after(()=>read.close());
  const req={profile,includeManaged:true,limit:10,fileQuery:catalogQuery({})};
  let page=await read(req);
  while(page.status==='building'){await new Promise(resolve=>setImmediate(resolve));page=await read({...req,cursor:page.nextCursor});}
  assert.equal(page.total,3);
  const selection=read.select(profile,[item],'удали video.mp4');
  assert.equal(selection.entries[0].size,48);
  assert.equal(selection.matches.length,2);
  assert.throws(()=>read.select({...profile,userId:'elsewhere'},[item],id));
  assert.throws(()=>read.select({...profile,generation:5},[item],id));
  assert.throws(()=>read.select(profile,[{...item,version:'1'.repeat(64)}],id));
});
test('owner guard is mandatory, catalog versions and current role reach upstream services',async()=>{
  const calls=[];
  const ctrl={deleteArtifact:async args=>{calls.push(args);return {...artifact,status:'deleted'};},
    removeProject:async args=>{calls.push(args);return {status:'changed'};}};
  const params={uid:501,op:'apply',item,ownerId:profile.userId,role:'user',profileId:profile.profileId,generation:4,commandId:'b'.repeat(64)};
  assert.equal((await storageDelete(params,ctrl,async()=>profile)).status,'deleted');
  assert.deepEqual(calls[0],{requestId:params.commandId,artifactId:id,guard:{ownerId:'owner',version}});
  for(const changed of [{ownerId:'other'},{generation:3},{role:'creator'}]) await assert.rejects(storageDelete({...params,...changed},ctrl,async()=>profile));
  const project={...params,item:{area:'project',id:'edit/file',version}};
  await storageDelete({...project,role:'guest'},ctrl,async()=>({...profile,role:'guest'}));
  assert.equal(calls.at(-1).role,'guest');
  const relinked = {...profile, generation:5, appliedGeneration:4};
  await assert.rejects(storageDelete(project,ctrl,async()=>relinked));
  await storageDelete({...project,generation:5},ctrl,async()=>relinked);
  assert.equal(calls.at(-1).generation,4);
  await storageDelete({...params,role:'guest'},ctrl,async()=>({...profile,role:'guest'}));
  assert.equal((await storageDelete(project,ctrl,async()=>profile)).status,'changed');
  assert.deepEqual(calls.at(-1),{userId:'owner',actorId:'owner',role:'user',profileId:'profile',generation:4,ownerCommandId:params.commandId,id:'edit/file',version});
});
test('personal Telegram command and delivered confirmation',()=>{
 const result=spawnSync('python3',['-B','-m','unittest','identity.tests.test_storage_cleanup'],{cwd:new URL('../../',import.meta.url),encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);
});
test('unknown modification time sorts last in both directions across fresh scans', async t=>{
  const historical=['2025-01-01','2026-01-01'];
  const read=openCatalogStore({db:new DatabaseSync(':memory:'),wire:async()=>({total:0,items:[]}),
    projectFiles:async function*(){},managedFiles:async function*(){
      for(const [id,stamp] of [['one',historical[0]],['engine',null],['two',historical[1]]])
        yield {area:id==='engine'?'docker':'publication',id,name:id,sizeBytes:16,purpose:'output',
          category:'other',project:null,version:null,status:'managed',modified:stamp};
    }});
  t.after(()=>read.close());
  for(const [order,expected] of [['asc',['one','two','engine']],['desc',['two','one','engine']],['asc',['one','two','engine']]]) {
    const req={profile,includeManaged:true,limit:10,fileQuery:catalogQuery({sort:'modified',order})};
    let page=await read(req);
    while(page.status==='building'){await new Promise(r=>setImmediate(r));page=await read({...req,cursor:page.nextCursor});}
    assert.deepEqual(page.items.map(r=>r.id),expected);
    assert.equal(page.items[2].modified,null);
  }
});
test('extended guest catalog lists only retained personal projects and isolates audited cursors',async t=>{
  const project={id:'edit/main.txt',name:'main.txt',sizeBytes:8,project:'edit',purpose:'source',status:'ready',modified:'2026',version};
  const hits=[];
  const read=openCatalogStore({db:new DatabaseSync(':memory:'),wire:async()=>({total:0,items:[]}),
    projectFiles:async function*(p,admin){hits.push(admin);yield project;},
    managedFiles:async function*(){yield {incomplete:'docker'};}});
  t.after(()=>read.close());
  const guest={...profile,role:'guest'};
  async function scan(opts) {
    const req={profile:guest,limit:10,fileQuery:catalogQuery({}),...opts};
    let page=await read(req);
    const token=page.nextCursor;
    while(page.status==='building'){await new Promise(r=>setImmediate(r));page=await read({...req,cursor:page.nextCursor});}
    return {page,token};
  }
  const legacy=await scan({operation:'admin-storage-files'});
  assert.equal(legacy.page.total,0);assert.deepEqual(legacy.page.missing,[]);
  const admin=await scan({operation:'admin-storage-files',includeManaged:true});
  assert.equal(admin.page.items[0].id,project.id);
  assert.match(admin.page.items[0].description,/Сохранённый файл/);
  const own=await scan({includeManaged:true});
  assert.equal(own.page.total,1);assert.equal(own.page.items[0].status,'retained');assert.deepEqual(hits,[true,true]);
  await assert.rejects(read({profile:guest,limit:10,fileQuery:catalogQuery({}),includeManaged:true,cursor:admin.token}));
  assert.equal(read.select(guest,[{id:project.id,area:'project',version}],project.name).entries[0].id,project.id);
});
test('legacy ascending size preserves prior SQLite null-first ordering',async t=>{
 const records=[['known',8],['unknown',null]];
 const read=openCatalogStore({db:new DatabaseSync(':memory:'),wire:async()=>({total:2,items:records.map(([key,size])=>({
    ...artifact,artifactId:key,filename:key,storage:{version,committedBytes:size},sizeBytes:size}))}),projectFiles:async function*(){}});
 t.after(()=>read.close());
 const req={profile,limit:10,fileQuery:catalogQuery({sort:'size',order:'asc'})};
 let page=await read(req);
 while(page.status==='building'){await new Promise(r=>setImmediate(r));page=await read({...req,cursor:page.nextCursor});}
 assert.deepEqual(page.items.map(r=>r.id),['unknown','known']);
});
test('scoped administrator session audits only storage and preserves Creator session contract', async()=>{
 const {Control}=await import('../control.mjs');
 const headers={cookie:'synthetic=only',origin:'https://test.invalid'};
 const calls=[];
 const control=new Control({origin:headers.origin,cursorKey:'q'.repeat(32),registry:async()=>({
    version:1,profiles:{'300':{userId:'test',profileId:'holder',role:'creator',status:'active',generation:4}}}),
    authCall:async(method,input)=>{
      calls.push([method,input.body]);
      if(method==='session' && !input.body.scope) return {status:200,body:null};
      if(method==='session')return {status:200,body:{user:{id:'admin',role:'admin',status:'active'},session:{id:'s'}}};
      return {status:200};
    }});
 control.usageRead=async()=>({usedBytes:64,limitBytes:null});
 assert.equal((await control.invoke('admin-storage-usage',{userId:'test',headers})).status,200);
 assert.deepEqual(calls.map(c=>c[1]),[{}, {scope:'admin-storage'}, {userId:'test',action:'storage.read'},{scope:'admin-storage'}]);
 const verified=control.authCall;
 control.authCall=(method,params)=>method==='admin-audit' ? Promise.resolve({status:401}) : verified(method,params);
 control.usageRead=async()=>assert.fail('Revoked administrator should not reach the disk');
 assert.equal((await control.invoke('admin-storage-usage',{userId:'test',headers})).status,403);
 control.authCall=verified;
 control.usageRead=async()=>{
   control.authCall=async()=>({status:200,body:{user:{id:'admin',status:'active',role:'user'},session:{id:'s'}}});
   return {usedBytes:64};
 };
 assert.equal((await control.invoke('admin-storage-usage',{userId:'test',headers})).status,403);
 control.authCall=verified;
 calls.length=0;
 assert.equal((await control.invoke('admin-memory-list',{userId:'test',headers})).status,403);
 assert.deepEqual(calls.map(c=>c[1]),[{}]);
});
