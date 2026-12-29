// ABOUTME: Проверяет два процесса Welcome и настоящий Auth при полной потере NATS.
// ABOUTME: Временные базы и сеть принадлежат только стенду, Telegram и генерация ответов локальны.
import assert from 'node:assert/strict';
import {createInterface} from 'node:readline';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {readlink,writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {connect as connectTCP,createServer as listenTCP} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {connect} from 'nats';
import pg from 'pg';
import {runNats} from '../../../auth/dist/nats.js';
import {migrate} from '../../../dialogues/dist/migrate.js';
import {migrateIsolation} from '../../../dialogues/dist/isolation.js';
import {Control, handlePrivateRpc} from '../../../hermes/identity/control.mjs';
import {GREETING,QUESTIONNAIRE_VERSION} from '../../src/domain.mjs';
import {messaging} from '../../src/ports.mjs';
const base='http://127.0.0.1:15342',origin='http://127.0.0.1:15343';
const servers=['nats://127.0.0.1:14568'];
assert.match(process.env.NET_OUTER??'',/^net:\[\d+\]$/u);
assert.notEqual(await readlink('/proc/self/ns/net'),process.env.NET_OUTER);
assert.equal(process.env.PGUSER,'welcome_fixture_root');
assert.equal(process.env.PGPORT,'15324');
assert.equal(process.env.PGHOST,'/tmp/socket');
const db=(user,db)=>'postgresql://'+user+'@127.0.0.1:'+process.env.PGPORT+'/'+db;
const authDB=new pg.Pool({connectionString:db('auth_app','brai_auth_test')});
const welcomeDB=new pg.Pool({connectionString:db('welcome_app','brai_welcome_test')});
assert.equal((await authDB.query('SELECT 1 FROM brai_identity')).rowCount,0);
assert.equal((await welcomeDB.query('SELECT 1 FROM welcome.visitors')).rowCount,0);
const owner='welcome_dialogues_owner';
const dlg=db(owner,'welcome_dialogues_fixture');
const dg=new pg.Pool({connectionString:dlg});
await migrate(dg,owner,'welcome_dialogues_a');
await migrateIsolation(dg,owner);
await dg.end();
const id=randomUUID(),profileId=randomUUID(),bearer=randomUUID(),grant=randomUUID();
await authDB.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,false,now(),now())',[id,'Управляющий','operator@example.invalid']);
await authDB.query("INSERT INTO brai_identity(user_id,role,status,telegram_id,profile_id) VALUES($1,'creator','active','100',$2)",[id,profileId]);
await writeFile('/tmp/secret',randomUUID());
await writeFile('/tmp/grant',grant);
await writeFile('/tmp/ingress',bearer);
await writeFile('/tmp/dialogues.json',JSON.stringify({ownerDatabaseURL:dlg,administratorDatabaseURL:db('welcome_fixture_root','postgres'),ownerRole:owner,runtimeDatabaseURL:dlg,secretFile:'/tmp/secret',grantFile:'/tmp/grant',natsServers:servers,natsUser:'welcome_dialogues',natsPassword:'fixture-dialogues',natsInbox:'_INBOX.welcome_dialogues',host:'127.0.0.1',port:15343,origin}));
await writeFile('/tmp/welcome.json',JSON.stringify({databaseURL:db('welcome_app','brai_welcome_test'),ingressSecret:'/tmp/ingress',dialoguesGrant:'/tmp/grant',dialoguesOrigin:origin,botName:'fixture_welcome_bot',nats:{servers,user:'welcome_dev',password:'fixture-welcome',inbox:'_INBOX.welcome_dev'},codex:{mode:'socket',socketPath:'/tmp/model.sock'},telegramAccess:true,media:{},host:'127.0.0.1',port:15342}));
const model=createServer(async(req,res)=>{
 let text='';
 for await(const part of req)text+=part;
 if(req.url!=='/turn')return res.writeHead(404).end();
 const event=JSON.parse(text);
 const action=event.text==='Хочу гостевой доступ'?'apply':event.text==='Только текст'?'voice-off':event.question?'question':'answer';
 res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({action,text:action==='answer'?'Добрый вечер!':'' ,valid:action==='question'}));
});
model.listen('/tmp/model.sock');await once(model,'listening');
const children=[];
const launch=(file,params,env={})=>{
 const proc=spawn(file,params,{env:{...process.env,...env},stdio:['ignore','ignore','inherit']});
 children.push(proc);return proc;
};
async function stop(proc){
 if(proc.exitCode!==null||proc.signalCode!==null)return;
 const closed=once(proc,'exit');proc.kill('SIGTERM');await closed;
}
async function until(fn){
 for(;;){
  try{if(await fn())return;}catch(e){if(!e.cause?.code?.startsWith('ECONN'))throw e;}
  await delay(60);
 }
}
async function startBroker(){
 const proc=launch(process.env.NATS_EXE,['-l','/tmp/isolated-nats.log','-a','127.0.0.1','-p','14568','-m','18222','-c','services/welcome/tests/integration/access.conf']);
 await until(async()=>{assert.equal(proc.exitCode,null);return (await fetch('http://127.0.0.1:18222/varz')).ok;});
 return proc;
}
const query=async(path,params)=>fetch(base+path,{...params,headers:{Authorization:'Bearer '+bearer}});
// Прерываем реальное соединение в момент отписки, пока клиент ещё считает брокер доступным.
async function disconnectOnDrain(){
 let armed=false,interrupted=false;
 const proxy=listenTCP(peer=>{
  const upstream=connectTCP(14568,'127.0.0.1');
  const drop=()=>{peer.destroy();upstream.destroy();};
  peer.on('error',drop).on('close',drop);
  upstream.on('error',drop).on('close',drop).pipe(peer);
  peer.on('data',chunk=>{
   if(armed){armed=false;interrupted=true;drop();}
   else upstream.write(chunk);
  });
 });
 proxy.listen(0,'127.0.0.1');
 await once(proxy,'listening');
 try{
  const bus=await messaging({servers:['nats://127.0.0.1:'+proxy.address().port],
   user:'welcome_dev',password:'fixture-welcome',inbox:'_INBOX.welcome_dev'});
  bus.serveAccess(()=>assert.fail('Во время остановки не ожидался запрос'));
  await bus.ready();
  armed=true;
  await bus.close();
  assert.ok(interrupted);
  await bus.closed();
 }finally{proxy.close();}
}
const access=async()=>query('/telegram-access?telegramId=100');
let sequence=0;
async function send(telegramId,body){
 const event={kind:'text',botId:'4123',updateId:String(++sequence),telegramId,name:'Посетитель '+telegramId,username:'Visitor'+telegramId,...body};
 const r=await query('/telegram',{method:'POST',body:JSON.stringify(event)});
 const val=await r.json();
 assert.equal(r.status,200,JSON.stringify(val));
 return val;
}
async function submission(telegramId,oldButton){
 assert.equal((await send(telegramId,{text:'/start'})).text,GREETING);
 await send(telegramId,{text:'Только текст'});
 assert.match((await send(telegramId,{text:'Хочу гостевой доступ'})).text,/Чем вы занимаетесь/);
 assert.match((await send(telegramId,{text:'Я ничем не занимаюсь, сплю'})).text,/Что именно делаете/);
 assert.match((await send(telegramId,{text:'Преподаю историю'})).text,/Для чего/);
 const approval=await send(telegramId,{text:'Подготовка учебных материалов'});
 assert.equal(approval.button,'submit');
 const submit={kind:'callback',action:'submit',formToken:approval.formToken};
 if(oldButton){
  const stale=await send(telegramId,{...submit,formToken:oldButton});
  assert.match(stale.text,/Кнопка устарела/);
  assert.notEqual(approval.formToken,oldButton);
  assert.equal((await welcomeDB.query('SELECT id FROM welcome.applications')).rowCount,0);
  const again=await send(telegramId,{text:'Хочу гостевой доступ'});
  assert.equal(again.formToken,approval.formToken);
 }
 assert.match((await send(telegramId,submit)).text,/Заявка отправлена/);
 assert.match((await send(telegramId,submit)).text,/Заявка отправлена/);
}
let nc,ctrl,cold;
const pending=[];
try {
 // Срываем первое соединение обоих процессов до запуска настоящего брокера.
 cold=listenTCP(socket=>{
  pending.push(socket);
  if(pending.length===2){
   cold.close();
   for(const s of pending)s.destroy();
  }
 });
 cold.listen(14568,'127.0.0.1');
 await once(cold,'listening');
 const attempts=once(cold,'close');
 const da=launch(process.execPath,['services/dialogues/dist/welcome-entry.js'],{DIALOGUES_WELCOME_CONFIG:'/tmp/dialogues.json'});
 const we=launch(process.execPath,['services/welcome/src/main.mjs'],{WELCOME_CONFIG:'/tmp/welcome.json'});
 const alive=()=>{for(const p of [da,we]){assert.equal(p.exitCode,null);assert.equal(p.signalCode,null);}};
 await Promise.race([attempts,...[da,we].map(p=>once(p,'exit').then(()=>alive()))]);
 const broker=await startBroker();
 const cfg={identityMode:'telegram',origin:'https://fixture.example',secret:'synthetic-internal-fixture-auth-secret',trustedOrigins:['https://fixture.example']};
 nc=await connect({servers,user:'auth',pass:'fixture-auth',inboxPrefix:'_INBOX.brai_auth',maxReconnectAttempts:-1});
 await runNats(nc,cfg,()=>{throw Error('no web session');},authDB);
 ctrl=await connect({servers,user:'identity_control',pass:'fixture-control',inboxPrefix:'_INBOX.brai_hermes_identity',maxReconnectAttempts:-1});
 const registry=()=>({version:1,profiles:{'1001':{userId:id,profileId,status:'active',telegramId:'100',role:'creator',generation:0,
       home:'/tmp/profile',homeScope:'fixture',memoryEpoch:'fixture',authorId:id,cubes:['fixture']}}});
 const rpc=async(subject,input,options={})=>JSON.parse((await ctrl.request(subject,JSON.stringify(input),options)).string());
 const authCall=(method,value)=>rpc('brai.auth.v2.'+method,value);
 const control=new Control({origin:cfg.origin,cursorKey:'x'.repeat(32),registry,authCall,telegramInfo:async()=>null});
 control.accessCall=value=>rpc('brai.welcome.v1.telegram-access',value,{noMux:true,reply:'_INBOX.brai_hermes_identity.access.'+randomUUID()});
 const runtime={control,authCall,registry};
 async function list(){
  // В стенде нет системного сокета root. Проверки хода и роли выполняет сам Broker.
  const reader=spawn('python3',['-B','-m','services.welcome.tests.integration.private_access'],{stdio:['pipe','pipe','inherit']});
  children.push(reader);
  const done=once(reader,'exit');
  const send=value=>reader.stdin.write(JSON.stringify(value)+'\n');
  send(registry());
  let answer;
  for await(const line of createInterface({input:reader.stdout})){
   const frame=JSON.parse(line);
   if(frame.answer){answer=frame.answer;break;}
   assert.ok(['identity.resolve','authorize','telegram.access'].includes(frame.method));
   send(await handlePrivateRpc(runtime,frame));
  }
  reader.stdin.end();
  assert.equal((await done)[0],0);
  const {applications,nextCursor}=answer.structuredContent;
  assert.equal(nextCursor,null);
  const text=answer.content[0].text;
  if(!applications.length)assert.equal(text,'Открытых заявок нет.');
  for(const row of applications){
   assert.ok(text.includes('@'+row.username));
   assert.ok(text.includes('Занятие — '+row.occupation));
   assert.ok(text.includes('Цель — '+row.purpose));
  }
  return applications;
 }
 await until(async()=>{alive();return (await fetch(origin+'/health')).status===401&&(await query('/health')).ok;});
 assert.deepEqual(await (await access()).json(),{state:'known'});
 assert.deepEqual(await list(),[]);
 // PostgreSQL проверяет запрет самоприглашения ещё до обработки ON CONFLICT.
 const visitor=async id=>(await welcomeDB.query(
  'SELECT user_id,referral_code,inviter_id FROM welcome.visitors WHERE telegram_id=$1',[id])).rows[0];
 const visit=async(id,via)=>assert.equal((await send(id,{text:'/start ref_'+via.referral_code})).text,GREETING);
 assert.equal((await send('500',{text:'/start'})).text,GREETING);
 const host=await visitor('500');
 assert.equal(host.inviter_id,null);
 await visit('501',host);
 const invited=await visitor('501');
 assert.equal(invited.inviter_id,host.user_id);
 await visit('500',host);
 await visit('501',invited);
 await visit('500',invited);
 assert.deepEqual(await visitor('500'),host);
 assert.deepEqual(await visitor('501'),invited);
 // Готовый черновик от прежней версии мог содержать общий ответ, который теперь требует уточнения.
 const oldButton=randomUUID();
 await welcomeDB.query('UPDATE welcome.visitors SET questionnaire=$1 WHERE user_id=$2',
  [{version:QUESTIONNAIRE_VERSION,occupation:'Я ничем не занимаюсь, сплю',purpose:'Составлять планы занятий',token:oldButton},host.user_id]);
 await submission('500',oldButton);
 const before=await list();
 assert.equal(before.length,1);
 assert.equal(before[0].occupation,'Преподаю историю');
 assert.equal((await fetch(base+'/telegram-access?telegramId=100')).status,401);
 const monitor=async()=> (await (await fetch('http://127.0.0.1:18222/connz?auth=1&subs=1')).json()).connections;
 const original=await monitor();
 const subCount=a=>a.filter(c=>c.subscriptions_list?.includes('brai.welcome.v1.telegram-access')).length;
 assert.equal(subCount(original),1);
 const witness=await connect({servers,user:'auth',pass:'fixture-auth',inboxPrefix:'_INBOX.brai_auth'});
 const failure=witness.closed();
 const disconnected=(async()=>{for await(const status of nc.status())if(status.type==='disconnect')return;})();
 await stop(broker);
 await disconnected;
 const down=await query('/health');
 assert.equal(down.status,503);
 assert.equal((await access()).status,503);
 assert.equal((await fetch(origin+'/health',{headers:{authorization:'Bearer '+grant}})).status,503);
 const ended=await failure;
 assert.ok(ended instanceof Error);
 // Дождались окончательного закрытия обычного клиента. Оба процесса должны остаться прежними.
 alive();
 await startBroker();
 await until(async()=>{
  alive();
  const clients=await monitor();
  return ['auth','identity_control','welcome_dev','welcome_dialogues'].every(name=>clients.some(c=>c.authorized_user===name));
 });
 await until(async()=>{alive();return (await query('/health')).ok;});
 assert.equal(subCount(await monitor()),1);
 assert.deepEqual(await (await access()).json(),{state:'known'});
 assert.deepEqual(await list(),before);
 await submission('501');
 const after=await list();
 assert.equal(after.length,2);
 assert.deepEqual(after.map(row=>row.username).sort(),['Visitor500','Visitor501']);
 assert.ok(after.every(row=>row.purpose==='Подготовка учебных материалов'));
 const rows=(await welcomeDB.query('SELECT status FROM welcome.applications')).rows;
 assert.equal(rows.length,2);
 assert.ok(rows.every(row=>row.status==='pending'));
 await stop(da);
 assert.equal((await query('/health')).status,503);
 await stop(we);
 assert.equal(we.exitCode,0);assert.equal(da.exitCode,0);
 await disconnectOnDrain();
 console.log('Обе анкеты доступны, повторов нет, связь восстановлена прежними процессами.');
}finally{
 cold?.close();
 for(const s of pending)s.destroy();
 await Promise.all([ctrl?.close(),nc?.close()]);
 await Promise.all(children.reverse().map(stop));
 await Promise.all([authDB.end(),welcomeDB.end()]);
 model.close();
}
