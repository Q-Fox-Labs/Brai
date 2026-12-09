// ABOUTME: Проверяет NATS Services и SQL readiness запущенного экземпляра.
// ABOUTME: Использует рабочую NATS identity и выводит только код ошибки.
import {readFileSync} from 'node:fs';
import {hostname} from 'node:os';
import {connect} from 'nats';
import {loadConfig} from './config.js';
import {validate} from './contracts.js';
import {serviceName,serviceVersion,statusSubject,statusInstanceHeader} from './nats.js';

async function checkHealth(){
 const cfg=loadConfig();
 const nc=await connect({
  ...JSON.parse(readFileSync(cfg.natsOptionsFile,'utf8')),
  servers:cfg.natsUrl,name:serviceName+'_health',reconnect:false,maxReconnectAttempts:0,timeout:5000,
 });
 try{
  const timeout={timeout:5000};
  const [ping,status]=await Promise.all([
   nc.request('$SRV.PING.'+serviceName,undefined,timeout),
   nc.request(statusSubject,Buffer.from('{}'),timeout),
  ]);
  const instance=ping.json<{type:string;name:string;version:string;id:string;metadata?:{runtimeHost?:string}}>();
  const state=status.json<{ready:boolean;database:boolean;configuration:boolean}>();
  if(ping.headers?.has('Nats-Service-Error-Code')||status.headers?.has('Nats-Service-Error-Code')||
     instance.type!=='io.nats.micro.v1.ping_response'||instance.name!==serviceName||
     instance.version!==serviceVersion||typeof instance.id!=='string'||!/^[a-z0-9]+$/i.test(instance.id)||
     instance.metadata?.runtimeHost!==hostname()||status.headers?.get(statusInstanceHeader)!==instance.id||
     !validate('statusResponse',state)||!state.ready||!state.database||!state.configuration){
   throw Error('CHANNELS_NOT_READY');
  }
 }finally{await nc.close();}
}

checkHealth().catch(()=>{console.error('CHANNELS_NOT_READY');process.exitCode=1;});
