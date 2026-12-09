// ABOUTME: Проверяет изоляцию ботов и квитанции обмена основного пути Telegram.
// ABOUTME: Реальный Unix-канал воспроизводит одновременные встречные RPC без Telegram и сети DEV.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer, createConnection} from 'node:net';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {createBridge,subjects} from '../intake/bridge.mjs';
import {GatewayPeer} from '../intake/gateway-rpc.mjs';
import {fileServer} from '../intake/files.mjs';

const owner = '00000000-0000-4000-8000-000000000001';
const packet = '00000000-0000-4000-8000-000000000002';
const binding = {botId:'12',credentialsRef:'test-bot'};
const event = {version:1,ownerId:owner,source:'telegram',type:'message.incoming',eventId:'event/77',
  data:{sourceRef:{botId:'12'}}};
const provenance = {packetId:packet,materialId:'test',revision:1,inputHash:'a'.repeat(64)};
const job = {ownerId:owner,packetId:packet,operationId:packet+'/hermes/0',event,provenance,
  context:{destination:{botId:'12'}}};

test('accepted jobs originate in the selected native gateway and bind exact provenance',async()=>{
  const bridge = createBridge({jetstream:()=>({})},{requestTimeoutMs:1000},async(bot,method,body)=>{
    assert.equal(bot,binding.botId);assert.equal(method,'hermes.submit');
    return {accepted:true,ownerId:owner,operationId:body.operationId,receiptRef:'database:1',provenance};
  });
  assert.equal((await bridge.submit('hermes',job)).receiptRef,'database:1');
  await assert.rejects(bridge.submit('hermes',{...job,ownerId:packet}));
  await assert.rejects(bridge.submit('hermes',{...job,context:{destination:{botId:'30'}}}));
  await assert.rejects(bridge.submit('hermes',{...job,provenance:{...provenance,inputHash:'bad'}}));
});
test('a publication requires a JetStream receipt and checks the native bot and fixed source',async()=>{
  const calls=[];
  const bridge = createBridge({jetstream:()=>({publish:async(...args)=>{
    calls.push(args);return {stream:'BRAI_INTAKE_INGRESS_V1',seq:calls.length,duplicate:false};
  }})},{requestTimeoutMs:1000},()=>assert.fail());
  const pub = e=>bridge.reverse(binding,'publish',{event:e});
  await pub(event);await pub(event);
  await pub({...event,data:{...event.data,text:'different'}});
  assert.equal(calls[0][0],'brai.intake.v1.ingress.telegram');
  assert.equal(calls[0][2].msgID,calls[1][2].msgID);
  assert.notEqual(calls[0][2].msgID,calls[2][2].msgID);
  await assert.rejects(pub({...event,data:{sourceRef:{botId:'9'}}}));
  await assert.rejects(pub({...event,source:'hermes_result'}));
  assert.equal(calls.length,3);
});
test('delivery authorization preserves explicit owner rejection and validates credential binding',async()=>{
  let deny=false;
  const bridge=createBridge({jetstream:()=>({}),request:async subject=>{
    assert.equal(subject,subjects.check);
    return deny ? {headers:new Map([['Nats-Service-Error-Code','409'],['Nats-Service-Error','DISABLED']]),
      json:()=>({code:'DISABLED',retryable:false})}
      : {json:()=>({allowed:true,credentialsRef:'different',resolutionId:'r',destinationHash:'h'})};
  }},{requestTimeoutMs:1000},()=>assert.fail());
  const check=()=>bridge.reverse(binding,'delivery.check',{resolutionId:'r',destinationHash:'h'});
  await assert.rejects(check());deny=true;assert.deepEqual(await check(),{allowed:false});
});
test('one Unix connection permits a nested reverse call and rejects a pending call on disconnect',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'intake-peer-')),path=join(dir,'gateway');
  const server=createServer();server.listen(path);await once(server,'listening');
  t.after(async()=>{server.close();await rm(dir,{recursive:true,force:true});});
  const accepted=once(server,'connection');
  const socket=createConnection(path),[remote]=await accepted;
  const caller=new GatewayPeer(socket,async(_method,params)=>({echo:params.id}));
  const peer=new GatewayPeer(remote,async(method,params)=>{
    if(method==='close'){peer.close();return {};}
    return peer.call('receipt',params,1000);
  });
  t.after(()=>{peer.close();caller.close();});
  assert.deepEqual(await caller.call('publish',{id:'same'},1000),{echo:'same'});
  await assert.rejects(caller.call('close',{},1000));
});
test('file reads authenticate and forward only an opaque key bound to its owner and bot',async t=>{
  let calls=0;
  const server=fileServer('local-only',async(bot,method,params)=>{
    calls++;assert.equal(bot,'12');assert.equal(method,'file.read');
    assert.equal(params.ownerId,owner);assert.equal(params.fileId,'key_A');assert.equal(params.offset,0);
    return {chunk:'YWJj',size:3,eof:true};
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const base='http://127.0.0.1:'+server.address().port+'/';
  const headers={Authorization:'Bearer local-only','Brai-Owner-Id':owner,'Brai-Bot-Id':'12'};
  assert.equal((await fetch(base+'key_A')).status,401);
  assert.equal((await fetch(base+'bad/key',{headers})).status,400);
  assert.equal(await (await fetch(base+'key_A',{headers})).text(),'abc');assert.equal(calls,1);
});
test('even an unknown outcome can only be reported by the gateway actually assigned this job',async()=>{
  let writes=0;
  const operationId=packet+'/hermes/0';
  const bridge=createBridge({jetstream:()=>({publish:async()=>{
    writes++;return {stream:'BRAI_INTAKE_INGRESS_V1',seq:101,duplicate:false};
  }}),request:async(subject,body)=>{
    assert.equal(subject,subjects.packet);
    assert.deepEqual(JSON.parse(body),{ownerId:owner,packetId:packet,operationId});
    return {json:()=>({ownerId:owner,packetId:packet,operationId,botId:'12',expectedSource:'hermes_result'})};
  }},{requestTimeoutMs:1000},()=>assert.fail());
  const message={event:{version:1,ownerId:owner,type:'operation.result',source:'hermes_result',eventId:'result-1',
    data:{outcome:'unknown',packetId:packet,operationId,result:{}}}};
  await assert.rejects(bridge.reverse({...binding,botId:'14'},'publish',message));
  assert.equal(writes,0);
  assert.equal((await bridge.reverse(binding,'publish',message)).seq,101);
});

test('native media submission reads the pinned Understanding version in the packet owner scope', async () => {
  const artifactId = '00000000-0000-4000-8000-000000000003';
  const resultRef = '00000000-0000-4000-8000-000000000004';
  const messageId = '00000000-0000-4000-8000-000000000005';
  const reference = {resultRef, version:1, agentReady:true, provenance};
  const audio = {...job, event:{...event, data:{...event.data, attachments:[{fileId:'voice'}]}},
    inboxRef:{messageId}, priorResults:[{kind:'understand', result:reference}]};
  const source = {direction:'incoming', inboxRef:messageId};
  const coverage = [{artifactId,position:0,status:'covered',code:null}];
  const representations = [{artifactId,position:0,kind:'transcript',text:'проверка'}];
  const initial = {...reference, source, coverage, representations};
  let available = initial, calls = 0;
  const bridge = createBridge({jetstream:()=>({}), request:async (subject, body) => {
    assert.equal(subject,subjects.material);
    assert.deepEqual(JSON.parse(body),{ownerId:owner,resultRef,version:1});
    return {json:()=>available};
  }}, {requestTimeoutMs:1000}, async (bot, method, input) => {
    calls++;
    assert.equal(method,'hermes.submit');
    assert.equal(bot,binding.botId);
    assert.deepEqual(input.priorResults,[{kind:'understand',result:initial}]);
    return {accepted:true,ownerId:owner,operationId:job.operationId,receiptRef:'native/1',provenance};
  });
  for (const invalid of [{...initial,version:2}, {...initial,source:{...source,inboxRef:packet}},
    {...initial,provenance:{...provenance,inputHash:'0'.repeat(64)}}]) {
    available=invalid;
    await assert.rejects(bridge.submit('hermes',audio));
  }
  assert.equal(calls,0);
  available={...initial,summary:null,summaryFailure:null};
  await bridge.submit('hermes',audio);
  assert.equal(calls,1);
  assert.deepEqual(audio.priorResults,[{kind:'understand',result:reference}]);
});
