// ABOUTME: Проверяет общий бот на отдельных Auth владельцах и точных Telegram адресах через реальный PostgreSQL.
// ABOUTME: Переданный пул принадлежит изолированной фикстуре.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createService} from '../../dist/domain.js';
import {createStore} from '../../dist/storage.js';
import {hash} from '../../dist/contracts.js';

export async function verifySharedChannels(owner,app) {
 const ownerA=randomUUID(),ownerB=randomUUID();
 const botId=BigInt('0x'+randomUUID().replaceAll('-','')).toString();
 const secondBot=(BigInt(botId)+1n).toString();
 const sourceId='telegram_shared_'+ownerA.replaceAll('-','');
 const binding={ownerIds:[],operations:[],sourceIds:[sourceId],replySourceIds:['hermes'],connectionIds:null};
 const callers={
  gateway:{...binding,trustedOwner:true,operations:['telegram.ensure'],replySourceIds:[],
   telegramBootstrap:[{sourceId,botId,credentialsRef:'telegram_active'},{sourceId,botId:secondBot,credentialsRef:'telegram_second'}]},
  intake:{...binding,trustedOwner:true,operations:['resolve']},
  egress:{...binding,trustedOwner:true,operations:['delivery.check']},
  outsider:{...binding,trustedOwner:true,operations:['delivery.check'],sourceIds:['unrelated']},
  admin:{...binding,ownerIds:[ownerA,ownerB],operations:['channels.create','channels.get','channels.publish','connections.create','connections.get','connections.publish']},
 };
 const fresh=()=>createService(createStore(app),callers,Buffer.alloc(32,11));
 const api=fresh();
 const request=(ownerId,actorId,chatId,threadId)=>({ownerId,actorId,sourceId,sourceRef:{botId,chatId,threadId}});
 const general=request(ownerA,'12001','-12001',null);
 const topicOne=request(ownerA,'12001','-12001','1');
 const topic=request(ownerA,'12001','-12001','7');
 const aliasTopic=request(ownerA,'12003','-12001','7');
 const bTopic=request(ownerB,'12002','-12001','7');
 const secondBotTopic={...topic,sourceRef:{...topic.sourceRef,botId:secondBot}};
 const secondBotBTopic={...bTopic,sourceRef:{...bTopic.sourceRef,botId:secondBot}};
 const alias=request(ownerA,'12003','12003',null);
 const ensure=(q,service=api)=>service.execute('telegram.ensure','gateway',q);
 const [first,...duplicates]=await Promise.all(Array.from({length:4},()=>ensure(topic)));
 for(const duplicate of duplicates)assert.deepEqual(duplicate,first);
 const [generalIds,topicOneIds,other,privateA,privateAlias,secondBotIds,secondBotOther]=await Promise.all([
  ensure(general),ensure(topicOne),ensure(bTopic),ensure(request(ownerA,'12001','12001',null)),ensure(alias),
  ensure(secondBotTopic),ensure(secondBotBTopic),
 ]);
 assert.equal(new Set([first,generalIds,topicOneIds,other,privateA,privateAlias,secondBotIds,secondBotOther].map(ids=>ids.channelId)).size,8);
 for(const ids of [generalIds,topicOneIds,privateA,privateAlias])assert.equal(ids.connectionId,first.connectionId);
 assert.equal(new Set([first,other,secondBotIds,secondBotOther].map(ids=>ids.connectionId)).size,4);
 assert.deepEqual(await ensure(topic,fresh()),first);
 const previous=await api.execute('channels.get','admin',{ownerId:ownerA,channelId:first.channelId});
 assert.deepEqual(previous.settings.allowedActorIds,['12001']);
 for(const result of await Promise.all([ensure(aliasTopic),ensure(aliasTopic,fresh())]))assert.deepEqual(result,first);
 const expanded=await api.execute('channels.get','admin',{ownerId:ownerA,channelId:first.channelId});
 assert.equal(expanded.version,previous.version+1);
 assert.deepEqual(expanded.settings.allowedActorIds,['12001','12003']);
 await assert.rejects(ensure(request(ownerA,'12001','12002',null)),{code:'FORBIDDEN'});
 await assert.rejects(ensure({...topic,sourceId:'other'}),{code:'FORBIDDEN'});
 await assert.rejects(ensure({...topic,sourceRef:{...topic.sourceRef,botId:'999'}}),{code:'FORBIDDEN'});
 await assert.rejects(api.execute('telegram.ensure','intake',topic),{code:'FORBIDDEN'});
 await assert.rejects(api.execute('channels.get','admin',{ownerId:ownerB,channelId:first.channelId}),{code:'NOT_FOUND'});

 const stamp=async()=> (await owner.query(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC',
  'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS time`)).rows[0].time;
 const asOf=await stamp();
 const incoming=({ownerId,actorId,sourceRef})=>({ownerId,sourceRef,operationId:randomUUID(),packetId:randomUUID(),sourceId,asOf,
  direction:'incoming',eventType:'message.incoming',author:{kind:'human',id:actorId},facts:{hasText:true,contentKinds:['text']},replyTo:null});
 for(const [route,ids] of [[general,generalIds],[topicOne,topicOneIds],[topic,first],[aliasTopic,first],[bTopic,other],[alias,privateAlias],[secondBotTopic,secondBotIds],[secondBotBTopic,secondBotOther]]){
  const resolved=await api.execute('resolve','intake',incoming(route));
  assert.deepEqual(resolved.destination,{transport:'telegram',connectionId:ids.connectionId,...route.sourceRef});
  assert.equal(resolved.channelId,ids.channelId);
 }
 await assert.rejects(api.execute('resolve','intake',{...incoming(aliasTopic),asOf:previous.effectiveFrom}),{code:'FORBIDDEN'});
 const inbox=incoming(topic),snapshot=await api.execute('resolve','intake',inbox);
 const outgoing={...inbox,operationId:randomUUID(),packetId:randomUUID(),sourceId:'hermes',direction:'outgoing',eventType:'message.outgoing',
  author:{kind:'agent',id:'hermes'},replyTo:{packetId:inbox.packetId,resolutionId:snapshot.resolutionId}};
 const reply=await api.execute('resolve','intake',outgoing);
 assert.deepEqual(reply.destination,snapshot.destination);
 const delivery={ownerId:ownerA,resolutionId:reply.resolutionId,destinationHash:hash(reply.destination)};
 assert.equal((await api.execute('delivery.check','egress',delivery)).credentialsRef,'telegram_active');
 const aliasInbox=incoming(aliasTopic),aliasSnapshot=await api.execute('resolve','intake',aliasInbox);
 const aliasReply=await api.execute('resolve','intake',{...outgoing,operationId:randomUUID(),packetId:randomUUID(),
  replyTo:{packetId:aliasInbox.packetId,resolutionId:aliasSnapshot.resolutionId}});
 const aliasDelivery={...delivery,resolutionId:aliasReply.resolutionId,destinationHash:hash(aliasReply.destination)};
 const aliasPermission=await api.execute('delivery.check','egress',aliasDelivery);
 assert.equal(aliasPermission.channelVersion,expanded.version);
 assert.equal(aliasPermission.credentialsRef,'telegram_active');
 const secondInbound=incoming(secondBotTopic),secondSnapshot=await api.execute('resolve','intake',secondInbound);
 const secondReply=await api.execute('resolve','intake',{...outgoing,sourceRef:secondBotTopic.sourceRef,operationId:randomUUID(),packetId:randomUUID(),
  replyTo:{packetId:secondInbound.packetId,resolutionId:secondSnapshot.resolutionId}});
 assert.equal((await api.execute('delivery.check','egress',{...delivery,resolutionId:secondReply.resolutionId,
  destinationHash:hash(secondReply.destination)})).credentialsRef,'telegram_second');
 await assert.rejects(api.execute('delivery.check','egress',{...delivery,ownerId:ownerB}),{code:'NOT_FOUND'});
 await assert.rejects(api.execute('delivery.check','outsider',delivery),{code:'FORBIDDEN'});
 await assert.rejects(api.execute('delivery.check','egress',{...delivery,resolutionId:snapshot.resolutionId}),{code:'FORBIDDEN'});
 await assert.rejects(api.execute('resolve','intake',{...outgoing,operationId:randomUUID(),ownerId:ownerB}),{code:'NOT_FOUND'});

 const channel=await api.execute('channels.get','admin',{ownerId:ownerA,channelId:first.channelId});
 const raced=request(ownerA,'12001','-12002','8');
 const [discovery,creation]=await Promise.allSettled([ensure(raced),api.execute('channels.create','admin',{
  ownerId:ownerA,requestId:randomUUID(),actorId:null,reason:'fixture',connectionId:first.connectionId,kind:'topic',parentId:null,
  address:raced.sourceRef,settings:channel.settings,
 })]);
 assert.equal(discovery.status,'fulfilled');
 if(creation.status==='fulfilled')assert.equal(creation.value.result.id,discovery.value.channelId);
 else assert.equal(creation.reason.code,'VERSION_CONFLICT');
 const publish=(expectedVersion,settings)=>api.execute('channels.publish','admin',{
  ownerId:ownerA,channelId:first.channelId,requestId:randomUUID(),actorId:null,reason:'fixture',expectedVersion,settings,
 });
 const updated=await publish(channel.version,{...channel.settings,locationRef:'fixture:changed'});
 assert.equal((await api.execute('delivery.check','egress',delivery)).allowed,true);
 assert.equal((await api.execute('delivery.check','egress',aliasDelivery)).channelVersion,updated.result.version);
 await assert.rejects(ensure(request(ownerA,'12004','-12001','7')),{code:'FORBIDDEN'});
 assert.deepEqual(await fresh().execute('resolve','intake',outgoing),reply);
 const sameHistory=await api.execute('resolve','intake',{...outgoing,operationId:randomUUID(),asOf:await stamp()});
 assert.equal(sameHistory.locationRef,snapshot.locationRef);
 await publish(updated.result.version,{...updated.result.settings,allowedActorIds:['12099']});
 await assert.rejects(ensure(topic),{code:'FORBIDDEN'});
 await assert.rejects(ensure(aliasTopic,fresh()),{code:'FORBIDDEN'});
 await assert.rejects(api.execute('delivery.check','egress',delivery),{code:'FORBIDDEN'});
 await assert.rejects(api.execute('delivery.check','egress',aliasDelivery),{code:'FORBIDDEN'});
 await assert.rejects(api.execute('resolve','intake',{...inbox,operationId:randomUUID()}),{code:'FORBIDDEN'});
 assert.deepEqual(await fresh().execute('resolve','intake',inbox),snapshot);

 const connection=await api.execute('connections.get','admin',{ownerId:ownerA,connectionId:first.connectionId});
 await assert.rejects(api.execute('connections.create','admin',{
  ownerId:ownerB,sourceId,botId,requestId:randomUUID(),actorId:null,reason:'fixture',type:connection.type,settings:connection.settings,
 }),{code:'VERSION_CONFLICT'});
 await api.execute('connections.publish','admin',{
  ownerId:ownerA,connectionId:first.connectionId,requestId:randomUUID(),actorId:null,reason:'fixture',expectedVersion:connection.version,
  settings:{...connection.settings,allowedActorIds:['12001']},
 });
 await assert.rejects(ensure(alias),{code:'FORBIDDEN'});
 const rotated=await api.execute('connections.publish','admin',{
  ownerId:ownerA,connectionId:first.connectionId,requestId:randomUUID(),actorId:null,reason:'fixture',expectedVersion:connection.version+1,
  settings:{...connection.settings,allowedActorIds:['12001'],credentialsRef:'telegram_rotated'},
 });
 const generalInbox=incoming(general),generalSnapshot=await api.execute('resolve','intake',generalInbox);
 const generalReply=await api.execute('resolve','intake',{...outgoing,sourceRef:general.sourceRef,operationId:randomUUID(),packetId:randomUUID(),
  replyTo:{packetId:generalInbox.packetId,resolutionId:generalSnapshot.resolutionId}});
 const rotatedPermission=await api.execute('delivery.check','egress',{...delivery,resolutionId:generalReply.resolutionId,
  destinationHash:hash(generalReply.destination)});
 assert.equal(rotatedPermission.connectionVersion,rotated.result.version);
 assert.equal(rotatedPermission.credentialsRef,'telegram_rotated');
 await assert.rejects(ensure(general),{code:'FORBIDDEN'});
}
