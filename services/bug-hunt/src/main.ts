// ABOUTME: Принимает прежние локальные вызовы NATS и MCP.
// ABOUTME: Проверяет сессию на этой машине и вызывает центральный Bug Hunt.
import {readFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {connect,credsAuthenticator,type NatsConnection} from "nats";
import {config as loadConfig,type Config} from "./config.js";
import {Fault,failure,limits} from "./contracts.js";
import {createGate} from "./load.js";
import {codexPrincipal,natsPrincipal,type Wire} from "./identity.js";
import {startMcp} from "./mcp.js";
import {systemFailure,systemOperations} from "./system-contracts.js";
import {verificationOperations,verificationFailure} from "./verification-api.js";
import {transport,type Channel} from "./transport.js";
const statusCodes:Record<string,number>={INVALID_ARGUMENT:400,REQUEST_TOO_LARGE:413,RESULT_TOO_LARGE:413,UNAUTHENTICATED:401,FORBIDDEN:403,NOT_FOUND:404,IDEMPOTENCY_CONFLICT:409,REVISION_CONFLICT:409,BUSY:429,DATABASE_UNAVAILABLE:503,DEPENDENCY_UNAVAILABLE:503,DEADLINE_EXCEEDED:504,INTERNAL:500};
/** Подключает NATS только с явными runtime inputs; не загружает .env. */
export async function connectNats(cfg:Config):Promise<NatsConnection>{
 return connect({servers:cfg.nats.servers,user:cfg.nats.user,pass:cfg.nats.password,
  ...(cfg.nats.credsFile?{authenticator:credsAuthenticator(readFileSync(cfg.nats.credsFile))}:{}),
  inboxPrefix:cfg.nats.inboxPrefix,name:"brai_bug_hunt",timeout:3000,maxReconnectAttempts:-1});
}
/** Поднимает локальные адаптеры. Справка MCP доступна и без связи с Admin. */
export async function startRuntime(cfg=loadConfig()){
 const refresh=arguments.length===0;
 const gate=createGate();
 const nc=await connectNats(cfg);
 const services:Awaited<ReturnType<typeof nc.services.add>>[]=[];
 let mcp:Awaited<ReturnType<typeof startMcp>>|undefined;
 const stop=async()=>{
  gate.stop();
  await Promise.all([...services.map(s=>s.stop()),mcp?.close()]);
  await gate.drain();
  await nc.drain();
 };
 try{
  const wire:Wire=async(subject,input)=>{
   try{
    const response=await nc!.request(subject,Buffer.from(JSON.stringify(input)),{timeout:2000});
    if(response.headers?.has("Nats-Service-Error")||response.headers?.has("Nats-Service-Error-Code"))throw new Fault("DEPENDENCY_UNAVAILABLE");
    if(response.data.length>262144)throw new Fault("DEPENDENCY_UNAVAILABLE");
    return JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(response.data));
   }catch(error){if(error instanceof Fault)throw error;throw new Fault("DEPENDENCY_UNAVAILABLE");}
  };
  const call=transport(cfg,wire);
  const counters:Record<string,number>={accepted:0,replayed:0,IDEMPOTENCY_CONFLICT:0,FORBIDDEN:0,BUSY:0,DATABASE_UNAVAILABLE:0};
  const stats=()=>({...counters,BUSY:counters.BUSY+gate.metrics.busy,DEADLINE_EXCEEDED:gate.metrics.deadlineExceeded});
  const register=async(version:string)=>{
   const name="brai_bug_hunt"+(version==="1"?"":"_v"+version);
   const svc=await nc.services.add({name,version:version+".0.0",queue:name,statsHandler:async()=>stats()});
   services.push(svc);
   return (channel:Channel,operations:readonly string[])=>{
    for(const op of operations){
     const nested=channel==="verification"||channel==="processing";
     const internal=channel==="processing"||op==="status"||op==="pause";
     const mutation=["report","review","membership-update","proposal-resolve","classification-override","run-request","cancel","pause","retry","activate-generation"].includes(op);
     const subject="brai.bug_hunt.v"+version+"."+(nested?channel+".":"")+(channel==="verification"?op.replaceAll("-","."):op);
     svc.addEndpoint((channel==="processing"?"processing_":"")+op.replaceAll("-","_"),{subject,queue:name,handler:(err,msg)=>{
      if(err)return;
      void gate.run(async ctx=>{
       if(msg.data.length>limits.requestBytes+(channel==="processing"?0:4096))throw new Fault("REQUEST_TOO_LARGE");
       let body;
       try{body=JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(msg.data));}catch{throw new Fault("INVALID_ARGUMENT");}
       if(!body||typeof body!=="object"||Array.isArray(body))throw new Fault("INVALID_ARGUMENT");
       if(!internal&&(Object.keys(body).length!==2||!("context" in body)||!("input" in body)))throw new Fault("INVALID_ARGUMENT");
       const p=internal?null:await natsPrincipal(wire,body.context);
       const value=await call(channel,op,p,internal?body:body.input,ctx);
       if(channel==="v1"&&op==="status")return {...value,nats_ready:!nc.isClosed(),counters:stats()};
       if(op==="report")counters[value.replayed?"replayed":"accepted"]++;
       return value;
      },mutation).then(value=>msg.respond(Buffer.from(JSON.stringify(value))),error=>{
       const dto=(channel==="verification"?verificationFailure:version==="2"?systemFailure:failure)(error,mutation);
       counters[dto.code]=(counters[dto.code]??0)+1;
       const status=statusCodes[dto.code]??({CURSOR_STALE:409,INDEX_NOT_READY:503,PROCESSING_PENDING:503} as Record<string,number>)[dto.code]??(version==="3"?400:500);
       msg.respondError(status,dto.code,Buffer.from(JSON.stringify(dto)));
      });
     }});
    }
   };
  };
  (await register("1"))("v1",["report","get","list","operator-list","review","status"]);
  const v2=await register("2");
  v2("v2",systemOperations);
  v2("processing",["status","pause","retry","activate-generation"]);
  (await register("3"))("verification",[...verificationOperations,"status","pause"]);
  mcp=await startMcp(cfg.mcp,gate,authorization=>codexPrincipal(wire,cfg.mcp.principalsFile,authorization),
   (...args)=>call("v1",...args),(...args)=>call("v2",...args),(...args)=>call("verification",...args),
   (...args)=>call("investigation",...args),()=>{
    try{return (refresh?loadConfig():cfg).mcp.installationInvestigatorSha256;}catch{return undefined;}
   });
  return {nc,mcp,counters,stop};
 }catch(error){await stop();throw error;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 try{const runtime=await startRuntime();console.log(JSON.stringify({service:"bug-hunt",outcome:"ready"}));
  const stop=()=>void runtime.stop().then(()=>process.exit(0));
  process.once("SIGTERM",stop);process.once("SIGINT",stop);
 }catch{console.error(JSON.stringify({service:"bug-hunt",code:"STARTUP_FAILED"}));process.exitCode=1;}
}
