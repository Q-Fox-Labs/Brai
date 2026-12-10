// ABOUTME: Предоставляет закрытый owner-bound MCP по Streamable HTTP.
// ABOUTME: Ограничивает тело и сессии; не принимает владельца от клиента.
import { createServer } from "node:http";
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID,timingSafeEqual } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema,ListToolsRequestSchema,type Tool } from "@modelcontextprotocol/sdk/types.js";
import { agentInstructions,toolDefinitions,invoke } from "./api.js";
import {automaticContext} from './exchange.js';
import { DialoguesFault,limits } from "./domain.js";
import type { createStore } from "./store.js";
type Session={server:Server;transport:StreamableHTTPServerTransport;touched:number};
export type McpConfig={host:string;port:number;owner:string;hosts:string[];origins:string[];token:string;hold?:{active:()=>boolean;token:string};personal?:{
  userId:string;profileId:string;authorize:()=>Promise<void>;operatorToken?:string;
  suggestTopic?:(input:unknown,signal:AbortSignal)=>Promise<{title:string;icon:number|null}>;
}};
/** Запускает MCP; тесты могут использовать временный port=0. */
export async function startMcp(store:ReturnType<typeof createStore>,cfg:McpConfig,log:(entry:Record<string,unknown>)=>void=entry=>console.error(JSON.stringify(entry))) {
  if(!["127.0.0.1","::1","0.0.0.0"].includes(cfg.host)||!cfg.owner||!cfg.hosts.length||!cfg.origins.length||!/^[A-Za-z0-9_-]{32,128}$/.test(cfg.token))throw new Error("INVALID_MCP_CONFIG");
  if(cfg.personal&&(!cfg.personal.userId||!cfg.personal.profileId||typeof cfg.personal.authorize!=='function'))throw new Error('INVALID_PERSONAL_BINDING');
  if(cfg.personal?.operatorToken!==undefined&&(!/^[A-Za-z0-9_-]{32,128}$/.test(cfg.personal.operatorToken)||cfg.personal.operatorToken===cfg.token))throw new Error('INVALID_OPERATOR_TOKEN');
  if(cfg.hold&&(!cfg.personal||cfg.host!=='127.0.0.1'||!/^[A-Za-z0-9_-]{32,128}$/.test(cfg.hold.token)))
    throw new Error('INVALID_RELEASE_HOLD');
  const sessions=new Map<string,Session>(),pending=new Set<Session>();
  const safeId=(v:unknown)=>typeof v==='string'&&/^[A-Za-z0-9_.:/-]{1,256}$/.test(v)?v:undefined;
  const httpDelivery=new AsyncLocalStorage<{closed:boolean;finish?:()=>void;cancel?:()=>void}>();
  const deliveries=new Map<string,Promise<void>>();
  function rejected(name:string,raw:any,diagnostic:Record<string,any>,started:number){
    const action=['input','update','finish','poll','page','read','history','snapshot','import','summary','repair','topic_get','dialogue_get','read_many','search','topic_move'].includes(raw?.action)?raw.action:undefined;
    const probe=cfg.hold?.active()&&action==='snapshot'&&typeof raw?.arguments?.request_id==='string'
      &&raw.arguments.dialogue_id==='release-probe-'+raw.arguments.request_id;
    try{log({service:'dialogues',event:'request_rejected',tool:['dialogues_exchange','dialogues_context_ack'].includes(name)?name:'unknown',
      action,request_id:safeId(raw?.arguments?.request_id??raw?.request_id),code:diagnostic.code,
      field:diagnostic.unknown_property?(diagnostic.parent_field?diagnostic.parent_field+'.':'')+'<unknown>':diagnostic.field,applied:diagnostic.applied,duration_ms:Date.now()-started,
      ...(probe?{operator_probe:true}:{})});}catch{/* Журнал не меняет исход операции. */}
  }
  async function make():Promise<Session> {
    const server=new Server({name:"brai-dialogues",version:"0.2.0"},{capabilities:{tools:{listChanged:false}},instructions:agentInstructions});
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:randomUUID,enableJsonResponse:true,enableDnsRebindingProtection:true,allowedHosts:cfg.hosts,allowedOrigins:cfg.origins});
    const s={server,transport,touched:Date.now()};pending.add(s);
    transport.onclose=()=>{if(transport.sessionId)sessions.delete(transport.sessionId);pending.delete(s);};
    server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:toolDefinitions as Tool[]}));
    server.setRequestHandler(CallToolRequestSchema,async req=>{
      const started=Date.now();
      try {
        await cfg.personal?.authorize();
        const raw=req.params.arguments as any;
        const response=httpDelivery.getStore();
        const thread=req.params.name==='dialogues_exchange'&&automaticContext(raw?.action,raw?.context)
          ?safeId(raw.arguments?.dialogue_id??raw.arguments?.dialogue?.id):undefined;
        const clientDelivery=req.params._meta?.brai_dialogues_delivery;
        const clientConfirms=clientDelivery==='start'||typeof clientDelivery==='string'&&/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/.test(clientDelivery);
        let confirm:(()=>Promise<unknown>)|undefined;
        let deliveredId:string|undefined;
        let deliver=false;
        if(thread&&response){
          const previous=deliveries.get(thread);
          let done!:()=>void;
          const complete=new Promise<void>(resolve=>{done=resolve;});
          const ordered=Promise.resolve(previous).then(()=>complete);
          deliveries.set(thread,ordered);
          const release=()=>{done();if(deliveries.get(thread)===ordered)deliveries.delete(thread);};
          response.finish=()=>{
            if(!deliver||!confirm||clientConfirms){release();return;}
            void confirm().catch(()=>{
              try{log({service:'dialogues',event:'context_confirmation_failed',request_id:safeId(raw.arguments?.request_id)});}catch{/* Следующий вызов повторно получит дельту. */}
            }).finally(release);
          };
          response.cancel=()=>{void Promise.resolve(previous).then(release);};
          await previous;
          if(response.closed){release();throw new DialoguesFault('CANCELLED');}
          if(clientConfirms&&clientDelivery!=='start')await store.confirmThread(cfg.owner,thread,clientDelivery);
        }
        const result=await invoke(store,cfg.owner,req.params.name,raw??{},thread&&response?(commit,id)=>{confirm=commit;deliveredId=id;}:undefined);
        if(result.context_error&&result.context_error.code!=='CONTEXT_DEFERRED'){
          try{log({service:'dialogues',event:'context_delivery_failed',action:raw?.action,
            request_id:safeId(raw?.arguments?.request_id),code:result.context_error.code,
            input_saved:raw?.action==='input',duration_ms:Date.now()-started});}catch{/* Запись уже завершена. */}
        }
        // AIDEV-NOTE: Поздний отказ может следовать за commit: исход не объявляется неприменённым.
        await cfg.personal?.authorize();
        if(Buffer.byteLength(JSON.stringify(result))>(typeof result.context==='string'?limits.requestBytes:limits.responseBytes))throw new DialoguesFault("RESPONSE_TOO_LARGE");
        if(result.status==='rejected')rejected(req.params.name,req.params.arguments,{code:result.code,applied:false},started);
        deliver=true;
        return {content:[],structuredContent:result,...(clientConfirms&&deliveredId?{_meta:{brai_dialogues_delivery:deliveredId}}:{})};
      } catch(error) {
        const code=error instanceof DialoguesFault?error.code:"INTERNAL";
        const next_action=code==="VERSION_CONFLICT"?"Прочитайте текущий ход и повторите с новой версией и request_id":code==="PENDING_RESULTS"?"Завершите ожидающие результаты или укажите честное основание невыполнения":code==="LEGACY_TURN_OPEN"?"Для восстановления прежнего хода проверьте историю и сохраните подтверждённый финал через exchange import; затем повторите ввод":code==="FINAL_RECONCILIATION_REQUIRED"?"Сверьте фактический финал клиента и восстановите статус":code==="INVALID_ARGUMENT"?"Исправьте field по expected и allowed; сразу повторите ту же операцию с новым request_id, сохранив ID сообщения и исходный текст. До исправленного повтора не вызывайте read или poll":"Проверьте данные и состояние перед повтором";
        const outcomeUnknown=code==="INTERNAL"||code==="RESPONSE_TOO_LARGE";
        const diagnostic={code,...(outcomeUnknown?{next_action:"Исход операции неизвестен: сначала проверьте состояние и исходный ID"}:{applied:false,next_action}),...(error instanceof DialoguesFault?error.details:{})};
        const request_id=safeId((req.params.arguments as any)?.arguments?.request_id??(req.params.arguments as any)?.request_id);
        rejected(req.params.name,req.params.arguments,diagnostic,started);
        let text=JSON.stringify({...diagnostic,request_id});
        if(Buffer.byteLength(text)>16_384)text=JSON.stringify({code,...(outcomeUnknown?{}:{applied:false}),next_action:"Диагностика сокращена; прочитайте состояние и исправьте аргументы",diagnostic_truncated:true});
        return {isError:true,content:[{type:"text",text}]};
      }
    });
    await server.connect(transport);return s;
  }
  const http=createServer(async(req,res)=>{
    try {
      if(req.url==="/health"&&req.method==="GET"){res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify({ready:true,tools:toolDefinitions.map(tool=>tool.name)}));return;}
      const suggest=req.url==="/telegram-topic-suggestion"&&req.method==="POST"?cfg.personal?.suggestTopic:undefined;
      const timelineRef=cfg.personal && req.method==='HEAD' && /^\/internal\/timeline-ref\/(D[1-9]\d{0,17})$/.exec(req.url??'');
      if(req.url!=="/mcp"&&!suggest&&!timelineRef){res.writeHead(404).end();return;}
      const supplied=Buffer.from(req.headers.authorization??"");
      const matches=(token:string)=>{const expected=Buffer.from("Bearer "+token);return supplied.length===expected.length&&timingSafeEqual(supplied,expected);};
      const operator=!suggest&&cfg.personal?.operatorToken!==undefined&&matches(cfg.personal.operatorToken);
      if(!matches(cfg.token)&&!operator){res.writeHead(401).end();return;}
      if(suggest&&(!cfg.hosts.includes(req.headers.host??'')||req.headers.origin&&!cfg.origins.includes(req.headers.origin))){
        res.writeHead(403).end();return;
      }
      if(cfg.hold?.active()){
        const expected=Buffer.from(cfg.hold.token);
        const header=req.headers['x-brai-release-probe'];
        const probe=Buffer.from(typeof header==='string'?header:'');
        if(probe.length!==expected.length||!timingSafeEqual(probe,expected)){res.writeHead(503).end();return;}
      }
      if(cfg.personal){
        if(!operator&&(req.headers['x-brai-user-id']!==cfg.personal.userId||req.headers['x-brai-profile-id']!==cfg.personal.profileId)){res.writeHead(403).end();return;}
        try{await cfg.personal.authorize();}catch(error){res.writeHead(error instanceof Error&&error.message==='PERSONAL_AUTH_UNAVAILABLE'?503:403).end();return;}
      }
      if(timelineRef){
        if(operator||!cfg.hosts.includes(req.headers.host??'')){res.writeHead(403).end();return;}
        res.writeHead(await store.hasTimelineRef(cfg.owner,timelineRef[1])?204:404,{'cache-control':'no-store'}).end();return;
      }
      let body:unknown;
      if(req.method==="POST") {
        const chunks:Buffer[]=[];let size=0;
        for await(const chunk of req){const b=Buffer.from(chunk);size+=b.length;if(size>limits.requestBytes){res.writeHead(413).end();return;}chunks.push(b);}
        try {body=JSON.parse(Buffer.concat(chunks).toString("utf8"));}
        catch {res.writeHead(400).end();return;}
      }
      if(suggest){
        const controller=new AbortController();
        res.once('close',()=>controller.abort());
        const result=await suggest(body,controller.signal);
        await cfg.personal!.authorize();
        if(!controller.signal.aborted)res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify(result));
        return;
      }
      const sid=typeof req.headers["mcp-session-id"]==="string"?req.headers["mcp-session-id"]:undefined;
      let s=sid?sessions.get(sid):undefined;
      if(sid&&!s){res.writeHead(404).end();return;}
      if(!s&&req.method==="POST") {
        if(sessions.size+pending.size>=32){res.writeHead(503).end();return;}
        s=await make();
        try {await s.transport.handleRequest(req,res,body);}
        finally {pending.delete(s);if(s.transport.sessionId)sessions.set(s.transport.sessionId,s);else await s.transport.close();}
        return;
      }
      if(!s){res.writeHead(404).end();return;}
      s.touched=Date.now();
      const delivery:{closed:boolean;finish?:()=>void;cancel?:()=>void}={closed:false};
      res.once('finish',()=>{if(res.statusCode===200)delivery.finish?.();else delivery.cancel?.();});
      res.once('close',()=>{delivery.closed=true;if(!res.writableFinished)delivery.cancel?.();});
      await httpDelivery.run(delivery,()=>s!.transport.handleRequest(req,res,body));
    } catch {if(!res.headersSent)res.writeHead(500);res.end();}
  });
  await new Promise<void>((resolve,reject)=>{http.once("error",reject);http.listen(cfg.port,cfg.host,resolve);});
  const address=http.address();if(!address||typeof address==="string")throw new Error("MCP_LISTENER_FAILED");
  const sweep=setInterval(()=>{for(const s of sessions.values())if(Date.now()-s.touched>900_000)void s.server.close();},60_000);sweep.unref();
  return {url:"http://"+(cfg.host==="::1"?"[::1]":cfg.host)+":"+address.port+"/mcp",async close(){clearInterval(sweep);await Promise.allSettled([...sessions.values(),...pending].map(s=>s.server.close()));http.closeAllConnections();await new Promise<void>(r=>http.close(()=>r()));}};
}
