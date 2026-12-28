// ABOUTME: Проверяет запись Welcome и переход к гостю через настоящий Auth и персональный MCP.
// ABOUTME: Использует только явно заданный изолированный PostgreSQL и локальный NATS.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {request as requestHttp} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {connect} from 'nats';
import {Pool} from 'pg';
import {createAuthAccess} from '../dist/auth-access.js';
import {bindOwner, migrateIsolation, verifyOwnerConnection} from '../dist/isolation.js';
import {migrate} from '../dist/migrate.js';
import {startMcp} from '../dist/mcp.js';
import {createStore} from '../dist/store.js';
import {welcomeOwner} from '../dist/welcome-owner.js';
import {createWelcome,dialogueId} from '../../welcome/src/service.mjs';
import {authPort,dialoguesPort} from '../../welcome/src/ports.mjs';
import {welcomeAdmin} from '../../welcome/src/admin.mjs';
import {connectMcpEndpoint} from '../../hermes/runtime.mjs';

const pg = process.env.WELCOME_FIXTURE_PG;
const nats = process.env.WELCOME_FIXTURE_NATS;
const natsAuth = process.env.WELCOME_FIXTURE_NATS_AUTH;
const authBaseline = process.env.WELCOME_FIXTURE_AUTH_BASELINE;
const secret = 'welcome-synthetic-fixture-only-1234';
const connectFixture = address => connect({
 servers: `nats://${address.hostname}:${address.port}`,
 user: decodeURIComponent(address.username) || undefined,
 pass: decodeURIComponent(address.password) || undefined,
 maxReconnectAttempts: 0
});

async function unusedPort(){
 const probe=createServer();
 await new Promise((done,reject)=>probe.once('error',reject).listen(0,'127.0.0.1',done));
 const port=probe.address().port;
 await new Promise(done=>probe.close(done));
 return port;
}

test('Welcome: два личных MCP, тот же владелец и история после активации гостя', {skip: !pg || !nats}, async t => {
 const base = new URL(pg), broker = new URL(nats);
 assert.equal(base.hostname, '127.0.0.1');
 assert.equal(base.pathname, '/postgres');
 assert.equal(base.username, 'welcome_fixture_root');
 assert.ok(base.port);
 assert.equal(broker.protocol, 'nats:');
 assert.equal(broker.hostname, '127.0.0.1');
 assert.ok(broker.port);
 const {createAuth} = await import('../../auth/dist/auth.js');
 const {runNats} = await import('../../auth/dist/nats.js');
 const folder = await mkdtemp(join(tmpdir(), 'brai-welcome-proof-'));
 const pools = [], listeners = [], clients = [], runtimes = [];
 const sql = (connectionString) => {
  const pool = new Pool({connectionString});
  pools.push(pool);
  return pool;
 };
 const url = (db, login) => {
  const value = new URL(base);
  value.pathname = '/' + db;
  value.username = login;
  if(base.password&&login!==base.username)value.password='fixture-'+login;
  return value.href;
 };
 let nc, authNc;
 t.after(async () => {
  await Promise.allSettled(clients.map(client => client.close()));
  await Promise.allSettled(listeners.map(listener => listener.close()));
  await Promise.allSettled(runtimes.map(runtime => runtime.stop()));
  await Promise.allSettled([...new Set([nc, authNc])].filter(Boolean).map(connection=>connection.close()));
  await Promise.allSettled(pools.map(pool => pool.end()));
  await rm(folder, {recursive: true, force: true});
 });
 nc = await connectFixture(broker);
 if(natsAuth){
  const authAddress=new URL(natsAuth);
  assert.equal(authAddress.hostname,broker.hostname);
  assert.equal(authAddress.port,broker.port);
  assert.equal(authAddress.protocol,broker.protocol);
  authNc=await connectFixture(authAddress);
 }else authNc=nc;
 const root = sql(pg);
 for (const role of ['welcome_auth_owner', 'welcome_auth_app', 'welcome_dialogues_owner', 'welcome_dialogues_a', 'welcome_dialogues_b']) {
  const password=base.password ? " PASSWORD 'fixture-"+role+"'" : '';
  await root.query('CREATE ROLE ' + role + ' LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT'+password);
 }
 await root.query('CREATE DATABASE welcome_auth_fixture OWNER welcome_auth_owner');
 await root.query('CREATE DATABASE welcome_dialogues_fixture OWNER welcome_dialogues_owner');
 const authOwnerUrl = url('welcome_auth_fixture', 'welcome_auth_owner');
 const migrateAuth = executable => promisify(execFile)(process.execPath, [executable], {
  env: {AUTH_DATABASE_URL: authOwnerUrl, AUTH_OWNER_ROLE: 'welcome_auth_owner', AUTH_APP_ROLE: 'welcome_auth_app',
   AUTH_IDENTITY_MODE: 'telegram', AUTH_ORIGIN: 'https://fixture.invalid', AUTH_SECRET: secret}
 });
 const candidateMigration = new URL('../../auth/dist/migrate.js', import.meta.url).pathname;
 const legacyMigration = authBaseline && join(authBaseline, 'services/auth/dist/migrate.js');
 if (legacyMigration) assert.match(authBaseline, /^\/opt\/brai-components\/dev\/auth\/[a-f0-9]{64}$/);
 await migrateAuth(legacyMigration || candidateMigration);
 const authOwner = sql(authOwnerUrl);
 const authApp = sql(url('welcome_auth_fixture', 'welcome_auth_app'));
 const actor = randomUUID();
 const adminProfile = randomUUID();
 await authOwner.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,false,now(),now())',
  [actor, 'Fixture admin', 'fixture-admin@fixture.invalid']);
 await authOwner.query("INSERT INTO brai_identity(user_id,telegram_id,profile_id,role,status) VALUES($1,'710010',$2,'creator','active')",
  [actor, adminProfile]);
 if (legacyMigration) {
  await assert.rejects(authOwner.query("UPDATE brai_identity SET role='welcome',status='provisioning' WHERE user_id=$1",[actor]),
   {code:'23514',constraint:'brai_identity_role_check'});
  await migrateAuth(candidateMigration);
  const {rows:[preserved]} = await authOwner.query('SELECT profile_id,role,status FROM brai_identity WHERE user_id=$1',[actor]);
  assert.deepEqual(preserved,{profile_id:adminProfile,role:'creator',status:'active'});
 }

 const origin = 'https://fixture.invalid';
 const auth = {identityMode: 'telegram', origin, trustedOrigins: [origin], secret};
 const engine = createAuth(auth, authApp);
 const startAuth = async config => {
  const runtime = await runNats(authNc, config, engine.handler, authApp);
  runtimes.push(runtime);
  await authNc.flush();
  return runtime;
 };
 const request = async (operation, value) => {
  const message = await nc.request('brai.auth.v2.' + operation, Buffer.from(JSON.stringify(value)), {timeout: 3000});
  return {ok: !message.headers?.get('Nats-Service-Error-Code'), body: JSON.parse(Buffer.from(message.data).toString() || '{}')};
 };
 const start = await startAuth(auth);
 const registration = {requestId: 'welcome-a', telegramId: '710001', name: 'Первый'};
 const [firstRegistration, concurrentRegistration] = await Promise.all([
  request('welcome-register', registration),
  request('welcome-register', {...registration, requestId: 'welcome-a-concurrent'})
 ]);
 const a = firstRegistration.body.user;
 assert.equal(firstRegistration.ok, true);
 assert.equal(concurrentRegistration.ok, true);
 assert.deepEqual(concurrentRegistration.body.user, a);
 const b = (await request('welcome-register', {requestId: 'welcome-b', telegramId: '710002', name: 'Второй'})).body.user;
 assert.deepEqual((await request('welcome-register', registration)).body.user, a);
 const repeatLookup = await Promise.all(['welcome-a-repeat-1', 'welcome-a-repeat-2'].map(requestId =>
  request('welcome-register', {...registration, requestId})));
 assert.ok(repeatLookup.every(reply => reply.ok && reply.body.user.id === a.id && reply.body.user.profileId === a.profileId));
 assert.equal((await request('welcome-register', {...registration, telegramId: '710003'})).ok, false);
 assert.equal((await request('welcome-register', {...registration, role: 'admin'})).ok, false);
 assert.equal((await request('profile-ready', {userId: a.id, profileId: a.profileId})).body.user, null);
 assert.equal((await request('lifecycle-claim', {workerId: 'fixture', rolePolicyVersion: 1})).body.operation, null);
 assert.equal((await request('telegram-code-issue', {telegramId: registration.telegramId, requestId: 'before-approved'})).ok, false);
 assert.equal(a.role, 'welcome');
 assert.equal(b.role, 'welcome');
 await assert.rejects(authApp.query("UPDATE brai_identity SET status='active' WHERE user_id=$1", [a.id]), {code: '23514'});
 if (legacyMigration) {
  const {resolveTelegram} = await import(pathToFileURL(join(authBaseline, 'services/auth/dist/identity.js')).href);
  const {migrateIdentity} = await import(pathToFileURL(join(authBaseline, 'services/auth/dist/identity-schema.js')).href);
  const existing = await resolveTelegram(authApp, '710010');
  assert.equal(existing.id, actor);
  assert.equal(existing.profileId, adminProfile);
  assert.equal(existing.status, 'active');
  await assert.rejects(migrateIdentity(authOwner), {code:'23514',constraint:'brai_identity_role_check'});
  await assert.rejects(migrateAuth(legacyMigration), {code:1});
  const {rows:[preserved]} = await authOwner.query('SELECT profile_id,role,status FROM brai_identity WHERE user_id=$1',[a.id]);
  assert.deepEqual(preserved,{profile_id:a.profileId,role:'welcome',status:'provisioning'});
  await assert.rejects(authApp.query("UPDATE brai_identity SET status='active' WHERE user_id=$1",[a.id]),
   {code:'23514',constraint:'brai_identity_role_check'});
 }

 const bindings = [a, b].map((user, i) => ({
  userId: user.id, profileId: user.profileId, subject: 'brai.auth.v2.dialogues-access.' + String(i + 1).repeat(64)
 }));
 const bindingsFile = join(folder, 'bindings.json');
 await writeFile(bindingsFile, JSON.stringify(bindings), {mode: 0o600});
 await start.stop();
 runtimes.pop();
 await startAuth({...auth, dialoguesBindingsFile: bindingsFile});

 const owner = 'welcome_dialogues_owner';
 const dialoguesOwner = sql(url('welcome_dialogues_fixture', owner));
 await migrate(dialoguesOwner, owner, 'welcome_dialogues_a');
 await migrateIsolation(dialoguesOwner, owner);
 const startOwner = async (binding, login) => {
  const ownerBinding = {userId: binding.userId, profileId: binding.profileId, ownerId: binding.userId};
  await bindOwner(dialoguesOwner, owner, login, ownerBinding);
  const pool = sql(url('welcome_dialogues_fixture', login));
  await verifyOwnerConnection(pool, ownerBinding);
  const settings = {host: '127.0.0.1', port: 0, hosts: ['127.0.0.1'], origins: ['http://127.0.0.1'], owner: ownerBinding.ownerId,
   token: randomUUID().replaceAll('-', ''), personal: {...ownerBinding, authorize: createAuthAccess(nc, binding.subject, binding)}};
  const listener = await startMcp(createStore(pool, 'welcome-fixture-cursor'), settings, () => {});
  listeners.push(listener);
  settings.hosts.push(new URL(listener.url).host);
  return {url: listener.url, token: settings.token, ...ownerBinding};
 };
 const endpointA = await startOwner(bindings[0], 'welcome_dialogues_a');
 const endpointB = await startOwner(bindings[1], 'welcome_dialogues_b');
 const client = async endpoint => {
  const value = await connectMcpEndpoint(endpoint, {endpointName: 'dialogues'});
  clients.push(value);
  return value;
 };
 const welcomeA = await client(endpointA), welcomeB = await client(endpointB);
 const exchange = async (endpoint, action, args, automaticReceipt) => {
  const result = await endpoint.call('dialogues_exchange', {action, arguments: args}, undefined, automaticReceipt);
  assert.equal(result.isError, undefined, JSON.stringify(result));
  return result.structuredContent;
 };
 const id = 'same-telegram-chat-id';
 const saveTurn = async (endpoint, text) => {
  const args = {request_id: 'welcome-input', dialogue: {id, channel: 'telegram'}, messages: [{id: 'input-1', text}]};
  const input = await exchange(endpoint, 'input', args, 'start');
  const final = {request_id: 'welcome-final', dialogue_id: id, turn_id: input.turn_id,
   expected_version: input.version, final: {id: 'final-1', text: 'Ответ справочной'}};
  assert.equal((await exchange(endpoint, 'finish', final)).status, 'completed');
  assert.equal((await exchange(endpoint, 'finish', final)).status, 'completed');
 };
 await saveTurn(welcomeA, 'Данные только первого пользователя');
 await saveTurn(welcomeB, 'Данные только второго пользователя');
 await assert.rejects((await client({...endpointA, token: endpointB.token})).list(), error => error.code === 401);
 await assert.rejects((await client({...endpointA, profileId: endpointB.profileId})).list(), error => error.code === 403);

 const grant = {requestId: 'approved-welcome-a', telegramId: registration.telegramId, role: 'guest'};
 const issued = await request('telegram-code-issue', {telegramId: '710010', requestId: 'fixture-admin-login'});
 assert.equal(issued.ok, true);
 const signed = (await request('login-code-redeem', {headers: {origin, 'x-forwarded-for': '192.0.2.77'}, body: {code: issued.body.code}})).body;
 assert.equal(signed.status, 200);
 const cookie = signed.setCookies.map(value => value.split(';')[0]).join('; ');
 assert.ok(cookie);
 const admin = async (operation, body) => (await request(operation, {headers: {origin, cookie}, body})).body;
 assert.equal((await admin('users-add', {...grant, requestId: 'invalid-role', role: 'user'})).status, 409);
 assert.equal((await admin('status-set', {requestId: 'invalid-active', userId: a.id, status: 'active'})).status, 409);
 assert.equal((await request('users-add', {headers: {origin}, body: grant})).body.status, 401);
 const approval = await admin('users-add', grant);
 assert.equal(approval.status, 200);
 assert.equal(approval.body.user.id, a.id);
 assert.equal(approval.body.user.profileId, a.profileId);
 assert.equal(approval.body.user.role, 'guest');
 assert.equal(approval.body.user.status, 'provisioning');
 const audit = await authOwner.query('SELECT actor_id,old_role,new_role FROM brai_identity_audit WHERE request_id=$1', [grant.requestId]);
 assert.deepEqual(audit.rows, [{actor_id: actor, old_role: 'welcome', new_role: 'guest'}]);
 assert.equal((await admin('users-add', grant)).body.operation.id, approval.body.operation.id);
 assert.equal((await request('profile-ready', {userId: a.id, profileId: a.profileId})).body.user, null);
 const {operation} = (await request('lifecycle-claim', {workerId: 'synthetic-hermes', rolePolicyVersion: 1})).body;
 assert.equal(operation.id, approval.body.operation.id);
 assert.equal((await request('lifecycle-complete', {operationId: operation.id, leaseToken: operation.leaseToken, success: true})).body.accepted, true);
 assert.equal((await request('telegram-resolve', {telegramId: registration.telegramId})).body.user.status, 'active');
 assert.equal((await request('welcome-register', registration)).body.user.role, 'guest');

 await welcomeA.close();
 const guest = await client(endpointA);
 const continued = await exchange(guest, 'input', {request_id: 'first-guest-input', dialogue: {id, channel: 'telegram'},
  messages: [{id: 'input-2', text: 'Продолжим тот же разговор'}]}, 'start');
 assert.match(JSON.stringify(continued.context), /Данные только первого пользователя/);
 assert.doesNotMatch(JSON.stringify(continued.context), /Данные только второго пользователя/);
 assert.equal((await exchange(guest, 'read', {request_id: 'read-first', dialogue_id: id, message_id: 'input-1'})).text,
  'Данные только первого пользователя');
 assert.equal((await exchange(guest, 'read', {request_id: 'read-first-answer', dialogue_id: id, message_id: 'final-1'})).text,
  'Ответ справочной');
 const count = async login => (await sql(url('welcome_dialogues_fixture', login)).query('SELECT count(*)::int AS n FROM dialogues_live.messages')).rows[0].n;
 assert.equal(await count('welcome_dialogues_a'), 3);
 assert.equal(await count('welcome_dialogues_b'), 2);

 const blocked = await admin('users-revoke', {requestId: 'block-welcome-b', userId: b.id});
 assert.equal(blocked.body.user.status, 'blocked');
 assert.equal(blocked.body.user.profileId, b.profileId);
 assert.equal(blocked.body.operation.state, 'succeeded');
 assert.equal((await request('lifecycle-claim', {workerId: 'fixture', rolePolicyVersion: 1})).body.operation, null);
 await assert.rejects(welcomeB.list(), error => error.code === 403);
 assert.equal(await count('welcome_dialogues_b'), 2);

 await root.query('CREATE DATABASE welcome_service_fixture');
 const welcomeDb=sql(url('welcome_service_fixture','welcome_fixture_root'));
 const migrateWelcome=()=>promisify(execFile)(process.execPath,
  [new URL('../../welcome/src/migrate.mjs',import.meta.url).pathname],{env:{
   WELCOME_MIGRATION_DATABASE_URL:url('welcome_service_fixture','welcome_fixture_root'),
   WELCOME_DATABASE_ROLE:'welcome_fixture_root',WELCOME_ENABLE_ON_FIRST_INSTALL:'true'
  }});
 await migrateWelcome();
 const readEnabled=async()=>(await welcomeDb.query('SELECT enabled FROM welcome.settings WHERE singleton')).rows[0].enabled;
 assert.equal(await readEnabled(),true);
 await welcomeDb.query('UPDATE welcome.settings SET enabled=false WHERE singleton');
 await migrateWelcome();
 assert.equal(await readEnabled(),false);
 await welcomeDb.query('UPDATE welcome.settings SET enabled=true,request_limit=1 WHERE singleton');
 const listenPort=await unusedPort();
 const publicOrigin='http://127.0.0.1:'+listenPort;
 const grantToken='welcome-dialogues-fixture-grant-only-test';
 const startWelcomeGateway=async()=>{
 const gateway=welcomeOwner({owner:dialoguesOwner,administrator:root,ownerRole:owner,rolePrefix:'brai_dev_welcome_guest_',
  databaseURL:url('welcome_dialogues_fixture',owner),publicOrigin,grantToken,secret:'welcome-fixture-owner-only-secret',
  checkMessaging:()=>nc.rtt(),
  authorize:async userId=>(await request('identity-get',{userId})).body.user
 });
 await new Promise((done,reject)=>gateway.server.once('error',reject).listen(listenPort,'127.0.0.1',done));
 listeners.push(gateway);
 return gateway;
 };
 const gateway=await startWelcomeGateway();
 assert.equal((await fetch(publicOrigin+'/health')).status,401);
 assert.equal((await fetch(publicOrigin+'/health',{headers:{authorization:'Bearer '+grantToken}})).status,200);
 const welcomeAuth=authPort({async request(topic,value){
  const reply=await nc.request(topic,Buffer.from(JSON.stringify(value)),{timeout:3000});
  if(reply.headers?.get('Nats-Service-Error-Code'))throw Error('fixture RPC rejected');
  return JSON.parse(Buffer.from(reply.data).toString());
 }});
 const decisions={
  'Тестовый вопрос':{action:'answer',text:'**Привет!** Ответ справочной для фикстуры',valid:false},
  'Второй запрос':{action:'answer',text:'Превышение квоты',valid:false},
  'Только текст':{action:'voice-off',text:'',valid:false},
  'Хочу гостевой доступ':{action:'apply',text:'',valid:false},
  'Продолжить':{action:'apply',text:'',valid:false},
  'Рефссылку':{action:'referral',text:'',valid:false},
  'Зачем?':{action:'answer',text:'Ответы помогают сделать персонального агента полезнее.',valid:false},
  '...':{action:'question',text:'Чем вы занимаетесь?',valid:false},
  'ничем, сплю':{action:'question',text:'',valid:true},
  'просто':{action:'question',text:'Для чего вам нужен персональный ИИ-агент?',valid:false},
  'просто так':{action:'question',text:'',valid:true},
  'Преподаю историю':{action:'question',text:'',valid:true},
  'Подготовка учебных материалов':{action:'question',text:'',valid:true},
  'Пришли реферальную ссылку':{action:'referral',text:'',valid:false}
 };
 const model={
  async respond({text,context,hasIntroducedItself}){
   assert.ok(decisions[text],text);
   if(text==='Тестовый вопрос'){
    assert.deepEqual(context,[]);
    assert.equal(hasIntroducedItself,true);
   }
   return decisions[text];
  },
  async suggestTopic(input){
   assert.deepEqual(input,{request:'Тестовый вопрос',icons:['🌿']});
   return {title:'Тестовый вопрос',icon:0};
  }
 };
 const bridge=dialoguesPort({origin:publicOrigin,token:grantToken});
 const service=createWelcome({pool:welcomeDb,auth:welcomeAuth,dialogues:bridge,model,botName:'fixture_welcome_bot'});
 const operator=welcomeAdmin(welcomeDb,welcomeAuth,model);
 const headers={origin,cookie};
 const ingress={botId:'710100',telegramId:'710005',threadId:'88',name:'Посетитель'};
 let update=0;
 const send=(text,kind='text',extra={})=>service.handle({...ingress,kind,text,updateId:String(++update),...extra});
 assert.match((await send('прикрыли файлом','file')).text,/не принимает файлы/);
 assert.equal(await welcomeAuth.resolve(ingress.telegramId),null);
 const suggest=(extra={})=>service.suggestTopic({...ingress,updateId:String(update),icons:['🌿'],...extra});
 if(broker.username){
  const port=await unusedPort(), originHTTP='http://127.0.0.1:'+port;
  const ingressSecret=join(folder,'welcome-ingress'), dialoguesGrant=join(folder,'welcome-dialogues-grant');
  const token='welcome-synthetic-ingress-only-fixture';
  const configPath=join(folder,'welcome.json');
  await writeFile(ingressSecret,token,{mode:0o600});
  await writeFile(dialoguesGrant,grantToken,{mode:0o600});
  await writeFile(configPath,JSON.stringify({
   host:'127.0.0.1',port,botName:'fixture_welcome_bot',ingressSecret,dialoguesGrant,
   databaseURL:url('welcome_service_fixture','welcome_fixture_root'),dialoguesOrigin:publicOrigin,adminOrigins:[origin],
   media:{},codex:{},nats:{servers:[`nats://${broker.hostname}:${broker.port}`],
    user:decodeURIComponent(broker.username),password:decodeURIComponent(broker.password),inbox:'_INBOX.welcome_fixture'}
  }),{mode:0o600});
  const child=spawn(process.execPath,[new URL('../../welcome/src/main.mjs',import.meta.url).pathname],
   {env:{...process.env,WELCOME_CONFIG:configPath},stdio:['ignore','ignore','pipe']});
  let diagnostic='';
  child.stderr.setEncoding('utf8').on('data', chunk=>{diagnostic=(diagnostic+chunk).slice(-4096);});
  const exit=once(child,'exit');
  listeners.push({async close(){child.kill();await exit;}});
  let healthy=false;
  const readyBy=performance.now()+30_000;
  while(!healthy&&child.exitCode===null&&child.signalCode===null&&performance.now()<readyBy){
   healthy=await fetch(originHTTP+'/health',{signal:AbortSignal.timeout(2000)})
    .then(response=>response.ok,()=>false);
   if(!healthy)await delay(100);
  }
  assert.equal(healthy,true,'Welcome HTTP process must start. '+diagnostic);
  const body=JSON.stringify({...ingress,threadId:undefined,kind:'text',text:'/start',updateId:String(++update)});
  const post=authorization=>fetch(originHTTP+'/telegram',{method:'POST',headers:{authorization,'content-type':'application/json'},body});
  assert.equal((await post('Bearer incorrect')).status,401);
  const greeting=await post('Bearer '+token);
  assert.equal(greeting.status,200);
  assert.match((await greeting.json()).text,/Привет/);
  const visitors=await fetch(originHTTP+'/admin',{method:'POST',headers:{...headers,'content-type':'application/json'},
   body:JSON.stringify({operation:'visitors'})});
  assert.equal(visitors.status,200);
  assert.equal((await visitors.json()).items[0].name,ingress.name);
 }else{
  const greeting=await send('/start','text',{threadId:'0'});
  assert.match(greeting.text,/цифровой Джинн/u);
  assert.ok(greeting.text.includes('[подставь сюда почти любую профессию]'));
  assert.equal(greeting.voice,false);
 }
 assert.equal(await suggest(),null);
 const firstReply=await send('Тестовый вопрос');
 assert.equal(firstReply.text,'Ответ справочной для фикстуры');
 assert.equal(firstReply.topicEligible,true);
 const titleUpdate=String(update);
 assert.deepEqual(await suggest(),{title:'Тестовый вопрос',icon:0});
 assert.equal(await suggest({threadId:'89'}),null);
 assert.match((await send('Второй запрос')).text,/лимит запросов исчерпан/i);
 assert.deepEqual(await suggest(),{title:'Тестовый вопрос',icon:0});
 assert.equal((await send('Только текст')).voice,false);
 const referral=(await send('Пришли реферальную ссылку')).text.split('start=')[1];
 await send('/start '+referral,'text',{name:'Приглашённый',telegramId:'710006'});
 assert.equal((await operator('visitors',{},headers)).items.find(row=>row.telegram_id==='710006').inviter_name,ingress.name);
 await welcomeDb.query('UPDATE welcome.visitors SET questionnaire=$1 WHERE telegram_id=$2',
  [{occupation:'ничем, сплю',purpose:'просто так'},ingress.telegramId]);
 assert.match((await send(null,'callback',{action:'submit'})).text,/Кнопка устарела/);
 assert.deepEqual((await operator('applications',{},headers)).items,[]);
 const returning={telegramId:'710007'};
 await send('/start','text',returning);
 await welcomeDb.query('UPDATE welcome.visitors SET questionnaire=$1 WHERE telegram_id=$2',
  [{occupation:'Преподаю историю'},returning.telegramId]);
 assert.equal((await send('Подготовка учебных материалов','text',returning)).button,'submit');
 assert.match((await send('Хочу гостевой доступ')).text,/Чем вы занимаетесь/);
 assert.match((await send('Продолжить')).text,/Чем вы занимаетесь/);
 assert.match((await send('Рефссылку')).text,/https:\/\/t\.me\/fixture_welcome_bot\?start=ref_/);
 await welcomeDb.query('UPDATE welcome.settings SET request_limit=50 WHERE singleton');
 assert.match((await send('Зачем?')).text,/Ответы помогают/);
 assert.match((await send('Учусь на архитектора и сейчас делаю проект общественного здания.')).text,/своими словами/);
 assert.match((await send('...')).text,/Что именно делаете/);
 assert.match((await send('ничем, сплю')).text,/Что именно делаете/);
 assert.match((await send('Преподаю историю')).text,/Для чего/);
 for(const input of ['просто','просто так']){
  const refusal=await send(input);
  assert.match(refusal.text,/Одной задачи достаточно/);
  assert.doesNotMatch(refusal.text,/Для чего вам нужен/);
  assert.equal(refusal.button,undefined);
 }
 const confirmation=await send('Подготовка учебных материалов');
 assert.equal(confirmation.button,'submit');
 assert.match(confirmation.formToken,/^[0-9a-f-]{36}$/u);
 assert.match((await send(null,'callback',{action:'submit'})).text,/Кнопка устарела/);
 assert.match((await send(null,'callback',{action:'submit',formToken:confirmation.formToken})).text,/Заявка отправлена/);
 const application=(await operator('applications',{},headers)).items[0];
 assert.equal(application.occupation,'Преподаю историю');
 assert.equal(application.purpose,'Подготовка учебных материалов');
 const before=await welcomeAuth.resolve(ingress.telegramId);
 const fetchEndpoint=(path='/endpoint')=>new Promise((resolve,reject)=>{
  const request=requestHttp(publicOrigin+path,{agent:false,method:'POST',headers:{authorization:'Bearer '+grantToken}},response=>{
   const chunks=[];
   response.on('data',chunk=>chunks.push(chunk));
   response.once('error',reject);
   response.once('end',()=>{
    try {
     assert.equal(response.statusCode,200,`${path} must return the saved binding`);
     resolve(JSON.parse(Buffer.concat(chunks).toString()));
    } catch(error){reject(error);}
   });
  });
  request.on('error',error=>reject(Error(`Welcome transport failed on ${path}`,{cause:error})));
  request.end(JSON.stringify({userId:before.id,profileId:before.profileId}));
 });
 const exactEndpoint=await fetchEndpoint();
 const decision=await operator('decision',{applicationId:application.id,decision:'approve'},headers);
 const beforeActivation=await send(null,'pending');
 assert.match(beforeActivation.text,/Гостевой профиль ещё готовится/);
 assert.deepEqual(await send(null,'pending',{telegramId:'710999'}),{pass:true});
 const approved=(await request('lifecycle-claim',{workerId:'synthetic-hermes',rolePolicyVersion:1})).body.operation;
 assert.equal(approved.id,decision.operation.id);
 assert.equal((await request('lifecycle-complete',{operationId:approved.id,leaseToken:approved.leaseToken,success:true})).body.accepted,true);
 const after=await welcomeAuth.resolve(ingress.telegramId);
 assert.equal(after.id,before.id);
 assert.equal(after.profileId,before.profileId);
 assert.equal(after.role,'guest');
 assert.equal(after.status,'active');
 assert.equal(await suggest({updateId:titleUpdate}),null);
 assert.deepEqual(await fetchEndpoint(),exactEndpoint);
 await gateway.close();
 listeners.splice(listeners.indexOf(gateway),1);
 await startWelcomeGateway();
 assert.deepEqual(await fetchEndpoint('/existing-endpoint'),exactEndpoint);
 const storedDecision=async()=> (await welcomeDb.query('SELECT xmin::text AS version,status FROM welcome.applications WHERE id=$1',[application.id])).rows[0];
 const snapshot=await storedDecision();
 assert.equal(snapshot.status,'approving');
 assert.equal((await operator('applications',{},headers)).items[0].status,'approved');
 assert.deepEqual(await storedDecision(),snapshot,'Чтение списка не должно записывать решение');
 assert.equal((await operator('decision',{applicationId:application.id,decision:'approve'},headers)).status,'approved');
 assert.equal((await storedDecision()).status,'approved');
 assert.deepEqual(await send(null,'pending'),{pass:true});
 assert.deepEqual(await send('Продолжим'),{pass:true});
 const guestEndpoint=await client({...exactEndpoint,ownerId:before.id});
 const conversation=dialogueId(ingress);
 const continuity=await exchange(guestEndpoint,'input',{request_id:'welcome-native-guest-input',
  dialogue:{id:conversation,channel:'telegram'},messages:[{id:'guest-first',text:'Продолжим'}]},'start');
 assert.match(JSON.stringify(continuity.context),/Заявка отправлена/);
 const original=await exchange(guestEndpoint,'read',{request_id:'welcome-read-archived-answer',
  dialogue_id:conversation,message_id:`tg-welcome:${ingress.botId}:${titleUpdate}:answer`,target:'original',archive_only:true});
 assert.equal(original.text,firstReply.text);
});
