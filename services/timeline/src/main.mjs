// ABOUTME: Запускает отдельный сервис с собственной PostgreSQL и живой проверкой Auth.
// ABOUTME: Наличие первоисточника проверяет сервис-владелец без передачи оригинала.
import {readFile,lstat} from 'node:fs/promises';
import {request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';
import pg from 'pg';
import {connect} from 'nats';
import {createTimeline} from './store.mjs';
import {timelineServer} from './http.mjs';
import {Fault,calendar} from './time.mjs';
const path=process.env.TIMELINE_CONFIG,meta=await lstat(path);
if(!meta.isFile()||meta.uid!==0||meta.nlink!==1||(meta.mode&0o027))throw Error('UNSAFE_CONFIG');
const cfg=JSON.parse(await readFile(path,'utf8'));
if(typeof cfg.cursorKey!=='string'||cfg.cursorKey.length<32||!Array.isArray(cfg.bindings)||new Set(cfg.bindings.map(b=>b.token)).size!==cfg.bindings.length)throw Error('INVALID_CONFIG');
for(const b of cfg.bindings){
  if(!['hermes','diary'].includes(b.client)||!b.owner||!b.profile||!b.timezone||typeof b.token!=='string'||b.token.length<32)throw Error('INVALID_BINDING');
  calendar(b.timezone);
}
const pool=new pg.Pool({connectionString:cfg.appDatabaseUrl}),nc=await connect(cfg.nats);
async function active(b){
  const response=await nc.request('brai.auth.v2.identity-get',Buffer.from(JSON.stringify({userId:b.owner})),{timeout:10000});
  if(response.headers?.has('Nats-Service-Error'))throw Error('AUTH_UNAVAILABLE');
  const u=JSON.parse(response.string()).user;
  if(!u||u.id!==b.owner||u.profileId!==b.profile||u.status!=='active'||!['user','admin','creator'].includes(u.role))throw new Fault('ACCESS_DENIED');
  return u;
}
async function profiles(){
  if(!cfg.profilesPath)return cfg;
  const meta=await lstat(cfg.profilesPath);
  if(!meta.isFile()||meta.uid!==0||meta.nlink!==1||(meta.mode&0o027))throw Error('UNSAFE_PROFILE_BINDINGS');
  return JSON.parse(await readFile(cfg.profilesPath,'utf8'));
}
async function sourceAccess(p,id,ref){
  const b=(await profiles()).sources.find(b=>b.owner===p.owner&&b.profile===p.profile&&b.source_id===id);
  if(!b)throw new Fault('SOURCE_UNAVAILABLE');
  const url=new URL('/internal/timeline-ref/'+encodeURIComponent(ref),b.origin);
  const headers={...(b.hostHeader?{host:b.hostHeader}:{}),authorization:'Bearer '+b.token,'x-brai-user-id':p.owner,'x-brai-profile-id':p.profile};
  let status;
  try{
    status=await new Promise((resolve,reject)=>{
      const request=url.protocol==='https:'?httpsRequest:httpRequest;
      const probe=request(url,{method:'HEAD',headers,...(b.socketPath?{socketPath:b.socketPath}:{}),signal:AbortSignal.timeout(10000)},response=>{
        response.resume();resolve(response.statusCode);
      });
      probe.once('error',reject);probe.end();
    });
  }catch{throw new Fault('SOURCE_UNAVAILABLE');}
  if(status===204)return true;
  if(status===404||status===403)return false;
  throw new Fault('SOURCE_UNAVAILABLE');
}
const health=()=>pool.query('SELECT id FROM timeline.sys_sources WHERE id IN (1,2)');
await health();
const server=timelineServer(cfg,{active,health,profiles,invoke:createTimeline(pool,{sourceAccess,cursorKey:cfg.cursorKey})});
server.listen(cfg.port,cfg.host);
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>server.close(async()=>{await pool.end();await nc.drain();}));
