// ABOUTME: Проверяет штатный API или живого Temporal worker этой установки.
// ABOUTME: Не запускает workflow, миграции или операции в тестовых службах.
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { Connection } from '@temporalio/client';
import { loadConfig } from './config.js';
import { checkBroker, connectBroker } from './nats.js';
import { createStore } from './storage.js';

function processStart(pid: number): string | undefined {
 const stat=readFileSync(`/proc/${pid}/stat`,'utf8');
 const fields=stat.slice(stat.lastIndexOf(')')+2).split(' ');
 return ['Z','X'].includes(fields[0]) ? undefined : fields[19];
}

/** Делает предыдущий poller с переиспользованным PID отличимым от текущего процесса. */
export function workerIdentity(): string {
 const start=processStart(process.pid);
 if(!start) throw Error('WORKER_IDENTITY_UNAVAILABLE');
 return `service_intake_worker/${hostname()}/${process.pid}/${start}`;
}

function livePoller(identity: string): boolean {
 const prefix=`service_intake_worker/${hostname()}/`;
 if(!identity.startsWith(prefix)) return false;
 const match=/^([1-9][0-9]*)\/([0-9]+)$/.exec(identity.slice(prefix.length));
 if(!match) return false;
 try {
  const pid=Number(match[1]);
  const argv=readFileSync(`/proc/${pid}/cmdline`,'utf8').split('\0');
  return !!argv[1] && /(?:^|\/)dist\/worker\.js$/.test(argv[1]) && processStart(pid)===match[2];
 } catch {return false;}
}

async function verify(mode: string): Promise<void> {
 if(!['api','worker'].includes(mode)) throw Error('INTAKE_HEALTH_MODE_INVALID');
 const cfg=loadConfig();
 const nc=await connectBroker(cfg);
 try {
  if(mode==='api') {
   const reply=await nc.request('brai.intake.v1.status',Buffer.from('{}'),{timeout:1000});
   if(reply.headers?.get('Nats-Service-Error-Code')) throw Error('INTAKE_API_NOT_READY');
   const status=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(reply.data));
   if(status.jetstream!==true || status.temporal!==true) throw Error('INTAKE_API_NOT_READY');
   return;
  }
  const pool=new Pool({application_name:'service_intake_health',connectionString:cfg.databaseUrl,connectionTimeoutMillis:5000,statement_timeout:15000});
  const connection=Connection.lazy({address:cfg.temporalAddress});
  try {
   await createStore(pool).ready();
   await checkBroker(nc);
   const results=await connection.withDeadline(Date.now()+1000,()=>Promise.all(([1,2] as const).map(taskQueueType=>
    connection.workflowService.describeTaskQueue({namespace:cfg.temporalNamespace,taskQueue:{name:cfg.taskQueue},taskQueueType})
   )));
   const activities=new Set((results[1].pollers??[]).flatMap(p=>p.identity?[p.identity]:[]));
   if(!(results[0].pollers??[]).some(p=>p.identity && activities.has(p.identity) && livePoller(p.identity))) throw Error('INTAKE_WORKER_NOT_POLLING');
  } finally {await Promise.all([pool.end(),connection.close()]);}
 } finally {await nc.close();}
}

if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
 try {await verify(process.argv[2]??'api');}
 catch {console.error('INTAKE_NOT_READY');process.exitCode=1;}
}
