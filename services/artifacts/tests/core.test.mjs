// ABOUTME: Проверяет доменные правила artifacts без PostgreSQL и транспорта.
// ABOUTME: Подмены портов проверяют сбои границ и сохраняют точные публичные DTO.
import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID,createHash} from "node:crypto";
import {mkdtemp, mkdir, readFile, writeFile, stat, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createFileStore} from "../dist/files.js";
import {createArtifactsCore} from "../dist/core.js";
import {validateRequest,validateResponse,subjects} from "../contracts/index.mjs";
const metadata={title:"Материал",filename:"../../source.bin",extension:"bin",mimeType:"application/octet-stream",source:"test"};
const clone=value=>value===undefined?undefined:structuredClone(value);
function fixture(overrides={}) {
  const artifacts=new Map(),outputs=new Map(),references=new Map(),relations=new Map(),links=new Map(),bytes=new Map(),temps=new Map();
  const sk=s=>JSON.stringify([s.ownerId,s.projectId,s.threadId,s.operationId]);
  const session={
    artifact:async id=>clone(artifacts.get(id.toLowerCase())),prepared:async requestId=>clone([...artifacts.values()].find(r=>r.artifact.requestId===requestId)),uploading:async token=>clone([...artifacts.values()].find(r=>r.uploadToken===token)),
    saveArtifact:async r=>{artifacts.set(r.artifact.artifactId,clone(r));},
    unfinished:async (after,limit)=>[...artifacts.values()].filter(r=>["pending","failed","deleting"].includes(r.artifact.status)&&(!after||r.artifact.artifactId>after)).map(r=>r.artifact.artifactId).sort().slice(0,limit),
    relation:async (m,o)=>clone(relations.get(m+o)),saveRelation:async r=>{relations.set(r.modelArtifactId+r.originalArtifactId,clone(r));},removeRelation:async(m,o)=>{relations.delete(m+o);},relations:async(id,limit=relations.size)=>clone([...relations.values()].filter(r=>[r.modelArtifactId,r.originalArtifactId].includes(id)).slice(0,limit)),
    reference:async s=>clone(references.get(sk(s))),saveReference:async r=>{references.set(sk(r.scope),clone(r));},references:async(s,ids,limit=references.size)=>clone([...references.values()].filter(r=>r.scope.ownerId===s.ownerId&&r.scope.projectId===s.projectId&&r.scope.threadId===s.threadId&&ids.includes(r.itemId)).slice(0,limit)),
    list:async input=>{const items=clone([...artifacts.values()].map(r=>r.artifact).filter(a=>a.ownerId===input.filter.ownerId));return {total:items.length,items:items.slice(input.offset,input.offset+input.limit)};},
    output:async(s,id)=>clone(outputs.get(JSON.stringify([s.ownerId,s.projectId,s.threadId,id]))),saveOutput:async b=>{outputs.set(JSON.stringify([b.ownerId,b.projectId,b.threadId,b.itemId]),clone(b));},outputs:async(s,ids)=>clone([...new Set(ids)].map(id=>outputs.get(JSON.stringify([s.ownerId,s.projectId,s.threadId,id]))).filter(Boolean)),
    link:async id=>clone(links.get(id)),requestedLink:async requestId=>clone([...links.values()].find(r=>r.requestId===requestId)),shared:async token=>clone([...links.values()].find(r=>r.token===token)),saveLink:async r=>{links.set(r.link.linkId,clone(r));},
    stats:async ownerId=>{const all=[...artifacts.values()].map(r=>r.artifact).filter(a=>a.ownerId===ownerId&&a.status==="ready");const originals=all.filter(a=>a.kind==="original"),copies=all.filter(a=>a.kind==="copy");return {originalCount:originals.length,copyCount:copies.length,totalCount:all.length,originalBytes:originals.reduce((n,a)=>n+a.sizeBytes,0),copyBytes:copies.reduce((n,a)=>n+a.sizeBytes,0),totalBytes:all.reduce((n,a)=>n+a.sizeBytes,0)};}
  };
  const store={withLocks:async(_keys,fn)=>fn(session,new AbortController().signal)};
  const files={
    verifyTemp() {},
    write:async(id,source,maxBytes,signal)=>{let chunks=[],sizeBytes=0;for await(const chunk of source){signal?.throwIfAborted();sizeBytes+=chunk.length;if(sizeBytes>maxBytes)throw Object.assign(new Error("PAYLOAD_TOO_LARGE"),{code:"PAYLOAD_TOO_LARGE"});chunks.push(chunk);}const value=Buffer.concat(chunks);temps.set(id,value);return {tempName:id,sizeBytes,sha256:createHash("sha256").update(value).digest("hex")};},
    publish:async(id,p)=>{bytes.set(id,temps.get(p.tempName));temps.delete(p.tempName);},inspect:async id=>{const value=bytes.get(id);return value?{sizeBytes:value.length,sha256:createHash("sha256").update(value).digest("hex")}:undefined;},remove:async id=>{bytes.delete(id);},removeTemp:async name=>{temps.delete(name);},staleTemps:async function*(){}
  };
  let clock=Date.now();const config={uploadBaseURL:"http://fixture",internalBaseURL:"http://internal",externalBaseURL:"https://share.invalid",maxUploadBytes:1024,staleTempAgeMs:10000,...overrides};
  const core=createArtifactsCore({store,files,config,now:()=>clock});
  const prepare=async(kind="original",ownerId="owner")=>core.execute("prepare",{requestId:randomUUID(),ownerId,kind,metadata});
  const uploaded=async(kind="original",ownerId="owner")=>{const p=await prepare(kind,ownerId);return core.upload(p.uploadUrl.split("/").at(-1),(async function*(){yield Buffer.from("content");})());};
  return {core,prepare,uploaded,session,store,files,artifacts,bytes,temps,config,advance:n=>{clock+=n;}};
}
const code=(expected)=>error=>error.code===expected;
test("core guards immutable ownership, bounded input and timestamps before ports",async()=>{
  const f=fixture({maxPageSize:2,maxReferenceItems:2,maxReferenceAttachments:1});
  const p=await f.prepare();
  await assert.rejects(f.core.execute("update",{requestId:"u",artifactId:p.artifact.artifactId,metadata:{ownerId:"other"}}),code("INVALID_ARGUMENT"));
  await assert.rejects(f.core.execute("prepare",{requestId:"x",ownerId:"owner",kind:"original",metadata:{...metadata,materialCreatedAt:null}}),code("INVALID_ARGUMENT"));
  await assert.rejects(f.core.execute("prepare",{requestId:"x",ownerId:"owner",kind:"original",metadata:{...metadata,materialCreatedAt:"2026-02-30T00:00:00Z"}}),code("INVALID_ARGUMENT"));
  await assert.rejects(f.core.execute("list",{filter:{ownerId:"owner"},sort:"sizeBytes",order:"desc",limit:3,offset:0}),code("PAYLOAD_TOO_LARGE"));
  await assert.rejects(f.core.execute(subjects.get,{artifactId:p.artifact.artifactId}),code("INVALID_ARGUMENT"));
});
test("prepare repeat retains stable bearer and conflicts on changed data",async()=>{
  const f=fixture(),input={requestId:"stable",ownerId:"owner",kind:"original",metadata};
  const one=await f.core.execute("prepare",input),two=await f.core.execute("prepare",{...input,metadata:{...metadata}});
  assert.deepEqual(two,one);assert.equal(validateResponse(subjects.prepare,one),true);
  await assert.rejects(f.core.execute("prepare",{...input,metadata:{...metadata,title:"changed"}}),code("CONFLICT"));assert.equal(f.artifacts.size,1);
});
test("publication failure leaves durable intent; reconciliation finalizes full bytes",async()=>{
  const f=fixture(),p=await f.prepare(),token=p.uploadUrl.split("/").at(-1);
  const publish=f.files.publish;f.files.publish=async(id,publication)=>{await publish(id,publication);throw new Error("lost result");};
  await assert.rejects(f.core.upload(token,(async function*(){yield Buffer.from("recover");})()),code("STORAGE_UNAVAILABLE"));
  assert.equal((await f.core.execute("get",{artifactId:p.artifact.artifactId})).status,"pending");assert.equal(f.bytes.size,1);
  assert.deepEqual(await f.core.reconcile(),{ready:1,failed:0,deleted:0,temps:0});
  const artifact=await f.core.execute("get",{artifactId:p.artifact.artifactId});assert.equal(artifact.status,"ready");assert.equal(artifact.sizeBytes,7);assert.equal(validateResponse(subjects.get,artifact),true);
  await assert.rejects(f.core.upload(token,(async function*(){yield Buffer.from("replace");})()),code("CONFLICT"));
});
test("ENOSPC and producer failure do not make a ready artifact",async()=>{
  const f=fixture(),p=await f.prepare();f.files.write=async()=>{throw Object.assign(new Error("full"),{code:"ENOSPC"});};
  await assert.rejects(f.core.upload(p.uploadUrl.split("/").at(-1),(async function*(){})()),code("STORAGE_UNAVAILABLE"));
  const artifact=await f.core.execute("get",{artifactId:p.artifact.artifactId});assert.equal(artifact.status,"failed");assert.equal(artifact.sizeBytes,null);assert.equal(f.bytes.size,0);
});
test("delete preserves history, relations and references, closes grants at deleting",async()=>{
  const f=fixture(),original=await f.uploaded(),copy=await f.uploaded("copy");
  await f.core.execute("relationAdd",{requestId:"r",modelArtifactId:copy.artifactId,originalArtifactId:original.artifactId});
  const reserve={scope:{ownerId:"owner",projectId:"p",threadId:"t",operationId:"o"},commandHash:"a".repeat(64),clientUserMessageId:"m",attachments:[{originalArtifactId:original.artifactId,modelArtifactId:copy.artifactId}]};
  await f.core.execute("referenceReserve",reserve);
  const grant=await f.core.execute("linkCreate",{requestId:"l",artifactId:original.artifactId});
  f.files.remove=async()=>{throw new Error("unlink unavailable");};
  await assert.rejects(f.core.execute("delete",{requestId:"d",artifactId:original.artifactId}),code("STORAGE_UNAVAILABLE"));
  await assert.rejects(f.core.shared(grant.link.url.split("/").at(-1)),code("NOT_FOUND"));
  const stats=await f.core.execute("stats",{ownerId:"owner"});assert.equal(stats.originalCount,0);assert.equal(stats.copyCount,1);
  f.files.remove=async id=>{f.bytes.delete(id);};await f.core.reconcile();
  const deleted=await f.core.execute("delete",{requestId:"again",artifactId:original.artifactId});assert.equal(deleted.status,"deleted");assert.equal(deleted.sizeBytes,original.sizeBytes);assert.equal(deleted.sha256,original.sha256);assert.equal(validateResponse(subjects.delete,deleted),true);
  assert.equal((await f.core.execute("relationList",{artifactId:original.artifactId})).items.length,1);
  assert.equal((await f.core.execute("referenceReserve",reserve)).created,false);
});
test("reference exact retries, ownership, confirm binding and exact history page",async()=>{
  const f=fixture(),original=await f.uploaded(),model=await f.uploaded("copy"),foreign=await f.uploaded("original","other");
  const scope={ownerId:"owner",projectId:"p",threadId:"t",operationId:"o"},input={scope,clientUserMessageId:"native",commandHash:"b".repeat(64),attachments:[{originalArtifactId:original.artifactId,modelArtifactId:model.artifactId}]};
  assert.equal((await f.core.execute("referenceReserve",input)).created,true);assert.equal((await f.core.execute("referenceReserve",input)).created,false);
  await assert.rejects(f.core.execute("referenceReserve",{...input,commandHash:"c".repeat(64)}),code("CONFLICT"));
  await assert.rejects(f.core.execute("referenceReserve",{...input,scope:{...scope,operationId:"foreign"},attachments:[{originalArtifactId:foreign.artifactId,modelArtifactId:model.artifactId}]}),code("CONFLICT"));
  await f.core.execute("referenceUpdateState",{scope,state:"unknown"});
  const confirm={scope,clientUserMessageId:"native",turnId:"turn",itemId:"item"};await f.core.execute("referenceConfirm",confirm);await f.core.execute("referenceConfirm",confirm);
  await assert.rejects(f.core.execute("referenceConfirm",{...confirm,itemId:"different"}),code("CONFLICT"));await assert.rejects(f.core.execute("referenceUpdateState",{scope,state:"not-sent"}),code("CONFLICT"));
  const query={ownerId:"owner",projectId:"p",threadId:"t"};assert.equal((await f.core.execute("referenceList",{scope:query,nativeItemIds:["item"]})).items.length,1);assert.equal((await f.core.execute("referenceList",{scope:query,nativeItemIds:["other-item"]})).items.length,0);
});
test("sharing requires explicit base, expires and revokes without duplicating request",async()=>{
  const f=fixture(),artifact=await f.uploaded(),input={requestId:"share",artifactId:artifact.artifactId,expiresAt:new Date(Date.now()+5000).toISOString()};
  const one=await f.core.execute("linkCreate",input);assert.deepEqual(await f.core.execute("linkCreate",input),one);const token=one.link.url.split("/").at(-1);assert.equal((await f.core.shared(token)).artifactId,artifact.artifactId);
  f.advance(6000);await assert.rejects(f.core.shared(token),code("NOT_FOUND"));
  const two=await f.core.execute("linkCreate",{requestId:"share2",artifactId:artifact.artifactId});await f.core.execute("linkRevoke",{requestId:"rev",linkId:two.link.linkId});await assert.rejects(f.core.shared(two.link.url.split("/").at(-1)),code("NOT_FOUND"));
  const disabled=createArtifactsCore({store:f.store,files:f.files,config:{...f.config,externalBaseURL:undefined}});await assert.rejects(disabled.execute("linkCreate",{requestId:"disabled",artifactId:artifact.artifactId}),code("SHARING_NOT_CONFIGURED"));
});

test("client cancellation after publication preserves ready completion",async()=>{
  const f=fixture(),p=await f.prepare(),controller=new AbortController(),publish=f.files.publish;
  f.files.publish=async(...args)=>{await publish(...args);controller.abort();};
  const artifact=await f.core.upload(p.uploadUrl.split("/").at(-1),(async function*(){yield Buffer.from("preserved");})(),controller.signal);
  assert.equal(artifact.status,"ready");assert.equal(artifact.sizeBytes,9);assert.equal(f.bytes.size,1);
});

test("Unicode limits count code points, preserve exact values and reject one extra character",async()=>{
  const f=fixture(),requestId="😀".repeat(256),ownerId="😀".repeat(128);
  const input={requestId,ownerId,kind:"original",metadata:{...metadata,title:"😀".repeat(512),filename:"😀".repeat(1024),source:"😀".repeat(128)}};
  const result=await f.core.execute("prepare",input);assert.equal(validateResponse(subjects.prepare,result),true);assert.equal(result.artifact.title,input.metadata.title);assert.equal(result.artifact.ownerId,ownerId);
  for(const [field,max] of [["title",512],["filename",1024],["mimeType",255],["source",128]])await assert.rejects(f.core.execute("prepare",{...input,metadata:{...input.metadata,[field]:"😀".repeat(max+1)}}),code("INVALID_ARGUMENT"));
  await assert.rejects(f.core.execute("prepare",{...input,requestId:requestId+"😀"}),code("INVALID_ARGUMENT"));assert.equal(f.artifacts.size,1);
});

test("sparse large pages and input arrays fit bytes without hidden default count limits",async()=>{
  const f=fixture(),original=await f.uploaded(),model=await f.uploaded("copy");
  const listing=await f.core.execute("list",{filter:{ownerId:"owner"},sort:"createdAt",order:"asc",limit:1001,offset:0});assert.equal(listing.limit,1001);assert.equal(listing.items.length,2);
  const scope={ownerId:"owner",projectId:"p",threadId:"t",operationId:"large"};
  const attachments=Array.from({length:101},()=>({originalArtifactId:original.artifactId,modelArtifactId:model.artifactId}));
  const reserved=await f.core.execute("referenceReserve",{scope,clientUserMessageId:"m",commandHash:"a".repeat(64),attachments});assert.equal(reserved.reference.attachments.length,101);
  const page=await f.core.execute("referenceList",{scope:{ownerId:"owner",projectId:"p",threadId:"t"},nativeItemIds:Array.from({length:1001},(_,n)=>"item-"+n)});assert.deepEqual(page,{items:[]});
});

test("streamed list rejects by serialized UTF8 budget and closes producer promptly",async()=>{
  const f=fixture({maxResultBytes:4096}),artifact=await f.uploaded();let read=0,closed=false;
  f.session.list=async()=>({total:10000,items:(async function*(){try{while(read<10000){read++;yield {...artifact,title:"😀".repeat(100)};}}finally{closed=true;}})()});
  await assert.rejects(f.core.execute("list",{filter:{ownerId:"owner"},sort:"createdAt",order:"asc",limit:10000,offset:0}),code("PAYLOAD_TOO_LARGE"));assert.equal(closed,true);assert.ok(read<10,"stop reading when the byte budget fills");
  f.session.list=async()=>({total:0,items:[]});assert.equal((await f.core.execute("list",{filter:{ownerId:"owner"},sort:"createdAt",order:"asc",limit:10000,offset:0})).total,0);
});

test("relation and reference iterators respect byte budgets and explicit local count limits",async()=>{
  const f=fixture({maxResultBytes:4096,maxRelations:2}),artifact=await f.uploaded();let relationClosed=false,referenceClosed=false;
  const relation={modelArtifactId:artifact.artifactId,originalArtifactId:artifact.artifactId,createdAt:artifact.createdAt};
  f.session.relations=async()=>((async function*(){try{for(let n=0;n<5;n++)yield relation;}finally{relationClosed=true;}})());
  await assert.rejects(f.core.execute("relationList",{artifactId:artifact.artifactId}),code("PAYLOAD_TOO_LARGE"));assert.equal(relationClosed,true);
  f.session.references=async()=>((async function*(){try{for(let n=0;n<1000;n++)yield {details:"😀".repeat(500)};}finally{referenceClosed=true;}})());
  await assert.rejects(f.core.execute("referenceList",{scope:{ownerId:"owner",projectId:"p",threadId:"t"},nativeItemIds:["i"]}),code("PAYLOAD_TOO_LARGE"));assert.equal(referenceClosed,true);
});

test("byte budget includes the final response envelope",async()=>{
  const f=fixture({maxResultBytes:10});
  await assert.rejects(f.core.execute("list",{filter:{ownerId:"owner"},sort:"createdAt",order:"asc",limit:1,offset:0}),code("PAYLOAD_TOO_LARGE"));
});

test("recovery preserves mismatched published bytes and closes invalid durable intent",async()=>{
  const f=fixture(),prepared=await f.prepare(),id=prepared.artifact.artifactId,record=f.artifacts.get(id);
  record.publication={tempName:id,sizeBytes:6,sha256:createHash("sha256").update("wanted").digest("hex")};f.temps.set(id,Buffer.from("wanted"));f.bytes.set(id,Buffer.from("unknown"));
  assert.equal((await f.core.reconcile()).failed,1);assert.equal(f.temps.size,0);assert.deepEqual(f.bytes.get(id),Buffer.from("unknown"));assert.equal((await f.core.execute("get",{artifactId:id})).status,"failed");
});

test('output bindings preserve ordered results, exact retries, ownership and deleted history',async()=>{
  const f=fixture(),first=await f.uploaded(),second=await f.uploaded(),foreign=await f.uploaded('original','foreign'),pending=await f.prepare();
  const input={ownerId:'owner',projectId:'p',threadId:'t',turnId:'turn',itemId:'item',artifactIds:[second.artifactId.toUpperCase(),first.artifactId]};
  const saved=await f.core.execute('outputBind',input);
  assert.deepEqual(saved.binding.artifactIds,[second.artifactId,first.artifactId]);assert.equal(validateResponse(subjects.outputBind,saved),true);
  assert.deepEqual(await f.core.execute('outputBind',{...input,artifactIds:saved.binding.artifactIds}),saved);
  for(const patch of [{turnId:'other'},{artifactIds:[first.artifactId,second.artifactId]}])await assert.rejects(f.core.execute('outputBind',{...input,...patch}),code('CONFLICT'));
  for(const artifactId of [foreign.artifactId,pending.artifact.artifactId])await assert.rejects(f.core.execute('outputBind',{...input,itemId:'new',artifactIds:[artifactId]}),code('CONFLICT'));
  await assert.rejects(f.core.execute('outputBind',{...input,itemId:'new',artifactIds:[randomUUID()]}),code('NOT_FOUND'));
  for(const artifactIds of [[],[first.artifactId,first.artifactId.toUpperCase()]])await assert.rejects(f.core.execute('outputBind',{...input,artifactIds}),code('INVALID_ARGUMENT'));
  const next=await f.core.execute('outputBind',{...input,itemId:'second',artifactIds:[first.artifactId]});
  const query={ownerId:'owner',projectId:'p',threadId:'t',itemIds:['second','missing','item','second']};
  assert.deepEqual(await f.core.execute('outputList',query),{bindings:[next.binding,saved.binding]});
  for(const patch of [{ownerId:'foreign'},{projectId:'other'},{threadId:'other'},{itemIds:[]}])assert.deepEqual(await f.core.execute('outputList',{...query,...patch}),{bindings:[]});
  assert.deepEqual(await f.core.execute('referenceList',{scope:{ownerId:'owner',projectId:'p',threadId:'t'},nativeItemIds:['item']}),{items:[]});
  await f.core.execute('delete',{requestId:'delete-output',artifactId:first.artifactId});
  assert.deepEqual(await f.core.execute('outputBind',input),saved);
  assert.deepEqual(await f.core.execute('outputList',query),{bindings:[next.binding,saved.binding]});
});

test('output response overflow closes its bounded source without truncation',async()=>{
  const f=fixture({maxResultBytes:1024});let closed=false;
  f.session.outputs=async()=>((async function*(){try{for(let n=0;n<10;n++)yield {itemId:String(n),padding:'x'.repeat(500)};}finally{closed=true;}})());
  await assert.rejects(f.core.execute('outputList',{ownerId:'owner',projectId:'p',threadId:'t',itemIds:['i']}),code('PAYLOAD_TOO_LARGE'));assert.equal(closed,true);
  assert.throws(()=>fixture({maxUploadBytes:2147483649}),code('INVALID_ARGUMENT'));
});

test("owner catalog versions guard permanent removal and retries",async()=>{
  const f=fixture(), prepared=await f.core.execute("prepare",{requestId:"catalog-delete",ownerId:"owner",kind:"original",metadata});
  const artifactId=prepared.artifact.artifactId;
  const list=()=>f.core.execute("list",{filter:{ownerId:"owner"},sort:"createdAt",order:"asc",limit:50,offset:0,includeStorage:true});
  const {version}= (await list()).items[0].storage;
  const remove=(ownerId,v,requestId="delete-1")=>f.core.execute("delete",{artifactId,requestId,guard:{ownerId,version:v}});
  await assert.rejects(remove("elsewhere",version),code("NOT_FOUND"));
  await f.core.execute("update",{artifactId,requestId:"change",metadata:{mimeType:"video/mp4"}});
  await assert.rejects(remove("owner",version),code("CONFLICT"));
  const expected=(await list()).items[0].storage.version;
  const response=await remove("owner",expected);
  assert.equal(response.status,"deleted");
  assert.equal(validateResponse(subjects.delete,response),true);
  assert.equal((await remove("owner",expected)).status,"deleted");
});

const chunk = 1048576;
const emptyChain = "0".repeat(64);

async function diskFixture(t, quota) {
  const root = await mkdtemp(join(tmpdir(), "catalog-delete-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const f = fixture({maxUploadBytes:2*chunk});
  const files = await createFileStore(root,quota);
  const key = createHash("sha256").update("owner").digest("hex");
  await mkdir(join(root,"tmp",key),{mode:0o700});
  // Use the same lock keys as the database adapter, with explicit barriers in concurrency tests.
  const tails = new Map();
  async function withLocks(keys,work) {
    const signal = new AbortController().signal;
    if (!keys.length) return work(f.session,signal);
    assert.equal(keys.length,1);
    const key = keys[0], previous = tails.get(key);
    let unlock;
    const pending = new Promise(resolve=>{unlock=resolve;});
    tails.set(key,pending);
    try {
      await previous;
      return await work(f.session,signal);
    } finally {
      unlock();
      if(tails.get(key)===pending)tails.delete(key);
    }
  }
  const store = {withLocks};
  const underlyingList = f.session.list;
  f.session.list = async input=>{
    const page = await underlyingList(input);
    if(input.includeStorage)for(const item of page.items){
      const record=f.artifacts.get(item.artifactId);
      item.storage={committedBytes:record.publication?.sizeBytes ?? record.resumable?.offset ?? 0};
    }
    return page;
  };
  const boot = (port=files)=>createArtifactsCore({config:f.config,store,files:port});
  const core = boot();
  const p = await core.execute("prepare",{requestId:randomUUID(),ownerId:"owner",kind:"original",metadata});
  const id=p.artifact.artifactId, token=p.uploadUrl.split("/").at(-1);
  const selection = async()=>{
    const page = await core.execute("list",{filter:{ownerId:"owner"},sort:"createdAt",order:"asc",limit:50,offset:0,includeStorage:true});
    return {artifactId:id,requestId:randomUUID(),guard:{ownerId:"owner",version:page.items.find(a=>a.artifactId===id).storage.version}};
  };
  return {...f,root,id,token,files,boot,core,selection,publicPath:join(root,"files",id),
    chunkInput:{offset:0,totalBytes:chunk+1,chain:emptyChain}};
}
async function* packet(bytes){yield Buffer.alloc(bytes,7);}

test("completed uploads from the pre-quota layout delete normally after upgrade",async t=>{
  const f=await diskFixture(t,false);
  await f.core.uploadChunk(f.token,{offset:0,totalBytes:3,chain:emptyChain},packet(3));
  const historical=f.artifacts.get(f.id).resumable;
  assert.ok(historical?.tempName && !historical.tempName.includes("/"));
  const afterUpgrade=f.boot(await createFileStore(f.root,true));
  const request=await f.selection();
  assert.equal((await afterUpgrade.execute("delete",request)).status,"deleted");
  await assert.rejects(readFile(f.publicPath),code("ENOENT"));
  assert.equal((await afterUpgrade.execute("delete",request)).status,"deleted");
});

test("an unsafe legacy pending path or unidentified published bytes stay untouched",async t=>{
  const f=await diskFixture(t,false);
  await f.core.uploadChunk(f.token,f.chunkInput,packet(chunk));
  const legacy=f.artifacts.get(f.id).resumable.tempName;
  const req=await f.selection();
  const afterUpgrade=f.boot(await createFileStore(f.root,true));
  await assert.rejects(afterUpgrade.execute("delete",req),code("DELETE_DATA_UNVERIFIED"));
  assert.equal((await afterUpgrade.execute("get",{artifactId:f.id})).status,"pending");
  assert.equal((await stat(join(f.root,"tmp",legacy))).size,chunk);
  await writeFile(f.publicPath,"unexpected published content");
  // Even a correctly named temporary file does not authorize unlinking other public bytes.
  await assert.rejects(f.core.execute("delete",req),code("DELETE_DATA_UNVERIFIED"));
  assert.equal(await readFile(f.publicPath,"utf8"),"unexpected published content");
  assert.equal((await stat(join(f.root,"tmp",legacy))).size,chunk);
  assert.equal(f.artifacts.get(f.id).artifact.status,"pending");
});

test("partial cancellation survives failure after temporary unlink and a lost final acknowledgement",async t=>{
  const f=await diskFixture(t,true);
  await f.core.uploadChunk(f.token,f.chunkInput,packet(chunk));
  const temp=join(f.root,"tmp",f.artifacts.get(f.id).resumable.tempName);
  const req=await f.selection();
  assert.equal(validateRequest(subjects.delete,req),true);
  await writeFile(temp,Buffer.concat([Buffer.alloc(chunk,7),Buffer.from('uncommitted')]));
  const interrupted=f.boot({...f.files,removeTemp:async name=>{await f.files.removeTemp(name);throw Error("lost unlink acknowledgement");}});
  await assert.rejects(interrupted.execute("delete",req),code("STORAGE_UNAVAILABLE"));
  assert.equal((await f.core.execute("get",{artifactId:f.id})).status,"deleting");
  await assert.rejects(stat(temp),code("ENOENT"));
  await assert.rejects(f.core.uploadStatus(f.token),code("CONFLICT"));
  const restarted=f.boot();
  assert.equal((await restarted.reconcile()).deleted,1);
  const receipt=await restarted.execute("delete",req);
  assert.equal(receipt.status,"deleted");
  assert.equal(validateResponse(subjects.delete,receipt),true);
  assert.equal(receipt.sizeBytes,chunk);
  assert.equal(receipt.sha256,createHash("sha256").update(Buffer.alloc(chunk,7)).digest("hex"));
  await assert.rejects(restarted.execute("delete",{...req,guard:{...req.guard,ownerId:"elsewhere"}}),code("NOT_FOUND"));
  await assert.rejects(restarted.execute("delete",{...req,requestId:"new"}),code("CONFLICT"));
});

test("racing PATCH and guarded DELETE retain the acknowledged prefix or reject the late PATCH",async t=>{
  const f=await diskFixture(t,true);
  const beforePatch=await f.selection();
  const entered=Promise.withResolvers(), proceed=Promise.withResolvers();
  const patching=f.boot({...f.files,append:async(...args)=>{entered.resolve();await proceed.promise;return f.files.append(...args);}});
  const patch=patching.uploadChunk(f.token,f.chunkInput,packet(chunk));
  await entered.promise;
  const outdated=assert.rejects(f.core.execute("delete",beforePatch),code("CONFLICT"));
  proceed.resolve();
  const checkpoint=await patch;
  await outdated;
  assert.equal(checkpoint.offset,chunk);
  const fresh=await f.selection();
  const unlinking=Promise.withResolvers(), finish=Promise.withResolvers();
  const deleting=f.boot({...f.files,removeTemp:async name=>{unlinking.resolve();await finish.promise;return f.files.removeTemp(name);}});
  const remove=deleting.execute("delete",fresh);
  await unlinking.promise;
  const late=assert.rejects(f.core.uploadChunk(f.token,{offset:chunk,totalBytes:chunk+1,chain:checkpoint.chain},packet(1)),code("CONFLICT"));
  finish.resolve();
  assert.equal((await remove).status,"deleted");
  await late;
  await assert.rejects(stat(f.publicPath),code("ENOENT"));
});

test("a guarded cancellation closes upload references only in the durable deleting checkpoint",async t=>{
  const f=await diskFixture(t,true);
  await f.core.uploadChunk(f.token,f.chunkInput,packet(chunk));
  const request=await f.selection();
  const name=f.artifacts.get(f.id).resumable.tempName;
  const temp=join(f.root,"tmp",name);
  const save=f.session.saveArtifact;
  const eligible=async()=>{const rows=[];for await(const item of f.files.staleTemps(Date.now()-f.config.staleTempAgeMs))rows.push(item.tempName);return rows;};
  f.session.saveArtifact=async r=>{if(r.artifact.status==="deleting")throw Error("checkpoint unavailable");return save(r);};
  await assert.rejects(f.core.execute("delete",request),code("STORAGE_UNAVAILABLE"));
  const active=f.artifacts.get(f.id);
  assert.equal(active.artifact.status,"pending");
  assert.equal(active.resumable.tempName,name);
  assert.deepEqual(await eligible(),[name]);
  await f.core.reconcile();
  assert.equal((await stat(temp)).size,chunk);
  assert.equal((await f.core.uploadStatus(f.token)).offset,chunk);
  f.session.saveArtifact=save;
  const interrupted=f.boot({...f.files,removeTemp:async()=>{throw Error("interrupted before unlink");}});
  await assert.rejects(interrupted.execute("delete",request),code("STORAGE_UNAVAILABLE"));
  const saved=f.artifacts.get(f.id);
  assert.equal(saved.artifact.status,"deleting");
  assert.equal(saved.artifact.sizeBytes,chunk);
  assert.equal(saved.artifact.sha256,createHash("sha256").update(Buffer.alloc(chunk,7)).digest("hex"));
  assert.equal(saved.resumable,undefined);
  assert.equal(saved.publication,undefined);
  assert.deepEqual(await eligible(),[name]);
  await f.core.reconcile();
  assert.equal((await f.core.execute("delete",request)).sizeBytes,chunk);
  await assert.rejects(stat(temp),code("ENOENT"));
});

test("recovery rechecks the pending public inode after closing upload references",async t=>{
  const f=await diskFixture(t,true);
  await f.core.uploadChunk(f.token,f.chunkInput,packet(chunk));
  const request=await f.selection(), name=f.artifacts.get(f.id).resumable.tempName;
  const interrupted=f.boot({...f.files,removeTemp:async()=>{throw Error("interrupted before unlink");}});
  await assert.rejects(interrupted.execute("delete",request),code("STORAGE_UNAVAILABLE"));
  await writeFile(f.publicPath,"unidentified");
  await assert.rejects(f.core.execute("delete",request),code("DELETE_DATA_UNVERIFIED"));
  await assert.rejects(f.core.reconcile(),code("DELETE_DATA_UNVERIFIED"));
  assert.equal(await readFile(f.publicPath,"utf8"),"unidentified");
  assert.equal((await stat(join(f.root,"tmp",name))).size,chunk);
});
