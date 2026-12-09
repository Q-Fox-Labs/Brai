// ABOUTME: Запускает штатные сервисы на общей одноразовой сети и проверяет вход до Входящих.
// ABOUTME: Отказ отсутствующих Hermes/model-портов остаётся наблюдаемым незавершённым пакетом.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { connect } from 'nats';
import { Pool } from 'pg';
import { Connection } from '@temporalio/client';
import { provision, profileReady, resolveTelegram } from '../../../auth/dist/identity.js';
import { disposableIntakeFixture } from '../../../../deploy/intake-test-namespace.mjs';
import { subjects } from '../../../hermes/intake/bridge.mjs';
import { startTelegram } from './telegram.mjs';

assert.equal(disposableIntakeFixture(), true);
const env = process.env;
const dir = env.PRIMARY_DIR;
assert.match(dir, /^\/dev\/shm\/primary\.[A-Za-z0-9]+$/);
const deadline = Number(env.PRIMARY_TEST_WAIT_MS);
assert.ok(Number.isSafeInteger(deadline) && deadline > 0);
const natsUrl = 'nats://127.0.0.1:24343', temporalAddress = '127.0.0.1:17233';
const pass = 'intake-test', secret = randomBytes(48).toString('hex');
const routes = [0,1].map(i => ({ uid: 62010 + i, ownerId: randomUUID(), profileId: randomUUID(), chatId: String(20001 + i),
  botId: '712345', threadId: String(12 + i), reader: 'reader_' + i, inboxReader: 'reader_' + i }));
const children = [], database = (role, name) => 'postgresql://' + role + ':' + pass + '@127.0.0.1:25643/' + name;
let stage = 'startup', nc, temporal, auth, bot;
let logSeq = 0;

async function launch(name, command, args, extra = {}, stdio = false) {
  const log = await open(join(dir, ++logSeq + '-' + name + '.log'), 'w', 0o600);
  let child;
  try {
    child = spawn(command, args, { env: { ...env, ...extra },
      stdio: [stdio ? 'pipe' : 'ignore', stdio ? 'pipe' : log.fd, log.fd] });
  } finally { await log.close(); }
  const done = new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
  done.catch(() => {});
  const value = { child, done, name, logPath: join(dir, logSeq + '-' + name + '.log') };
  children.push(value);
  return value;
}
async function script(name, args, environment) {
  const proc = await launch(name, process.execPath, args, environment);
  if (await proc.done !== 0) throw Error(name + '_FAILED');
}
async function data(name, value) {
  const path = join(dir, name);
  await writeFile(path, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value), { mode: 0o600 });
  return path;
}
async function wait(label, check) {
  const until = Date.now() + deadline;
  let lastError;
  while (Date.now() < until) {
    for (const proc of children) if (proc.child.exitCode && proc.child.exitCode !== 0) throw Error(proc.name + '_FAILED');
    try { const result = await check(); if (result) return result; } catch (error) { lastError = error; }
    await sleep(100);
  }
  throw Error(label + '_UNAVAILABLE_' + (lastError?.code || 'DEADLINE'));
}
async function rpc(subject, input) {
  const msg = await nc.request(subject, Buffer.from(JSON.stringify(input)), { timeout: 3000 });
  if (msg.headers?.get('Nats-Service-Error-Code')) throw Object.assign(Error('RPC_ERROR'),
    { code: msg.headers.get('Nats-Service-Error') });
  return msg.json();
}
const natsOptions = async user => data(user + '-nats.json', { user, pass, inboxPrefix: '_INBOX.' + user });
const serviceEnv = {};
async function makeInputs() {
  const key = await data('cursor.key', randomBytes(32));
  const binding = { trustedOwner: true, ownerIds: [], sourceIds: ['telegram'], replySourceIds: ['hermes'], connectionIds: null };
  const callers = {
    channels: { intake: { ...binding, operations: ['resolve'] }, telegram_delivery: { ...binding, operations: ['delivery.check'] },
      telegram_gateway: { ...binding, replySourceIds: [], operations: ['telegram.ensure'],
        telegramBootstrap: { sourceId: 'telegram', botId: routes[0].botId, credentialsRef: 'fixture_bot' } } },
    contacts: { intake: { trustedOwner: true, ownerIds: [], sourceIds: ['telegram'], operations: ['resolve'] } },
    inbox: { intake: { ownerIds: null, sourceIds: ['telegram','hermes'], channelIds: null, operations: ['save'] },
      hermes_bridge: { ownerIds: null, sourceIds: ['telegram','hermes'], channelIds: null,
        operations: ['get','telegram.lookup','telegram.record-delivery'] } },
  };
  const sources = {};
  const trusted = types => ({ trustedOwner: true, types, recipients: [], read: false, resume: false });
  for (const [id, types] of Object.entries({ telegram: ['message.incoming'], hermes: ['message.outgoing'],
    hermes_result: ['operation.result'], delivery_result: ['operation.result'], understanding: ['operation.result'], memory: ['operation.result'] }))
    sources[id] = trusted(types);
  Object.assign(sources.telegram, { read:true, jobRead:true, fileBaseUrl:'http://127.0.0.1:18191',
    fileTokenFile:await data('file-token',randomBytes(32).toString('hex')) });
  for (const route of routes) {
    callers.inbox[route.inboxReader] = { ownerIds: [route.ownerId], sourceIds: null, channelIds: null, operations: ['get'] };
    sources[route.reader] = { ownerId: route.ownerId, types: [], recipients: [], read: true, resume: false };
  }
  for (const name of ['channels', 'contacts', 'inbox']) {
    const config = { callers: callers[name], natsUrl, natsOptionsFile: await natsOptions(name),
      databaseUrl: database(name + '_test', 'brai_' + name + '_test') };
    if (name !== 'inbox') config.cursorKeyFile = key;
    serviceEnv[name] = { [name.toUpperCase() + '_CONFIG']: await data(name + '.json', config) };
  }
  const artifactBaseUrl = 'http://127.0.0.1:38114';
  serviceEnv.intake = { INTAKE_CONFIG: await data('intake.json', { databaseUrl: database('intake_test','brai_intake_test'),
    natsUrl, natsOptionsFile: await natsOptions('intake'), temporalAddress, temporalNamespace: 'intake_test',
    taskQueue: 'primary_fixture', artifactBaseUrl, sources, ports: {
      channel: { subject: 'brai.channels.v1.resolve.intake' }, contact: { subject: 'brai.contacts.v1.resolve.intake' },
      inbox: { subject: 'brai.inbox.v1.save.intake' },
      hermes: { subject: 'brai.hermes.intake.v1.hermes.submit', resultSource: 'hermes_result', outputSource: 'hermes' },
      deliver: { subject: 'brai.hermes.intake.v1.deliver.submit', resultSource: 'delivery_result' },
      understand: { subject: 'brai.understanding.v1.understand', resultSource: 'understanding' },
      memory: { subject: 'brai.hermes.v1.intake.memory', resultSource: 'memory' },
    } }) };
  serviceEnv.understanding = { UNDERSTANDING_CONFIG_FILE: await data('understanding.json', {
    databaseUrl: database('understanding_test','brai_understanding_test'), natsUrl, natsOptionsFile: await natsOptions('understanding'),
    artifactsOrigin: artifactBaseUrl, pollMs: 100, requestTimeoutMs: 3000, maxFileBytes: 2097152, maxResultBytes: 1048576,
    tools: { vision: false, ocr: false, pdf: false },
  }) };
  const common = { NATS_URL: natsUrl, NATS_USER: 'fixture', NATS_PASSWORD: pass };
  serviceEnv.artifacts = { ...common, ARTIFACTS_DATABASE_URL: database('intake_artifacts_test_app','brai_intake_artifacts_test'),
    ARTIFACTS_DATA_DIR: join(dir, 'files'), ARTIFACTS_HTTP_HOST:'127.0.0.1', ARTIFACTS_HTTP_PORT:'38114',
    ARTIFACTS_UPLOAD_BASE_URL:artifactBaseUrl, ARTIFACTS_INTERNAL_BASE_URL:artifactBaseUrl };
  serviceEnv.history = { ...common, NATS_INBOX_PREFIX:'_INBOX.history_fixture', HISTORY_CURSOR_HMAC_KEY_FILE:key,
    HISTORY_APP_DATABASE_URL:database('intake_history_test_app','brai_intake_history_test'),
    HISTORY_WEB_DATABASE_URL:database('intake_history_test_web','brai_intake_history_test'),
    HISTORY_MCP_HOST:'127.0.0.1', HISTORY_MCP_PORT:'38115', HISTORY_MCP_ALLOWED_HOSTS:'127.0.0.1,localhost',
    HISTORY_MCP_ALLOWED_ORIGINS:'http://127.0.0.1:38115', HISTORY_MCP_MAX_SESSIONS:'4', HISTORY_MCP_SESSION_IDLE_MS:'60000',
    HISTORY_GAME_CORE_EVENTS_ENABLED:'false' };
}
async function broker() {
  const user = (name, publish, subscribe) => ({ user: name, password: pass,
    permissions: { publish: [...publish, '_INBOX.>'], subscribe: [...subscribe, '_INBOX.' + name + '.>', '$SRV.>'] } });
  const users = ['channels', 'contacts', 'inbox'].map(name => user(name, [], ['brai.' + name + '.v1.>']));
  users.push(user('understanding', ['brai.intake.v1.ingress.understanding', 'brai.hermes.v1.intake.summarize_material'], ['brai.understanding.v1.>']));
  users.push(user('intake', ['$JS.API.INFO','$JS.API.STREAM.INFO.*','$JS.API.CONSUMER.INFO.*.*','$JS.API.CONSUMER.MSG.NEXT.*.*',
    '$JS.ACK.>','brai.channels.v1.resolve.intake','brai.contacts.v1.resolve.intake','brai.inbox.v1.save.intake','brai.hermes.intake.v1.*.submit',
    'brai.understanding.v1.understand','brai.hermes.v1.intake.memory','brai.history.v1.append.*','brai.artifacts.v1.*'],
  ['brai.intake.v1.get.*','brai.intake.v1.status']));
  users.push(user('hermes_bridge', [subjects.packet,subjects.inbox,subjects.ensure,subjects.check,subjects.lookup,
    subjects.record,subjects.material,...['telegram','hermes','hermes_result','delivery_result'].map(id=>'brai.intake.v1.ingress.'+id)],
    [subjects.hermes,subjects.deliver,subjects.status,subjects.vision,subjects.summary]));
  users.push({ user: 'fixture', password: pass, permissions: { publish: ['>'], subscribe: ['>'] } });
  const cfg = await data('nats.conf', { listen:'127.0.0.1:24343', jetstream:{store_dir:join(dir,'nats')}, authorization:{users} });
  await launch('nats',env.INTAKE_FIXTURE_NATS,['--config',cfg]);
  nc = await wait('NATS', () => connect({ servers:natsUrl, user:'fixture', pass }));
  const setup = await data('admin.json',{ servers:natsUrl, user:'fixture',pass });
  await script('provision-nats',['services/intake/deploy/provision.mjs'],{INTAKE_NATS_ADMIN_OPTIONS_FILE:setup});
  await launch('temporal',env.INTAKE_FIXTURE_TEMPORAL,['--config-file',await data('temporal.toml',''),'server','start-dev',
    '--headless','--ip','127.0.0.1','--port','17233','--namespace','intake_test','--db-filename',join(dir,'temporal.db')]);
  temporal = await Connection.connect({address:temporalAddress,connectTimeout:deadline});
  await wait('TEMPORAL', () => temporal.workflowService.describeNamespace({namespace:'intake_test'}));
}
async function migrations() {
  for (const name of ['intake','channels','contacts','inbox','understanding']) {
    const prefix=name.toUpperCase();
    await script('migrate-'+name,['services/'+name+'/dist/migrate.js'],{
      [prefix+'_OWNER_DATABASE_URL']:database(name+'_test_owner','brai_'+name+'_test'),[prefix+'_RUNTIME_ROLE']:name+'_test',
    });
  }
  await script('migrate-artifacts',['services/artifacts/dist/migrate.js'],{...serviceEnv.artifacts,
    ARTIFACTS_DATABASE_URL:database('intake_artifacts_test_owner','brai_intake_artifacts_test'),
    ARTIFACTS_OWNER_ROLE:'intake_artifacts_test_owner',ARTIFACTS_APP_ROLE:'intake_artifacts_test_app'});
  await script('migrate-history',['services/history/dist/migrate.js'],{
    HISTORY_OWNER_DATABASE_URL:database('intake_history_test_owner','brai_intake_history_test'),
    HISTORY_OWNER_ROLE:'intake_history_test_owner',HISTORY_APP_ROLE:'intake_history_test_app',HISTORY_WEB_ROLE:'intake_history_test_web'});
  await script('migrate-auth',['services/auth/dist/migrate.js'],{
    AUTH_DATABASE_URL:database('auth_test_owner','brai_auth_test'),AUTH_OWNER_ROLE:'auth_test_owner',AUTH_APP_ROLE:'auth_test',
    AUTH_ORIGIN:'http://127.0.0.1:38000',AUTH_IDENTITY_MODE:'telegram',AUTH_SECRET:secret});
  auth = new Pool({connectionString:database('auth_test','brai_auth_test')});
  for (const r of routes) {
    await provision(auth,secret,{userId:r.ownerId,profileId:r.profileId,telegramId:r.chatId,name:'Synthetic',role:'user',
      requestId:randomUUID(),status:'provisioning'});
    await profileReady(auth,r.ownerId,r.profileId);
  }
}
async function run() {
  stage='dependencies'; await broker(); await makeInputs(); stage='migrations'; await migrations();
  stage='owners';
  for (const [name, inputs] of Object.entries(serviceEnv)) await launch(name,process.execPath,['services/'+name+'/dist/main.js'],inputs);
  await launch('worker',process.execPath,['services/intake/dist/worker.js'],serviceEnv.intake);
  for (const name of ['channels','contacts','inbox','understanding']) await wait(name,async () => (await rpc('brai.'+name+'.v1.status',{})).ready);
  await wait('intake',async () => (await rpc('brai.intake.v1.status',{})).temporal);
  await wait('history',() => rpc('brai.history.v1.query.list',{user_id:'fixture',limit:1}));
  await wait('artifacts',async () => {
    const m=await nc.request('brai.artifacts.v1.get',Buffer.from(JSON.stringify({artifactId:randomUUID()})));
    return Number(m.headers?.get('Nats-Service-Error-Code'))===404;
  });
  console.log(JSON.stringify({stage:'owners-ready',services:Object.keys(serviceEnv)}));
  stage='poll';
  bot=await startTelegram(18190,routes);
  const sdk=env.PRIMARY_PTB_SOFTWARE;
  const bridgeConfig=await data('bridge.json',{ natsUrl,natsOptionsFile:await natsOptions('hermes_bridge'),
    fileTokenFile:join(dir,'file-token'), fileListenHost:'127.0.0.1',fileListenPort:18191,
    requestTimeoutMs:3000,reconnectDelayMs:100,gateways:[{botId:routes[0].botId,credentialsRef:'fixture_bot',
      socket:'/run/intake-primary.sock',ingressUid:process.getuid(),bridgeGid:process.getgid()}]});
  await launch('hermes-bridge',process.execPath,['services/hermes/intake/main.mjs'],{HERMES_INTAKE_CONFIG:bridgeConfig});
  const originalInbox=children.find(p=>p.name==='inbox');
  originalInbox.child.kill('SIGTERM');
  await originalInbox.done;
  const poll=await launch('poll',join(sdk,'python/bin/python3.14'),['-s','-P','-B','services/intake/tests/primary/poll.py'],
    {BRAI_IDENTITY_INSTANCE:'dev',PYTHONPATH:[join(sdk,'site-packages'),join(process.cwd(),'services/hermes')].join(':')},true);
  const apiOrigin='http://127.0.0.1:'+bot.port;
  const voice=execFileSync('/usr/bin/ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-f','lavfi','-i',
    'flite=text=Synthetic voice sample:voice=slt','-c:a','libopus','-f','ogg','pipe:1']);
  const originalMedia=new Map([
    ['102',{kind:'document',filename:'synthetic.txt',mimeType:'text/plain',bytes:Buffer.from('Synthetic document '+randomUUID())}],
    ['103',{kind:'voice',filename:'voice.ogg',mimeType:'audio/ogg',bytes:voice}],
  ]);
  const count=routes.length+originalMedia.size;
  poll.child.stdin.write(JSON.stringify({routes,count,baseUrl:apiOrigin+'/bot',baseFileUrl:apiOrigin+'/file/bot'})+'\n');
  for(const [i,r] of routes.entries())bot.enqueue(r,100+i,'Synthetic owner '+randomUUID());
  for(const [i,file] of [...originalMedia.values()].entries())bot.enqueue(routes[i],102+i,'Synthetic '+file.kind,file);
  const events=[];
  const observedEvents=new Map();
  const observed=nc.subscribe('brai.intake.v1.ingress.telegram',{callback:(error,msg)=>{
    if(!error){const ev=msg.json();observedEvents.set(ev.eventId, ev);}
  }});
  await nc.flush();
  let gatePhase='fork';
  const dispatcher=(async()=>{
    for await(const raw of createInterface({input:poll.child.stdout})){
      const {method,body}=JSON.parse(raw);
      gatePhase=method;
      let answer;
      if(method==='auth.resolve'){
        const row=await resolveTelegram(auth,body.actor);
        const r=routes.find(x=>x.chatId===body.actor);
        assert.ok(r && row && row.status==='active' && row.id===r.ownerId && row.profileId===r.profileId);
        answer={uid:r.uid,userId:row.id,profileId:row.profileId,telegramId:r.chatId,authorTelegramId:r.chatId,
          generation:row.generation,role:row.role};
      }else if(method==='bridge.ready'){
        answer=await wait('NATIVE_GATEWAY_UDS',async()=>{
          const health=await rpc('brai.hermes.intake.v1.status',{});
          return health.ready && health.mode==='active';
        });
      }else{
        assert.equal(method,'accepted');
        events.push(await wait('REAL_GATEWAY_PUBLICATION',()=>observedEvents.get(body.eventId)));
        answer=true;
      }
      poll.child.stdin.write(JSON.stringify(answer)+'\n');
    }
  })();
  // Continue serving Auth requests while the workflow downloads owner-bound media.
  const pollFailed=dispatcher.then(()=>{throw Error('EARLY_POLL_EXIT_'+gatePhase);});
  await Promise.race([wait('GATEWAY_EVENTS',()=>events.length===count),pollFailed]);
  observed.unsubscribe();
  stage='inbox-outage';
  const registered=new Map();
  for(const ev of events){
    const r=routes.find(x=>x.ownerId===ev.ownerId);
    const p=await wait('REGISTERED_DURING_INBOX_OUTAGE',async()=>{
      const value=await rpc('brai.intake.v1.get.'+r.reader,{source:ev.source,eventId:ev.eventId});
      return value.contact && value.prepared && value;
    });
    assert.ok(!p.inboxRef && !Object.keys(p.jobs).length && p.state!=='completed');
    registered.set(ev.eventId,p.id);
  }
  await launch('inbox-recovered',process.execPath,['services/inbox/dist/main.js'],serviceEnv.inbox);
  stage='owner-bound-inbox';
  for(const ev of events){
    const r=routes.find(x=>x.ownerId===ev.ownerId),other=routes.find(x=>x!==r);
    const fetchPacket=()=>rpc('brai.intake.v1.get.'+r.reader,{source:ev.source,eventId:ev.eventId});
    const p=await wait('SAVED_INBOX',async()=>{const p=await fetchPacket();return p.inboxRef && p;});
    assert.equal(p.id,registered.get(ev.eventId));
    const q={ownerId:r.ownerId,messageId:p.inboxRef.messageId};
    const {message}=await rpc('brai.inbox.v1.get.'+r.reader,q);
    assert.equal(message.text,ev.data.text);
    const media=originalMedia.get(ev.data.sourceRef.telegramMessageId);
    if(media){
      assert.equal(message.attachments.length,1);
      const [attachment]=message.attachments;
      assert.equal(attachment.filename,media.filename);
      assert.equal(attachment.mimeType,media.mimeType);
      const artifact=await rpc('brai.artifacts.v1.get',{artifactId:attachment.artifactId});
      assert.equal(artifact.ownerId,r.ownerId);
      assert.equal(artifact.status,'ready');
      assert.equal(artifact.sha256,createHash('sha256').update(media.bytes).digest('hex'));
      assert.equal(artifact.sizeBytes,media.bytes.length);
    }
    assert.equal(message.contact.contactId,p.contact.contactId);
    assert.equal(message.channel.resolutionId,p.context.resolutionId);
    assert.equal(message.provenance.inputHash,p.inputHash);
    await assert.rejects(()=>rpc('brai.inbox.v1.get.'+other.reader,q),e=>['NOT_FOUND','FORBIDDEN'].includes(e.code));
    assert.notEqual(p.state,'completed');
    const submitted=await wait('UNDERSTANDING_JOB',async()=>{const p=await fetchPacket();return Object.values(p.jobs).find(j=>j.kind==='understand'&&j.receipt)?.receipt;});
    assert.equal(submitted.provenance.inputHash,p.inputHash);
    assert.equal(submitted.ownerId,r.ownerId);
  }
  await data('poll-finish','verified');
  await dispatcher;
  assert.equal(await poll.done,0);
  assert.deepEqual(bot.faults,[]);
  console.log(JSON.stringify({state:'verified-through-inbox',realPtb:true,authProfiles:2,topics:2,
    ingressBridgeUds:true,documentAndVoiceOriginalsVerified:true,inboxOutageRecovered:true,understandingAccepted:true,nativeHermes:false,memory:false,telegramDelivery:false}));
}
try{await run();}
catch(error){
  console.error('Primary owner probe failed',stage,error.message);
  for (const child of children.filter(p=>(p.child.exitCode && p.child.exitCode!==0) || p.name==='poll' || p.name==='hermes-bridge')) {
    // Только журналы процессов, созданных на этом синтетическом стенде.
    const content=await readFile(child.logPath,'utf8');
    console.error(child.name,content.split('\n').slice(-12).join('\n').replaceAll(secret,'[fixture-key]'));
  }
  process.exitCode=1;
}finally{
  await Promise.allSettled([bot?.close(),nc?.close(),temporal?.close(),auth?.end()]);
  // All children belong to this disposable PID namespace. Long-running workflows
  // are deliberately unfinished during the outage case. Stop dependencies last.
  for(const proc of children.reverse())if(proc.child.exitCode===null && proc.child.signalCode===null)proc.child.kill('SIGKILL');
  await Promise.allSettled(children.map(p=>p.done));
}
