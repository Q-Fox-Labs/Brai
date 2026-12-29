// ABOUTME: Проверяет объединение профилей и восстановление живой переписки после разрыва.
// ABOUTME: Использует синтетические ответы существующего HTTP API без реальных пользователей.
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { AdminChatError, chatParticipant, adminChatKey, groupAdminMessages, latestAdminChat, loadAdminChats, mergeAdminMessages, selectedChatUnavailable, type AdminChat, type ChatMessage } from "../app/agent/admin-chat-client.ts";
const chat: AdminChat = { id: "same", title: "Чат", updatedAt: "2026-11-08T00:00:00Z", owner: { id: "u1", name: "Анна", profileId: "p1" } };
const message = (id: number): ChatMessage => ({ id: String(id), role: "user", text: "Сообщение " + id, createdAt: "2026-11-08T00:00:00Z" });

test("all owners and Telegram pages stay distinct; one failed profile keeps its previous chats", async () => {
 const saved = globalThis.fetch, requests: URL[] = [];
 try {
  globalThis.fetch = (async (input: string | URL | Request) => {
   const url = new URL(String(input), "https://fixture.test"); requests.push(url);
   const q = url.searchParams, owner = q.get("userId");
   if (q.get("operation") === "users-list") return Response.json({users:[chat.owner,{id:"u2",name:"Иван",profileId:"p2"}]});
   if (owner === "u2") return new Response("",{status:503});
   return Response.json({source:"telegram",items:[{id:q.get("cursor") ? "older" : "same",title:"Чат",updatedAt:chat.updatedAt}],nextCursor:owner === "u1" && !q.get("cursor") ? "next" : null});
  }) as typeof fetch;
  const old = {...chat,owner:{id:"u2",name:"Иван"}};
  const result = await loadAdminChats([old],new AbortController().signal);
  assert.equal(result.chats.length,3);
  assert.equal(new Set(result.chats.map(adminChatKey)).size,3);
  assert.deepEqual(result.unavailable.map(owner=>owner.id),["u2"]);
  assert.equal(selectedChatUnavailable(chat,result.unavailable),false);
  assert.equal(selectedChatUnavailable(old,result.unavailable),true);
  assert.equal(selectedChatUnavailable(null,result.unavailable),false);
  assert.ok(!result.chats.some(c=>c.owner.id==="__quarantine__"));
  assert.ok(requests.filter(q=>q.searchParams.get("operation")==="admin-chats-list").every(q=>q.searchParams.get("source")==="telegram"));
  assert.equal(requests.filter(q=>q.searchParams.get("userId")==="u1").length,2);
 } finally { globalThis.fetch=saved; }
});
test("a slow profile delays the final list but not the first available chats", async () => {
 const saved = globalThis.fetch;
 const slowOwner = {id:"slow",name:"Медленный профиль",profileId:"p2"};
 const slow = Promise.withResolvers<Response>();
 let resolved = false;
 globalThis.fetch = (async (input: string | URL | Request) => {
  const query = new URL(String(input), "https://fixture.test").searchParams;
  if (query.get("operation") === "users-list") return Response.json({users:[slowOwner,chat.owner]});
  if (query.get("userId") === slowOwner.id) return slow.promise;
  return Response.json({source:"telegram",items:[{id:chat.id,title:chat.title,updatedAt:chat.updatedAt}],nextCursor:null});
 }) as typeof fetch;
 const previews: AdminChat[][] = [];
 const pending = loadAdminChats([],new AbortController().signal,30,rows => previews.push(rows)).then(value => { resolved = true; return value; });
 try {
  await setImmediate();
  assert.equal(resolved, false);
  assert.deepEqual(previews.map(rows => rows.map(adminChatKey)), [[adminChatKey(chat)]]);
 } finally {
  slow.resolve(new Response("",{status:503}));
  await pending;
  globalThis.fetch=saved;
 }
 assert.deepEqual((await pending).unavailable,[slowOwner]);
 assert.deepEqual((await pending).chats.map(adminChatKey),[adminChatKey(chat)]);
});
test("first-page previews are distinct and ordered, refresh keeps the last snapshot", async () => {
 const saved = globalThis.fetch, previews: string[][] = [];
 const next = Promise.withResolvers<Response>();
 globalThis.fetch = async input => {
  const query = new URL(String(input), "https://fixture.test").searchParams;
  if (query.get("operation") === "users-list") return Response.json({users:[chat.owner]});
  if (query.has("cursor")) return (await next.promise).clone();
  return Response.json({source:"telegram",items:[chat],nextCursor:"next"});
 };
 const preview = (rows: AdminChat[]) => previews.push(rows.map(row => row.id));
 try {
  const pending = loadAdminChats([],new AbortController().signal,2,preview);
  await setImmediate();
  assert.deepEqual(previews,[["same"]]);
  next.resolve(Response.json({source:"telegram",items:[chat,{...chat,id:"older",updatedAt:"2026-10-01"}],nextCursor:null}));
  const list = await pending;
  assert.deepEqual(previews,[["same"],["same","older"]]);
  assert.deepEqual(list.chats.map(row=>row.id),previews[1]);
  await loadAdminChats(list.chats,new AbortController().signal,2,preview);
  assert.equal(previews.length,2);
 } finally { globalThis.fetch=saved; }
});
test("a late page cannot restore a preview after access was denied or reading stopped", async () => {
 const saved = globalThis.fetch;
 try {
  for (const status of [401,403,0]) {
   const controller = new AbortController(), late = Promise.withResolvers<Response>();
   const previews: AdminChat[][] = [];
   globalThis.fetch = async input => {
    const query = new URL(String(input), "https://fixture.test").searchParams;
    if (query.get("operation") === "users-list") return Response.json({users:[chat.owner,{id:"other",profileId:"p2"}]});
    if (query.get("userId") === "other" && status) return new Response("",{status});
    return (await late.promise).clone();
   };
   const pending = loadAdminChats([],controller.signal,30,rows => previews.push(rows));
   if (status) await assert.rejects(pending,(error:unknown)=>error instanceof AdminChatError && error.status === status);
   else { await setImmediate(); controller.abort(); }
   late.resolve(Response.json({source:"telegram",items:[chat],nextCursor:null}));
   if (!status) await pending;
   await setImmediate();
   assert.deepEqual(previews,[]);
  }
 } finally { globalThis.fetch=saved; }
});
test("the first list reads one page per profile and older chats keep the same order", async () => {
 const saved = globalThis.fetch, calls: string[] = [];
 const owners = [chat.owner, { id:"u2", name:"Борис", profileId:"p2" }];
 globalThis.fetch = async input => {
  const query = new URL(String(input), "https://fixture.test").searchParams;
  if (query.get("operation") === "users-list") return Response.json({users:owners});
  const owner = query.get("userId");
  const offset = Number(query.get("cursor") ?? 0), limit = Number(query.get("limit"));
  calls.push(owner + ":" + offset + ":" + limit);
  const items = Array.from({length: Math.min(limit, 40 - offset)}, (_, index) => {
   const i = offset + index;
   return {id:String(i).padStart(2,"0"),title:"Тема " + i,updatedAt:new Date(100000 - i * 1000).toISOString()};
  });
  return Response.json({source:"telegram",items,nextCursor:offset + limit < 40 ? String(offset + limit) : null});
 };
 try {
  const first = await loadAdminChats([], new AbortController().signal);
  assert.deepEqual(calls.sort(), ["u1:0:30", "u2:0:30"]);
  calls.length = 0;
  assert.equal(first.chats.length, 30);
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.chats.slice(0, 4).map(row => [row.owner.id,row.id]), [["u1","00"],["u2","00"],["u1","01"],["u2","01"]]);
  const more = await loadAdminChats(first.chats, new AbortController().signal, 60);
  assert.equal(more.chats.length, 60);
  assert.deepEqual(calls.sort(), ["u1:0:60", "u2:0:60"]);
  assert.deepEqual(more.chats.slice(0, 30).map(adminChatKey), first.chats.map(adminChatKey));
  assert.equal(new Set(more.chats.map(adminChatKey)).size, 60);
 } finally { globalThis.fetch = saved; }
});

test("missing archive metadata preserves the previously shown topic title", async () => {
 const saved = globalThis.fetch;
 globalThis.fetch = async input => {
  const query = new URL(String(input), "https://fixture.test").searchParams;
  return query.get("operation") === "users-list" ? Response.json({users:[chat.owner]})
    : Response.json({source:"telegram",items:[{id:chat.id,title:"",updatedAt:chat.updatedAt}],nextCursor:null,metadataUnavailable:true});
 };
 try {
  const result = await loadAdminChats([chat], new AbortController().signal);
  assert.equal(result.chats[0]?.title, chat.title);
  assert.deepEqual(result.unavailable, [chat.owner]);
 } finally { globalThis.fetch = saved; }
});

test("reconnect recovers more than fifty new messages without a gap and owner never comes from message text", async () => {
 const saved = globalThis.fetch; let calls=0;
 try {
  globalThis.fetch = (async (input: string | URL | Request) => {
   const q=new URL(String(input),"https://fixture.test").searchParams;
   assert.equal(q.get("userId"),"u1"); assert.equal(q.get("chatId"),"same"); assert.equal(q.get("order"),"desc"); calls++;
   const end=q.get("cursor") ? Number(q.get("cursor")) : 170, start=Math.max(1,end-49);
   return Response.json({source:"telegram",messages:Array.from({length:end-start+1},(_,i)=>message(start+i)),nextCursor:start>1 ? String(start-1):null});
  }) as typeof fetch;
  const result=await latestAdminChat(chat,"1",new AbortController().signal);
  const merged=mergeAdminMessages([message(1)],result.messages);
  assert.equal(calls,4); assert.deepEqual(merged.map(m=>m.id),Array.from({length:170},(_,i)=>String(i+1)));
  assert.equal(result.nextCursor,null);
  assert.equal(mergeAdminMessages(merged,[{...message(170),text:"Изменено"}]).at(-1)?.text,"Изменено");
 } finally { globalThis.fetch=saved; }
});
test("revoked access fails the whole refresh and never returns a partial user collection", async () => {
 const saved=globalThis.fetch;
 try {
  globalThis.fetch=(async(input:string|URL|Request)=>{
   const q=new URL(String(input),"https://fixture.test").searchParams;
   return q.get("operation")==="users-list" ? Response.json({users:[chat.owner]}) : new Response("",{status:403});
  }) as typeof fetch;
  await assert.rejects(loadAdminChats([chat],new AbortController().signal),(error:unknown)=>error instanceof AdminChatError&&error.status===403);
 } finally { globalThis.fetch=saved; }
});

test("empty internal pages do not hide the latest human messages",async()=>{
 const saved=globalThis.fetch;let calls=0;
 try{
  globalThis.fetch=(async(input:string|URL|Request)=>{
   calls++;const q=new URL(String(input),"https://fixture.test").searchParams;
   return Response.json(q.get("cursor")==="second"?{source:"telegram",messages:[message(2)],nextCursor:null}:{source:"telegram",messages:[],nextCursor:"second"});
  }) as typeof fetch;
  const result=await latestAdminChat(chat,"1",new AbortController().signal);
  assert.equal(calls,2);assert.deepEqual(result.messages.map(m=>m.id),["2"]);
 }finally{globalThis.fetch=saved;}
});
test("linked Telegram accounts keep their own name and username",()=>{
 assert.equal(chatParticipant({...chat,participant:{telegramId:"456",name:"Борис",username:"boris"}}),"Борис · @boris");
 assert.equal(chatParticipant({...chat,participant:{telegramId:"456",name:""}}),"456");
});
test("album grouping survives pagination, edits, tombstones and adjacent unrelated messages", () => {
  const album = [1, 3, 4].map(id => ({ ...message(id), presentation: { mediaGroupId: "same" } }));
  const recent = [album[1], album[2], message(5)];
  const archived = { ...album[0], id: "-9007199254740991" };
  const history = mergeAdminMessages(recent, [archived, album[0], message(2)]);
  const changed = mergeAdminMessages(history, [{ ...album[1], text: "Новая подпись" }, { ...album[2], deleted: true }]);
  const groups = groupAdminMessages(changed);
  assert.deepEqual(groups.map(group => group.map(item => item.id)), [[archived.id], ["1", "3"], ["2"], ["5"]]);
  assert.equal(groups[1][1].text, "Новая подпись");
  const lateHistoryPage = mergeAdminMessages([album[1], album[2]], changed);
  const afterLatePage = groupAdminMessages(lateHistoryPage);
  assert.equal(afterLatePage[1][1].text, "Новая подпись");
  assert.equal(afterLatePage[1].length, 2);
});
