// ABOUTME: Проверяет общий снимок каталога, смену страницы, недоступный источник и гостевую границу.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {catalogQuery,openCatalogStore} from '../storage-catalog.mjs';
const project={name:'source.mp4',id:'edit/source.mp4',sizeBytes:2000,modified:'2025',purpose:'unknown',project:'edit'};
const artifact={ownerId:'alice',filename:'output.mov',artifactId:'video1',status:'ready',mimeType:'video/quicktime',
  title:'Смонтированное видео',details:{storage:{purpose:'output'}},createdAt:'2026',storage:{committedBytes:4200,version:'v1'}};
async function build(read, options={}) {
 const input={profile:{userId:'alice',role:'user'},limit:1,fileQuery:catalogQuery({category:'video'}),...options};
 let page=await read(input);
 assert.equal(page.status,'building');
 while(page.status==='building') {
  await new Promise(resolve=>setImmediate(resolve));
  page=await read({...input,cursor:page.nextCursor});
 }
 return {page,input};
}
test('both sources are sorted before paging, including partial upload sizes',async t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());let reads=0;
 const read=openCatalogStore({db,wire:async()=>{reads++;return {items:[artifact],total:1}},projectFiles:async function*(){yield project;}});
 const {page,input}=await build(read);assert.equal(page.total,2);assert.equal(page.items[0].purpose,'output');
 const second=await read({...input,cursor:page.nextCursor});assert.equal(second.items[0].id,project.id);assert.equal(reads,1);
});
test('a newly applied profile cannot use the previous catalog',async t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 const read=openCatalogStore({db,wire:async()=>({items:[artifact],total:1}),projectFiles:async function*(){yield project;}});
 const profile={userId:'alice',role:'user',profileId:'one',generation:4,appliedGeneration:3};
 const {page,input}=await build(read,{profile,includeManaged:true});
 const next={...profile,appliedGeneration:4};
 await assert.rejects(read({...input,profile:next,cursor:page.nextCursor}),/SNAPSHOT_EXPIRED/);
 assert.throws(()=>read.select(next,[]),/SNAPSHOT_EXPIRED/);
});
test('guest skips project source and foreign page is never disclosed',async t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());let visits=0;
 const read=openCatalogStore({db,wire:async()=>({items:[{...artifact,ownerId:'bob'}],total:1}),projectFiles:async function*(){visits++;}});
 const {page}=await build(read,{profile:{userId:'alice',role:'guest'}});
 assert.equal(page.total,0);assert.deepEqual(page.missing,['artifact']);assert.equal(visits,0);
});
test('an unreadable project leaves the artifact page available',async t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 const read=openCatalogStore({db,wire:async()=>({items:[artifact],total:1}),projectFiles:async function*(){throw Error('unavailable');}});
 const {page}=await build(read);assert.deepEqual(page.missing,['project']);assert.equal(page.total,1);
});
test('a second reader and a new filter preserve the first reader’s snapshot',async t=>{
 const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
 let reads=0;
 const read=openCatalogStore({db,wire:async()=>{reads++;return {items:[artifact],total:1}},projectFiles:async function*(){yield project;}});
 const first=await build(read);
 await build(read);
 const filtered=await read({...first.input,reuse:true,fileQuery:catalogQuery({area:'project'})});
 assert.equal(filtered.items[0].id,project.id);
 const next=await read({...first.input,cursor:first.page.nextCursor});
 assert.equal(next.items[0].id,project.id);
 assert.equal(reads,2);
});
test('previous Artifacts serves a partial inventory with unknown upload sizes', async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const calls = [];
  const wire = async (_, request) => {
    calls.push(request);
    if (request.includeStorage) throw new Error('STORAGE_VIEW_UNSUPPORTED');
    return {total:2, items:[
      {...artifact, storage:undefined, sizeBytes:4200},
      {...artifact, artifactId:'upload', storage:undefined, sizeBytes:null, status:'pending'},
    ]};
  };
  const read = openCatalogStore({db, wire, projectFiles:async function*(){}});
  const {page} = await build(read, {limit:10});
  assert.deepEqual(calls.map(r => [r.filter.ownerId, r.includeStorage]), [['alice', true], ['alice', undefined]]);
  assert.deepEqual(page.missing, ['artifact']);
  assert.deepEqual(page.items.map(i => [i.sizeBytes, i.version]), [[4200, null], [null, null]]);
});
