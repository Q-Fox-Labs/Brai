// ABOUTME: Проверяет изоляцию контактов разных Auth owners через реальный PostgreSQL.
// ABOUTME: Пул принадлежит изолированной фикстуре, внешние аккаунты не используются.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createService} from '../../dist/domain.js';
import {createStore} from '../../dist/storage.js';

export async function verifySharedContacts(app){
 const ownerA=randomUUID(),ownerB=randomUUID();
 const callers={
  intake:{ownerIds:[],trustedOwner:true,operations:['resolve'],sourceIds:['telegram','telegram_other']},
  reader:{ownerIds:[ownerA],operations:['contacts.get','contacts.list'],sourceIds:[]},
 };
 const fresh=()=>createService(createStore(app),callers,Buffer.alloc(32,9));
 const api=fresh();
 const execute=(op,caller,q,service=api)=>service.execute(op,caller,q,{deadline:performance.now()+5000});
 const request=(ownerId,name,sourceId='telegram')=>({
  operationId:randomUUID(),packetId:randomUUID(),ownerId,sourceId,observedAt:'2026-12-08T15:00:00.000001Z',
  identity:{namespace:'telegram',externalId:'455123'},profile:{name},
 });
 const input=request(ownerA,'Alice');
 const [alice,bob,replay]=await Promise.all([
  execute('resolve','intake',input),execute('resolve','intake',request(ownerB,'Bob')),execute('resolve','intake',input),
 ]);
 assert.deepEqual(replay,alice);
 assert.notEqual(alice.contactId,bob.contactId);
 assert.notEqual(alice.identityId,bob.identityId);
 assert.deepEqual(alice.senderSnapshot,{name:'Alice',username:null,photoArtifactId:null,observedFields:['name']});
 assert.equal(alice.historyEvents[0].scope_id,ownerA);
 assert.equal(bob.historyEvents[0].scope_id,ownerB);
 const otherBot=await execute('resolve','intake',{...request(ownerA,'New Alice','telegram_other'),observedAt:'2026-12-08T15:00:00.000002Z'});
 assert.equal(otherBot.contactId,alice.contactId);
 assert.deepEqual(await execute('resolve','intake',input,fresh()),alice);
 await assert.rejects(execute('resolve','intake',{...input,profile:{name:'Other'}}),{code:'REQUEST_ID_CONFLICT'});
 await assert.rejects(execute('resolve','intake',{...input,sourceId:'untrusted'}),{code:'FORBIDDEN'});
 await assert.rejects(execute('contacts.get','reader',{ownerId:ownerA,contactId:bob.contactId}),{code:'NOT_FOUND'});
 await assert.rejects(execute('contacts.get','reader',{ownerId:ownerB,contactId:bob.contactId}),{code:'FORBIDDEN'});
 await assert.rejects(execute('contacts.get','intake',{ownerId:ownerA,contactId:alice.contactId}),{code:'FORBIDDEN'});
}
