// ABOUTME: Проверяет закрытый запрос клиента и безопасную обработку сбоев.
// ABOUTME: Не направляет трафик в рабочий Bug Hunt или Auth.
import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {transport} from "../dist/transport.js";
const cfg={central:{url:"https://example.invalid/bug-hunt",installationId:randomUUID(),token:randomUUID()},artifactsEnabled:true};
const p={ownerId:"owner",source:"web",actorId:"web:owner",reviewer:false};
const input={request_id:"fixture-123",observation:{title:"Test",operation:"read",expected:"ok",observed:"fail",evidence_artifact_ids:[randomUUID()]}};
const ctx={signal:new AbortController().signal};
test("передаёт только локальный principal, отклоняет чужое вложение до записи",async t=>{
 const send=t.mock.method(globalThis,"fetch",async(url,options)=>{
  assert.equal(options.redirect,"error");
  assert.equal(options.headers.authorization,"Bearer "+cfg.central.token);
  assert.deepEqual(JSON.parse(options.body),{installationId:cfg.central.installationId,op:"report",channel:"v1",principal:p,input});
  return Response.json({checkEvidence:true});
 });
 const call=transport(cfg,async(_,v)=>({...v,status:"ready",ownerId:"other"}));
 await assert.rejects(call("v1","report",p,input,ctx),{code:"NOT_FOUND"});
 assert.equal(send.mock.callCount(),1);
});
test("не повторяет запись и не раскрывает тело ошибки прокси",async t=>{
 const send=t.mock.method(globalThis,"fetch",async()=>new Response("private",{status:502}));
 const call=transport(cfg,async()=>assert.fail());
 await assert.rejects(call("v1","report",p,input,ctx),{message:"DEPENDENCY_UNAVAILABLE",outcome:"unknown"});
 assert.equal(send.mock.callCount(),1);
 await assert.rejects(call("v1","list",p,{},ctx),{code:"DEPENDENCY_UNAVAILABLE",outcome:"not_accepted"});
});
