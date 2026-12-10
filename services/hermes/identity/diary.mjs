// ABOUTME: Подключает личный Дневник к проверенному профилю Hermes в RELEASE.
// ABOUTME: Привязку читает сам контейнер Дневника. Учётные данные не покидают его.
import { stat } from 'node:fs/promises';
import { releaseDocker, inspectFields } from './transcription.mjs';

const container = 'brai-release-diary';
const maxReply = 4 * 1024 * 1024; // HTTP limit of the Diary service.
const schema = (properties, required = []) => ({type:'object', additionalProperties:false, properties, required});
const uuid = {type:'string', format:'uuid'};
const tools = [
 {name:'diary_list', description:'Покажи список записей собственного Дневника.', inputSchema:schema({offset:{type:'integer', minimum:0}})},
 {name:'diary_get', description:'Прочитай собственную запись Дневника по ID.', inputSchema:schema({id:uuid}, ['id'])},
 {name:'diary_create_text', description:'Сохрани запись в личный Дневник. Передай полный текст без пересказа. При повторе используй прежний requestId.', inputSchema:schema({requestId:uuid, text:{type:'string'}, title:{type:'string'}, eventDate:{type:['string','null']}}, ['requestId','text'])},
];

function validMount(mounts, destination, source, writable = false) {
 const item = mounts.find(mount => mount.Destination === destination);
 return item?.Type === 'bind' && item.Source === source && item.RW === writable;
}

function resolveContainer(raw, endpoint) {
 const [id,name,image,running,health,user,labels,entrypoint,command,mounts,networks,ports,readonly,pid] =
  raw.toString().trimEnd().split('\n').map(JSON.parse);
 const assets = mounts.find(m => m.Destination === '/run/diary-audio/runtime');
 if (!Number.isSafeInteger(pid) || pid <= 1 || !/^[a-f0-9]{64}$/.test(id) || name !== '/'+container || image !== endpoint.imageId || running !== true
     || health !== 'healthy' || user !== '1000:1000' || readonly !== true
     || labels?.['com.docker.compose.project'] !== container || labels?.['com.docker.compose.service'] !== 'diary'
     || JSON.stringify(entrypoint) !== '["/usr/local/bin/node"]' || JSON.stringify(command) !== '["src/main.mjs"]'
     || mounts.length !== 4 || !validMount(mounts, '/workspace', '/opt/brai-components/release/diary/'+endpoint.packageDigest)
     || !validMount(mounts, '/run/diary.json', '/etc/brai-release/personal-services/diary/runtime.json')
     || !validMount(mounts, '/audio', '/var/lib/brai-release/diary/audio-spool', true)
     || assets?.Type !== 'bind' || assets.RW !== false || !/^\/opt\/brai-shared\/diary-audio-runtime\/[a-f0-9]{64}$/.test(assets.Source)
     || Object.keys(networks).sort().join(',') !== 'brai_release_artifacts_internal,brai_release_database_private,brai_release_nats_private'
     || Object.keys(ports ?? {}).length) throw Error('DIARY_UNAVAILABLE');
 return {id,pid};
}

async function checkBindingMount(pid) {
 const [intended, mounted] = await Promise.all([
  stat('/etc/brai-release/personal-services/diary/runtime.json', {bigint:true}),
  stat('/proc/'+pid+'/root/run/diary.json', {bigint:true}),
 ]);
 if (!intended.isFile() || intended.uid !== 0n || intended.gid !== 1000n || intended.nlink !== 1n
     || (intended.mode & 0o777n) !== 0o640n || intended.dev !== mounted.dev || intended.ino !== mounted.ino)
  throw Error('DIARY_BINDING_CHANGED');
}

// This constant program runs as the usual Diary UID, over loopback. Only stdin carries request data.
async function insideDiary() {
 const {readFile} = await import('node:fs/promises');
 const parts = [];
 for await (const part of process.stdin) parts.push(part);
 const {userId,profileId,path,body,deadline} = JSON.parse(Buffer.concat(parts));
 const remaining = deadline - Date.now();
 if (remaining <= 0) throw Error('DEADLINE_EXCEEDED');
 const cfg = JSON.parse(await readFile('/run/diary.json','utf8'));
 const bindings = cfg.mcpBindings.filter(b => b.userId === userId && b.profileId === profileId);
 if (bindings.length !== 1 || cfg.mcpBindings.filter(b => b.token === bindings[0].token).length !== 1)
  throw Error('DIARY_BINDING_UNAVAILABLE');
 const response = await fetch('http://127.0.0.1:3012'+path, {
  method:body === undefined ? 'GET' : 'POST', redirect:'error', signal:AbortSignal.timeout(remaining),
  headers:{authorization:'Bearer '+bindings[0].token,'content-type':'application/json'},
  body:body === undefined ? undefined : JSON.stringify(body),
 });
 if (!response.ok) {
  process.stdout.write(JSON.stringify({error:response.status}));
  await response.body?.cancel();
  return;
 }
 const bytes = await response.arrayBuffer();
 if (bytes.byteLength > 4 * 1024 * 1024) throw Error('DIARY_RESULT_TOO_LARGE');
 if (body !== undefined) {
  const {entry} = JSON.parse(Buffer.from(bytes));
  process.stdout.write(JSON.stringify({entry:{id:entry.id,requestId:entry.requestId,state:entry.state,eventDate:entry.eventDate}}));
 } else {
  process.stdout.write(Buffer.from(bytes));
 }
}

function request(name, args) {
 const tool = tools.find(t => t.name === name);
 if (!tool || !args || typeof args !== 'object' || Array.isArray(args)
     || Object.keys(args).some(k => !Object.hasOwn(tool.inputSchema.properties,k))
     || tool.inputSchema.required.some(k => !Object.hasOwn(args,k))) throw Error('INVALID_ARGUMENT');
 if (name === 'diary_list') {
  const offset = args.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error('INVALID_ARGUMENT');
  return {path:'/v1/entries?offset='+offset};
 }
 if (name === 'diary_get') {
  if (typeof args.id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(args.id)) throw Error('INVALID_ARGUMENT');
  return {path:'/v1/entry/'+args.id.toLowerCase()};
 }
 return {path:'/v1/entries', body:args};
}

export function createOwnerDiary(profile, endpoint, docker = releaseDocker, verifyBinding = checkBindingMount) {
 if (endpoint?.enabled !== true || !Array.isArray(endpoint.owners)
     || !endpoint.owners.some(owner => owner.userId === profile.userId && owner.profileId === profile.profileId)) return null;
 if (!/^sha256:[0-9a-f]{64}$/.test(endpoint.imageId) || !/^[0-9a-f]{64}$/.test(endpoint.packageDigest)) throw Error('INVALID_DIARY_CONFIG');
 return {
  list:() => tools,
  async call(name,args,signal) {
   const deadline = Date.now() + 120_000; // Same request envelope as the personal worker MCP client.
   signal = AbortSignal.any([AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]);
   const input = JSON.stringify({userId:profile.userId,profileId:profile.profileId,deadline,...request(name,args)});
   if (Buffer.byteLength(input) > 2 * 1024 * 1024) throw Error('REQUEST_TOO_LARGE');
   let result;
   try {
    const raw = await docker(['inspect','--type','container','--format',inspectFields+'\n{{json .State.Pid}}',container],{signal,maxBuffer:65_536});
    const {id,pid} = resolveContainer(raw,endpoint);
    await verifyBinding(pid);
    const reply = await docker(['exec','-i','--user','1000:1000',id,'/usr/local/bin/node','--input-type=module','-e',
      'await ('+insideDiary.toString()+')().catch(()=>{process.exitCode=1;});'],{input,signal,maxBuffer:maxReply});
    await verifyBinding(pid);
    result = JSON.parse(reply);
   } catch { throw Error(name === 'diary_create_text' ? 'OUTCOME_UNKNOWN' : 'UPSTREAM_UNAVAILABLE'); }
   if (result.error) throw Error(({401:'FORBIDDEN',403:'FORBIDDEN',404:'NOT_FOUND',409:'CONFLICT',400:'INVALID_ARGUMENT'})[result.error] ?? 'DIARY_UNAVAILABLE');
   return result;
  },
 };
}
