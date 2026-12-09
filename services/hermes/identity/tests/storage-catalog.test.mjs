// ABOUTME: Проверяет сортировку общего каталога до выдачи страницы и изоляцию владельцев.
import test from 'node:test';
import assert from 'node:assert/strict';
import {catalogPage,catalogQuery} from '../storage-catalog.mjs';
const profile={userId:'alice',role:'user'};
const project={name:'clip.mp4',id:'edit/clip.mp4',sizeBytes:2000,modified:'2025',purpose:'unknown',project:'edit'};
const artifact={ownerId:'alice',filename:'output.mov',artifactId:'video1',status:'ready',sizeBytes:4500,mimeType:'video/quicktime',
  title:'Смонтированное видео',details:{storage:{purpose:'output'}},createdAt:'2026'};
const source={profile,limit:1,query:catalogQuery({category:'video'}),wire:async()=>({items:[artifact],total:1}),
  projectFiles:async function*(){yield project;}};
test('both sources share category, ordering and pagination',async()=>{
 const first=await catalogPage(source);
 assert.equal(first.total,2);assert.equal(first.items[0].id,'video1');assert.equal(first.items[0].purpose,'output');
 const second=await catalogPage({...source,after:first.next});
 assert.equal(second.items[0].id,'edit/clip.mp4');assert.equal(second.next,null);
});
test('guest never opens project source',async()=>{
 const page=await catalogPage({...source,profile:{...profile,role:'guest'},projectFiles(){throw Error('unexpected');}});
 assert.equal(page.total,1);
});
test('foreign artifact causes failure before disclosure',async()=>{
 await assert.rejects(catalogPage({...source,wire:async()=>({items:[{...artifact,ownerId:'bill'}],total:1})}));
});
