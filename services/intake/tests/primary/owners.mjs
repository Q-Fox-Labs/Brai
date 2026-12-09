// ABOUTME: Запускает штатные сервисы на общей одноразовой сети и проверяет вход до Входящих.
// ABOUTME: Отказ отсутствующих Hermes/model-портов остаётся наблюдаемым незавершённым пакетом.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmod, chown, mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { connect } from 'nats';
import { Pool } from 'pg';
import { Connection } from '@temporalio/client';
import { provision, profileReady, resolveTelegram } from '../../../auth/dist/identity.js';
import { disposableIntakeFixture } from '../../../../deploy/intake-test-namespace.mjs';
import { subjects } from '../../../hermes/intake/bridge.mjs';
import { subject as memorySubject } from '../../../hermes/identity/intake_memory.mjs';
import { endpoints, readStand } from './stand.mjs';
import { startTelegram } from './telegram.mjs';

assert.equal(disposableIntakeFixture(), true);
const env = process.env;
const args = process.argv.slice(2);
assert.ok(!args.length || args.length === 2 && args[0] === '--full', 'EXPECTED_FULL_STAND_PATH');
const stand = args.length ? await readStand(args[1]) : null;
const dir = stand ? join(stand.root, 'intake-owners') : env.PRIMARY_DIR;
if (stand) await mkdir(dir, { mode: 0o750 });
else assert.match(dir, /^\/dev\/shm\/primary\.[A-Za-z0-9]+$/);
const deadline = stand?.waitMs ?? Number(env.PRIMARY_TEST_WAIT_MS);
assert.ok(Number.isSafeInteger(deadline) && deadline > 0);
const natsUrl = 'nats://127.0.0.1:' + endpoints.natsPort, temporalAddress = '127.0.0.1:' + endpoints.temporalPort;
const pass = 'intake-test', natsPass = stand?.natsPassword ?? pass, secret = randomBytes(48).toString('hex');
const memoryStatus = memorySubject + '.status';
const routes = stand?.routes ?? [0,1].map(i => ({ uid: 62010 + i, ownerId: randomUUID(), profileId: randomUUID(), chatId: String(20001 + i),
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
const natsOptions = async user => data(user + '-nats.json', { user, pass: natsPass, inboxPrefix: '_INBOX.' + user });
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
  const common = { NATS_URL: natsUrl, NATS_USER: 'fixture', NATS_PASSWORD: natsPass };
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
  const user = (name, publish, subscribe) => ({ user: name, password: natsPass,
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
  if (stand) users.push(user('hermes_memory', ['$JS.API.STREAM.INFO.BRAI_INTAKE_INGRESS_V1',
    'brai.understanding.v1.result.get', 'brai.intake.v1.ingress.memory'], [memorySubject, memoryStatus]));
  users.push({ user: 'fixture', password: natsPass, permissions: { publish: ['>'], subscribe: ['>'] } });
  const cfg = await data('nats.conf', { listen:'127.0.0.1:' + endpoints.natsPort,
    jetstream:{store_dir:join(dir,'nats')}, authorization:{users} });
  await launch('nats',env.INTAKE_FIXTURE_NATS,['--config',cfg]);
  nc = await wait('NATS', () => connect({ servers:natsUrl, user:'fixture', pass:natsPass }));
  const setup = await data('admin.json',{ servers:natsUrl, user:'fixture',pass:natsPass });
  await script('provision-nats',['services/intake/deploy/provision.mjs'],{INTAKE_NATS_ADMIN_OPTIONS_FILE:setup});
  await launch('temporal',env.INTAKE_FIXTURE_TEMPORAL,['--config-file',await data('temporal.toml',''),'server','start-dev',
    '--headless','--ip','127.0.0.1','--port',String(endpoints.temporalPort),'--namespace','intake_test','--db-filename',join(dir,'temporal.db')]);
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
  if (stand) return; // Auth и профили полного прогона принадлежат отдельному стенду Admin.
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
  const worker = await launch('worker',process.execPath,['services/intake/dist/worker.js'],serviceEnv.intake);
  for (const name of ['channels','contacts','inbox','understanding']) await wait(name,async () => (await rpc('brai.'+name+'.v1.status',{})).ready);
  await wait('intake',async () => (await rpc('brai.intake.v1.status',{})).temporal);
  await wait('history',() => rpc('brai.history.v1.query.list',{user_id:'fixture',limit:1}));
  await wait('artifacts',async () => {
    const m=await nc.request('brai.artifacts.v1.get',Buffer.from(JSON.stringify({artifactId:randomUUID()})));
    return Number(m.headers?.get('Nats-Service-Error-Code'))===404;
  });
  console.log(JSON.stringify({stage:'owners-ready',services:Object.keys(serviceEnv)}));
  const bridgeOptions = await natsOptions('hermes_bridge');
  const fileToken = join(dir,'file-token');
  const bridgeConfig=await data('bridge.json',{ natsUrl,natsOptionsFile:bridgeOptions,
    fileTokenFile:fileToken, fileListenHost:'127.0.0.1',fileListenPort:18191,
    requestTimeoutMs:3000,reconnectDelayMs:100,gateways:[{botId:routes[0].botId,credentialsRef:'fixture_bot',
      socket:stand?.gatewaySocket ?? '/run/intake-primary.sock',
      ingressUid:stand?.ingressUid ?? process.getuid(),bridgeGid:stand?.bridgeUid ?? process.getgid()}]});
  const bridgeArgs = ['services/hermes/intake/main.mjs'];
  const bridgeEnv = { HERMES_INTAKE_CONFIG:bridgeConfig };
  if (stand) {
    stage='owner-memory';
    await chown(dir, 0, stand.bridgeUid);
    await chmod(dir, 0o750);
    for (const path of [bridgeConfig, bridgeOptions, fileToken]) {
      await chown(path, 0, stand.bridgeUid);
      await chmod(path, 0o640);
    }
    await launch('hermes-bridge', '/usr/bin/setpriv', ['--reuid=' + stand.bridgeUid, '--regid=' + stand.bridgeUid,
      '--clear-groups', '--no-new-privs', process.execPath, ...bridgeArgs], bridgeEnv);
    const stateDirectory = join(dir, 'memory-worker');
    await mkdir(stateDirectory, { mode:0o700 });
    const memoryConfig = await data('memory.json', { stateDirectory, trustedOwner:true, resultSource:'memory',
      gatewaySocket:stand.memorySocket, nats:{ servers:[natsUrl], optionsFile:await natsOptions('hermes_memory') } });
    await launch('memory', process.execPath, ['services/hermes/identity/intake_memory.mjs'],
      { HERMES_INTAKE_MEMORY_CONFIG:memoryConfig });
    await wait('OWNER_MEMORY', async () => (await rpc(memoryStatus, {})).ready === true);
    console.log(JSON.stringify({stage:'primary-owners-ready',runId:stand.runId}));
    // The operator runs the gateway, personal workers and run.mjs in this namespace.
    // Its stdin lifetime ends after the driver emits an outcome or startup fails.
    process.stdin.resume();
    await Promise.race([new Promise(resolve => process.stdin.once('end', resolve)),
      ...children.filter(child => child.child.exitCode === null).map(async child => {
        await child.done;
        throw Error(child.name + '_EXITED');
      })]);
    return;
  }
  await launch('hermes-bridge',process.execPath,bridgeArgs,bridgeEnv);
  stage='poll';
  bot=await startTelegram(endpoints.botApiPort,routes);
  const sdk=env.PRIMARY_PTB_SOFTWARE;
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
  const photo = execFileSync('/usr/bin/ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-f','lavfi','-i',
    'color=c=blue:s=24x24','-frames:v','1','-threads','1','-f','mjpeg','pipe:1']);
  const photoIds = Array.from({length:11}, (_, i) => String(104+i));
  for (const id of photoIds) originalMedia.set(id,{kind:'photo',filename:'telegram.jpg',
    mimeType:'image/jpeg',bytes:photo,mediaGroupId:'synthetic-album'});
  const captions=['Synthetic first album caption','Synthetic late photo caption'];
  const batchSizes=[1,1,1,1,10,1];
  poll.child.stdin.write(JSON.stringify({routes,batchSizes,baseUrl:apiOrigin+'/bot',baseFileUrl:apiOrigin+'/file/bot'})+'\n');
  const events=[];
  const observedEvents=new Map();
  const observed=nc.subscribe('brai.intake.v1.ingress.telegram',{callback:(error,msg)=>{
    if(!error){const ev=msg.json();observedEvents.set(ev.eventId, ev);}
  }});
  await nc.flush();
  for(const [i,r] of routes.entries())bot.enqueue(r,100+i,'Synthetic owner '+randomUUID());
  bot.enqueue(routes[0],102,'Synthetic document',originalMedia.get('102'));
  bot.enqueue(routes[1],103,'Synthetic voice',originalMedia.get('103'));
  for(const [index,id] of photoIds.slice(0,10).entries())
    bot.enqueue(routes[0],Number(id),index===0 ? captions[0] : undefined,originalMedia.get(id));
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
  await Promise.race([wait('GATEWAY_FIRST_BATCHES',()=>events.length===batchSizes.length-1),pollFailed]);
  stage='inbox-outage';
  const registered=new Map(), album=events.find(ev=>ev.data.sourceRef.mediaGroupId);
  assert.ok(album);
  assert.equal(album.data.text,captions[0]);
  assert.equal(album.data.revision,1);
  assert.deepEqual(album.data.sourceRef.telegramMessageIds,photoIds.slice(0,10));
  const getPacket = (r, ev) => rpc('brai.intake.v1.get.'+r.reader,{source:ev.source,eventId:ev.eventId});
  for(const ev of events){
    const r=routes.find(x=>x.ownerId===ev.ownerId);
    const p=await wait('REGISTERED_DURING_INBOX_OUTAGE',async()=>{
      const value=await getPacket(r,ev);
      return value.contact && value.prepared && value;
    });
    assert.ok(!p.inboxRef && !Object.keys(p.jobs).length && p.state!=='completed');
    registered.set(ev.eventId,p.id);
    if(ev===album)assert.equal(p.prepared.attachments.length,10);
  }
  stage='late-album-during-worker-restart';
  worker.child.kill('SIGTERM');
  assert.equal(await worker.done,0);
  bot.enqueue(routes[0],Number(photoIds[10]),captions[1],originalMedia.get(photoIds[10]));
  await Promise.race([wait('GATEWAY_LATE_BATCH',()=>events.length===batchSizes.length),pollFailed]);
  observed.unsubscribe();
  const late=events.at(-1);
  assert.equal(late.data.text,captions[1]);
  assert.equal(late.data.materialId,album.data.materialId);
  assert.equal(late.data.revision,2);
  assert.deepEqual(late.data.sourceRef.telegramMessageIds,photoIds.slice(10));
  assert.equal(late.data.attachments.length,1);
  const lateRegistered=await wait('LATE_DURING_RESTART',()=>getPacket(routes[0],late));
  assert.ok(!lateRegistered.prepared && !lateRegistered.inboxRef && !Object.keys(lateRegistered.jobs).length);
  const firstWaiting=await getPacket(routes[0],album);
  assert.equal(firstWaiting.prepared.attachments.length,10);
  assert.ok(!firstWaiting.inboxRef && !Object.keys(firstWaiting.jobs).length);
  registered.set(late.eventId,lateRegistered.id);
  await launch('inbox-recovered',process.execPath,['services/inbox/dist/main.js'],serviceEnv.inbox);
  await launch('worker-recovered',process.execPath,['services/intake/dist/worker.js'],serviceEnv.intake);

  stage='owner-bound-inbox';
  const artifacts = new Set(), exactAlbum = new Map(), packets = new Map();
  for(const ev of events){
    const r=routes.find(x=>x.ownerId===ev.ownerId),other=routes.find(x=>x!==r);
    const fetchPacket=()=>getPacket(r,ev);
    const p=await wait('SAVED_INBOX',async()=>{const p=await fetchPacket();return p.inboxRef && p;});
    assert.equal(p.id,registered.get(ev.eventId));
    const q={ownerId:r.ownerId,messageId:p.inboxRef.messageId,revision:ev.data.revision};
    const {message}=await rpc('brai.inbox.v1.get.'+r.reader,q);
    assert.equal(message.text,ev.data.text);
    assert.equal(message.channel.destination.threadId,r.threadId);
    assert.equal(message.channel.destination.chatId,r.chatId);
    const inputIds=ev.data.sourceRef.telegramMessageIds.filter(id=>originalMedia.has(id));
    assert.equal(message.attachments.length,inputIds.length);
    assert.deepEqual(p.prepared.attachments,message.attachments);
    for(const [position,id] of inputIds.entries()){
      const media=originalMedia.get(id),attachment=message.attachments[position];
      assert.equal(attachment.position,position);
      assert.equal(attachment.filename,media.filename);
      assert.equal(attachment.mimeType,media.mimeType);
      assert.equal(attachment.caption,ev.data.attachments[position].caption??null);
      const artifact=await rpc('brai.artifacts.v1.get',{artifactId:attachment.artifactId});
      assert.equal(artifact.ownerId,r.ownerId);
      assert.equal(artifact.status,'ready');
      assert.equal(artifact.sha256,createHash('sha256').update(media.bytes).digest('hex'));
      assert.equal(artifact.sizeBytes,media.bytes.length);
      assert.equal(artifacts.has(artifact.requestId),false);
      artifacts.add(artifact.requestId);
    }
    assert.equal(message.contact.contactId,p.contact.contactId);
    assert.equal(message.channel.resolutionId,p.context.resolutionId);
    assert.equal(message.provenance.inputHash,p.inputHash);
    await assert.rejects(()=>rpc('brai.inbox.v1.get.'+other.reader,q),e=>['NOT_FOUND','FORBIDDEN'].includes(e.code));
    assert.notEqual(p.state,'completed');
    const submitted=await wait('UNDERSTANDING_JOB',async()=>{
      const packet=await fetchPacket();
      const jobs=Object.values(packet.jobs).filter(j=>j.kind==='understand');
      assert.ok(jobs.length<=1);
      return jobs[0]?.receipt;
    });
    assert.equal(submitted.provenance.inputHash,p.inputHash);
    assert.equal(submitted.provenance.revision,ev.data.revision);
    assert.equal(submitted.ownerId,r.ownerId);
    if(ev.data.sourceRef.mediaGroupId){
      exactAlbum.set(ev.data.revision,message);
      packets.set(ev.eventId,p);
    }
  }

  stage='album-read-and-replay';
  const first=exactAlbum.get(1),last=exactAlbum.get(2);
  assert.equal(first.messageId,last.messageId);
  assert.equal(first.attachments[0].caption,captions[0]);
  assert.ok(first.attachments.slice(1).every(item=>item.caption===null));
  assert.equal(last.attachments[0].caption,captions[1]);
  const albumRead={ownerId:routes[0].ownerId,messageId:first.messageId};
  const current=(await rpc('brai.inbox.v1.get.'+routes[0].reader,albumRead)).message;
  assert.deepEqual(current.attachments,[...first.attachments,...last.attachments].map((item,position)=>({...item,position})));
  assert.deepEqual(current.provenance,last.provenance);
  await assert.rejects(()=>rpc('brai.inbox.v1.get.'+routes[1].reader,albumRead),e=>['NOT_FOUND','FORBIDDEN'].includes(e.code));
  const {ownerId,botId,chatId,threadId}=routes[0];
  for(const telegramMessageId of photoIds){
    const telegram={botId,chatId,threadId,telegramMessageId};
    assert.equal((await rpc(subjects.lookup,{ownerId,telegram})).messageId,first.messageId);
    await assert.rejects(()=>rpc(subjects.lookup,{ownerId,telegram:{...telegram,threadId:routes[1].threadId}}),
      {code:'NOT_FOUND'});
  }

  const stream=nc.jetstream(), publish=ev=>stream.publish('brai.intake.v1.ingress.telegram',Buffer.from(JSON.stringify(ev)));
  for(const ev of [album,late])await publish(ev);
  const barrier=await publish({...late,data:{...late.data,text:'Deliberately conflicting test replay'}});
  await wait('REPLAY_CONSUMED',async()=>{
    const refusal=await rpc('brai.intake.v1.get.'+routes[0].reader,{source:'telegram',sequence:barrier.seq});
    return refusal.code==='EVENT_ID_CONFLICT';
  });
  for(const ev of [album,late]){
    const packet=await getPacket(routes[0],ev), before=packets.get(ev.eventId);
    assert.equal(packet.id,before.id);
    assert.equal(packet.workflowId,before.workflowId);
    assert.deepEqual(packet.inboxRef,before.inboxRef);
    assert.equal(Object.values(packet.jobs).filter(j=>j.kind==='understand').length,1);
  }
  const artifactLog=await readFile(children.find(child=>child.name==='artifacts').logPath,'utf8');
  const uploads=artifactLog.trim().split('\n').flatMap(line=>{
    try{const entry=JSON.parse(line);return entry.endpoint==='http.upload'?[entry]:[];}catch{return [];}
  });
  assert.ok(uploads.every(entry=>entry.result==='success'));
  assert.deepEqual(uploads.map(entry=>entry.requestId).sort(),[...artifacts].sort());
  await data('poll-finish','verified');
  await dispatcher;
  assert.equal(await poll.done,0);
  assert.deepEqual(bot.faults,[]);
  console.log(JSON.stringify({state:'verified-through-inbox',realPtb:true,authProfiles:2,topics:2,
    ingressBridgeUds:true,documentAndVoiceOriginalsVerified:true,inboxOutageRecovered:true,
    albumPhotos:11,workerRestarted:true,artifactUploads:uploads.length,understandingAccepted:true,nativeHermes:false,memory:false,telegramDelivery:false}));
}
try{await run();}
catch(error){
  console.error('Primary owner probe failed',stage,error.message);
  for (const child of children.filter(p=>(p.child.exitCode && p.child.exitCode!==0) || p.name==='poll' || p.name==='hermes-bridge')) {
    // Только журналы процессов, созданных на этом синтетическом стенде.
    const content=await readFile(child.logPath,'utf8');
    console.error(child.name,content.split('\n').slice(-12).join('\n')
      .replaceAll(secret,'[fixture-key]').replaceAll(natsPass,'[fixture-key]'));
  }
  process.exitCode=1;
}finally{
  await Promise.allSettled([bot?.close(),nc?.close(),temporal?.close(),auth?.end()]);
  // All children belong to this disposable PID namespace. Long-running workflows
  // are deliberately unfinished during the outage case. Stop dependencies last.
  for(const proc of children.reverse())if(proc.child.exitCode===null && proc.child.signalCode===null)proc.child.kill('SIGKILL');
  await Promise.allSettled(children.map(p=>p.done));
}
