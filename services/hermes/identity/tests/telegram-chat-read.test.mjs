// ABOUTME: Проверяет фактический Telegram источник, вложения и правки через защищённые снимки.
// ABOUTME: Использует временные профили; native заглушки не принимаются за сообщения Telegram.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createChatRead, Control } from '../control.mjs';
import { createTelegramChatRead } from '../telegram-chat-read.mjs';

test('chat pages rank journal and archived topics by activity and preserve names across tied timestamps', async () => {
 const journal = new DatabaseSync(':memory:');
 const native = new DatabaseSync(':memory:');
 try {
  journal.exec(`CREATE TABLE messages(id INTEGER PRIMARY KEY,chat TEXT,thread TEXT,direction TEXT,name TEXT,username TEXT,at TEXT);
   CREATE TABLE chat_topics(chat TEXT,thread TEXT,title TEXT);
   INSERT INTO messages VALUES (3,'123','10','in','Имя','account','2026-01-01T00:00:00+00:00'),
      (2,'123','20','out','Brai','','2026-02-01T00:00:00Z'),
      (1,'123','30','out','Brai','','2026-02-01T00:00:00Z');
   INSERT INTO chat_topics VALUES ('123','20','💛 Брай');`);
  native.exec(`CREATE TABLE sessions(id TEXT,source TEXT,chat_id TEXT,thread_id TEXT,title TEXT,last_activity_at INTEGER);
   INSERT INTO sessions VALUES ('1','telegram','123','10','Старая тема',1),
      ('2','telegram','123','40','Архив',unixepoch('2026-03-01'));`);
  let failMetadata = false;
  const read = createTelegramChatRead({root:'/fixture',uid:42,
   snapshot:(_profile, use, opts) => {
    if (opts?.databaseName === 'telegram.sqlite3') return use(journal);
    if (failMetadata) throw new Error('SOURCE_UNAVAILABLE');
    return use(native);
   }});
  const request = {operation:'admin-chats-list',profile:{profileId:'11111111-1111-4111-8111-111111111111'},limit:2};
  const first = await read(request);
  journal.exec("INSERT INTO messages VALUES(4,'123','10','out','Brai','','2026-04-01T00:00:00Z')");
  const rest = await read({...request,cursor:first.nextCursor});
  assert.deepEqual(first.items.map(row => row.title), ['Архив','💛 Брай']);
  assert.deepEqual(rest.items.map(row => row.title), ['', 'Старая тема']);
  assert.equal(first.items[1].participant.name, 'Имя');
  assert.equal(rest.nextCursor, null);
  failMetadata = true;
  const partial = await read(request);
  assert.equal(partial.metadataUnavailable, true);
  assert.deepEqual(partial.items.map(row => JSON.parse(row.id)[1]), ['10','20']);
 } finally { journal.close(); native.close(); }
});

test('history page completes the album at its boundary and preserves the next cursor', async () => {
 const db = new DatabaseSync(':memory:');
 try {
  db.exec(`CREATE TABLE messages(id INTEGER PRIMARY KEY,chat TEXT,thread TEXT,telegram_id TEXT,direction TEXT,name TEXT,username TEXT,text TEXT,at TEXT,edited TEXT,kind TEXT,attachments TEXT,deleted INTEGER,presentation TEXT);
  CREATE TABLE changes(seq INTEGER PRIMARY KEY,message INTEGER);`);
  const add = db.prepare("INSERT INTO messages VALUES (?,'123','',?,'out','Brai','',?,NULL,NULL,?,'[]',?,?)");
  const photo = JSON.stringify({ mediaGroupId: 'album' });
  add.run(1, '1', 'Раннее сообщение', 'text', 0, '{}');
  add.run(2, '2', 'Подпись альбома', 'photo', 0, photo);
  add.run(3, '3', '', 'photo', 1, '{}');
  add.run(4, '4', '', 'photo', 0, photo);
  for (let id = 5; id <= 53; id++) add.run(id, String(id), 'Новое сообщение', 'text', 0, '{}');
  const read = createTelegramChatRead({ root: process.cwd(), uid: process.getuid(), snapshot: (_profile, operation) => operation(db) });
  const request = { operation: 'admin-chats-get', profile: { profileId: '11111111-1111-4111-8111-111111111111' }, id: '["123",""]', limit: 50 };
  const recent = await read(request);
  assert.equal(recent.messages.length, 51);
  assert.deepEqual(recent.messages.slice(0, 2).map(message => [message.id, message.text]), [['2', 'Подпись альбома'], ['4', '']]);
  assert.equal(recent.nextCursor, 'before:2');
  assert.deepEqual((await read({ ...request, cursor: recent.nextCursor })).messages.map(message => message.id), ['1']);
 } finally { db.close(); }
});

test('retired and current bot messages with the same ID read only their own files', async () => {
 const journal = new DatabaseSync(':memory:');
 const files = new DatabaseSync(':memory:');
 const pid = '11111111-1111-4111-8111-111111111111';
 try {
  journal.exec(`CREATE TABLE messages(id INTEGER PRIMARY KEY,chat TEXT,thread TEXT,telegram_id TEXT,direction TEXT,name TEXT,username TEXT,text TEXT,at TEXT,edited TEXT,kind TEXT,attachments TEXT,deleted INTEGER);
  CREATE TABLE changes(seq INTEGER PRIMARY KEY,message INTEGER);
  CREATE TABLE retired_telegram_bot(id INTEGER PRIMARY KEY,bot_id TEXT NOT NULL);
  INSERT INTO retired_telegram_bot VALUES(1,'229901');
  INSERT INTO messages VALUES(1,'123','','-9007199254740985','in','Tester','','Previous bot',NULL,NULL,'photo','[]',0);
  INSERT INTO messages VALUES(2,'123','','7','in','Tester','','Current bot',NULL,NULL,'photo','[]',0);
  INSERT INTO changes VALUES(1,1),(2,2);`);
  files.exec('CREATE TABLE items(artifact TEXT,ref TEXT,source TEXT,position INT)');
  for (const [index,account] of [pid + ':', 'release:' + pid + ':'].entries()) {
   const artifactId = `22222222-2222-4222-8222-22222222222${index}`;
   files.prepare('INSERT INTO items VALUES(?,?,?,?)').run(artifactId,
    JSON.stringify({artifactId,filename:'photo.jpg',mimeType:'image/jpeg'}),
    JSON.stringify({platform:'telegram',account,chat:'123',thread:'',itemId:'7:0'}),0);
  }
  const read = createTelegramChatRead({root:'/journals',uid:1033,
   snapshot: (profile, fn, options) => {
    if (options.databaseName !== 'files.sqlite') return fn(journal);
    assert.equal(profile.home, '/profile/workspace/files');
    return fn(files);
   }});
  const request = {operation:'admin-chats-get',profile:{profileId:pid,home:'/profile'},id:'["123",""]',limit:1};
  const active = await read(request);
  const older = await read({...request,cursor:active.nextCursor});
  assert.deepEqual([active.messages[0].text, older.messages[0].text], ['Current bot','Previous bot']);
  assert.deepEqual([active.messages[0].telegramId, older.messages[0].telegramId], ['7','7']);
  assert.notEqual(active.messages[0].id, older.messages[0].id);
  assert.deepEqual(active.messages[0].attachments.map(file => file.artifactId), ['22222222-2222-4222-8222-222222222221']);
  assert.deepEqual(older.messages[0].attachments.map(file => file.artifactId), ['22222222-2222-4222-8222-222222222220']);
  const latest = await read({...request,cursor:'changes:1'});
  assert.deepEqual(latest.messages.map(message => message.text), ['Current bot']);
 } finally {
  files.close(); journal.close();
 }
});

test('Telegram source preserves exact text and media; changes update old messages without a model fallback', async () => {
 mkdirSync(join(process.cwd(),'tmp'),{recursive:true});
 const root=mkdtempSync(join(process.cwd(),'tmp/exact-telegram-')), pid='11111111-1111-4111-8111-111111111111';
 const home=join(root,'worker'), journal=join(root,'journals'), directory=join(journal,pid);
 mkdirSync(home);mkdirSync(directory,{recursive:true});
 const path=join(directory,'telegram.sqlite3'), db=new DatabaseSync(path);
 db.exec(`CREATE TABLE messages(id INTEGER PRIMARY KEY,chat TEXT,thread TEXT,telegram_id TEXT,direction TEXT,name TEXT,username TEXT,text TEXT,at TEXT,edited TEXT,kind TEXT,attachments TEXT,deleted INTEGER);
 CREATE TABLE changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,message INTEGER);`);
 const insert=db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
 const exact=['❌ HTTP 403: Error code: 403','🔑 Подключение отклонено\n\n  👩‍💻  '];
 const ref={artifactId:'22222222-2222-4222-8222-222222222222',filename:'voice.bin',mimeType:'audio/ogg'};
 for(let i=1;i<=60;i++){
  insert.run(i,'123','topic',''+i,i<3?'out':'in','Имя 👩‍💻','actual_user',exact[i-1]??'  **буквальный текст**  ','2026-01-01T00:00:00Z',null,i===60?'voice':'text',JSON.stringify(i===60?[ref]:[]),0);
  db.prepare('INSERT INTO changes(message) VALUES(?)').run(i);
 }
 const filesRoot=join(home,'brai-files');mkdirSync(filesRoot);
 const filesDb=new DatabaseSync(join(filesRoot,'files.sqlite'));
 filesDb.exec('CREATE TABLE items(artifact TEXT,ref TEXT,source TEXT,position INTEGER)');
 const input={artifactId:'33333333-3333-4333-8333-333333333333',filename:'photo.bin',mimeType:'image/png',localPath:'/private/not-public'};
 filesDb.prepare('INSERT INTO items VALUES(?,?,?,?)').run(input.artifactId,JSON.stringify(input),JSON.stringify({platform:'telegram',chat:'123',thread:'topic',messageId:'59'}),0);
 filesDb.prepare('INSERT INTO items VALUES(?,?,?,?)').run(ref.artifactId,JSON.stringify(ref),JSON.stringify({platform:'telegram',chat:'456',thread:'topic',messageId:'59'}),0);
 const addFile=(source,id)=>filesDb.prepare('INSERT INTO items VALUES(?,?,?,?)').run(id,JSON.stringify({artifactId:id,filename:'voice.ogg',mimeType:'audio/ogg'}),JSON.stringify(source),1);
 // Настоящий личный FileStore сохраняет только itemId, без messageId.
 const personal={platform:'telegram',chat:'123',thread:'topic',itemId:'58:0'};
 addFile(personal,'44444444-4444-4444-8444-444444444444');
 for(const [index,source] of [
   {...personal,chat:'456'}, {...personal,thread:'other'}, {...personal,platform:'discord'},
   {...personal,itemId:'580:0'}, {...personal,itemId:'58:0wrong'}, {...personal,itemId:'58:'},
   {...personal,messageId:'57'}, {...personal,itemId:'58:-1'}
 ].entries())addFile(source,`55555555-5555-4555-8555-${String(index).padStart(12,'0')}`);
 filesDb.close();
 const native=new DatabaseSync(join(home,'state.db'));
 native.exec("CREATE TABLE sessions(id TEXT,source TEXT,chat_id TEXT,thread_id TEXT,title TEXT,display_name TEXT,last_activity_at INTEGER);CREATE TABLE messages(id INTEGER,session_id TEXT,role TEXT,content TEXT,timestamp INTEGER);INSERT INTO sessions VALUES('native','telegram','123','older','Историческая тема','Имя из Telegram',1);INSERT INTO messages VALUES(1,'native','assistant','Your request was not processed.',1)");
 native.close();
 const profile={userId:'owner',profileId:pid,home,workerUid:process.getuid()};
 const reader=createChatRead({telegramJournalRoot:journal,telegramJournalUid:process.getuid()});
 const request={source:'telegram',operation:'admin-chats-get',profile,id:JSON.stringify(['123','topic']),order:'desc',limit:100};
 try{
  const list=await reader({...request,operation:'admin-chats-list',limit:1});
  assert.equal(list.source,'telegram');assert.equal(list.items[0].participant.name,'Имя 👩‍💻');
  const metadata=await reader({...request,operation:'admin-chats-list',limit:1,cursor:list.nextCursor});
  assert.equal(metadata.items[0].title,'Историческая тема');
  assert.equal(metadata.items[0].participant.name,'Имя из Telegram');
  assert.deepEqual((await reader({...request,id:metadata.items[0].id})).messages,[]);
  const all=await reader(request);
  assert.deepEqual(all.messages.slice(0,2).map(m=>m.text),exact);
  assert.deepEqual(all.messages.at(-1).attachments,[ref]);
  assert.equal(all.messages.at(-2).attachments[0].artifactId,input.artifactId);
  assert.equal(all.messages.at(-2).attachments.length,1);
  assert.equal(all.messages.find(m=>m.id==='58').attachmentState,'ready');
  assert.deepEqual(all.messages.find(m=>m.id==='58').attachments.map(file=>file.artifactId),['44444444-4444-4444-8444-444444444444']);
  assert.deepEqual(all.messages.find(m=>m.id==='57').attachments.map(file=>file.artifactId),['55555555-5555-4555-8555-000000000006']);
  assert.ok(!JSON.stringify(all).includes('/private/'));
  assert.ok(!JSON.stringify(all).includes('Your request'));
 assert.equal(all.messages[0].presentation, undefined);
 db.exec("ALTER TABLE messages ADD COLUMN presentation TEXT NOT NULL DEFAULT '{}'");
 const format = {mediaGroupId:'telegram-group',entities:[{type:'italic',offset:2,length:10}]};
 db.prepare('UPDATE messages SET presentation=? WHERE id IN (1,2)').run(JSON.stringify(format));
  db.prepare("UPDATE messages SET text='  исправлено  ',edited='2026-01-02' WHERE id=1").run();
  db.prepare('INSERT INTO changes(message) VALUES(1)').run();
  db.prepare("UPDATE messages SET deleted=1,text='',attachments='[]' WHERE id=2").run();
  db.prepare('INSERT INTO changes(message) VALUES(2)').run();
  const update=await reader({...request,cursor:all.updatesCursor,limit:1});
  assert.equal(update.messages[0].text,'  исправлено  ');assert.ok(update.nextCursor);
 assert.deepEqual(update.messages[0].presentation, format);
  const deleted=await reader({...request,cursor:update.nextCursor,limit:1});
  assert.equal(deleted.messages[0].deleted,true);
  assert.equal(deleted.messages[0].presentation, undefined);
  const headers={cookie:'session',origin:'https://test.invalid'};
  const control=new Control({origin:headers.origin,cursorKey:'k'.repeat(32),registry:async()=>({version:1,profiles:{[process.getuid()]:{...profile,status:'active'}}}),
   authCall:async name=>name==='session'?{status:200,body:{session:{},user:{role:'admin',status:'active'}}}:{status:200},chatRead:reader});
  const page=await control.invoke('admin-chats-get',{headers,userId:'owner',source:'telegram',chatId:request.id,order:'desc',limit:1});
  assert.equal(page.status,200);assert.ok(page.body.updatesCursor.includes('.'));
  const changed=await control.invoke('admin-chats-get',{headers,userId:'owner',source:'native',chatId:request.id,order:'desc',limit:1,cursor:page.body.updatesCursor});
  assert.equal(changed.status,400);
  const foreign=await control.invoke('admin-chats-get',{headers,userId:'foreign',source:'telegram',chatId:request.id});
  assert.equal(foreign.status,404);
  const beforeLarge=(await reader(request)).updatesCursor;
  db.exec("ALTER TABLE messages ADD COLUMN rich TEXT");
  const rich=JSON.stringify({blocks:[{type:'paragraph',text:'я'.repeat(24000)}]});
  db.prepare("UPDATE messages SET text='',rich=?,kind='rich' WHERE id>=3").run(rich);
  for(let id=3;id<=60;id++)db.prepare('INSERT INTO changes(message) VALUES(?)').run(id);
  let cursor, ids=[];
  do{const chunk=await reader({...request,cursor});assert.ok(Buffer.byteLength(JSON.stringify(chunk))<=900000);ids.push(...chunk.messages.map(m=>m.id));cursor=chunk.nextCursor;}while(cursor);
  assert.equal(new Set(ids).size,59);
  assert.ok(!ids.includes('2'));
  cursor=beforeLarge;ids=[];
  do{const chunk=await reader({...request,cursor});assert.ok(Buffer.byteLength(JSON.stringify(chunk))<=900000);ids.push(...chunk.messages.map(m=>m.id));cursor=chunk.nextCursor;}while(cursor);
  assert.equal(new Set(ids).size,58);
 }finally{db.close();rmSync(root,{recursive:true,force:true});}
});
