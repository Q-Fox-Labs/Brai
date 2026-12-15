// ABOUTME: Предоставляет справку и пользовательские инструменты через stateless Streamable HTTP.
// ABOUTME: Аутентификация выполняется заново для каждого запроса; review модели не предоставляется.
import {createServer} from "node:http";
import {createHash,timingSafeEqual} from "node:crypto";
import {readFileSync} from "node:fs";
import {Server} from "@modelcontextprotocol/sdk/server/index.js";
import {StreamableHTTPServerTransport} from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {CallToolRequestSchema,ListToolsRequestSchema} from "@modelcontextprotocol/sdk/types.js";
import {Fault,failure,limits,schemas,type Operation,type Principal} from "./contracts.js";
import {systemSchemas,systemFailure,type SystemOperation} from "./system-contracts.js";
import type {Config} from "./config.js";
import type {WorkContext,createGate} from "./load.js";

import {verificationTools,verificationFailure,type VerificationOperation} from "./verification-api.js";
import {investigationSchemas} from "./investigation-contract.js";

const agentGuide=JSON.parse(readFileSync(new URL("../contracts/agent-guide.json",import.meta.url),"utf8"));
export const agentInstructions:string=agentGuide.reminder;
export const toolDefinitions=[
 {name:"bug_hunt_help",description:"Как зарегистрировать наблюдение: правила и пример.",inputSchema:agentGuide.inputSchema,annotations:{readOnlyHint:true,idempotentHint:true}},
 {name:"bug_hunt_report",description:"Зарегистрировать наблюдение о сбое и получить применимый известный итог. Сначала прочитай bug_hunt_help.",inputSchema:schemas.report},
 {name:"bug_hunt_get",description:"Прочитать карточку, итог расследования и страницу ручных решений. Чужая и отсутствующая карточки неразличимы.",inputSchema:schemas.get},
 {name:"bug_hunt_list",description:"Прочитать свою страницу наблюдений с фиксированными фильтрами.",inputSchema:schemas.list},
];
export const systemToolDefinitions=[
 {name:"bug_hunt_search",description:"Найти наблюдения по тексту и кодам; ответ сообщает покрытие индекса.",inputSchema:systemSchemas.search},
 {name:"bug_hunt_similar",description:"Прочитать похожие наблюдения по сохранённым Gemma embeddings. Сходство не подтверждает баг.",inputSchema:systemSchemas.similar},
 {name:"bug_hunt_enrichment",description:"Прочитать группы, предварительные метки и состояния обработки своей карточки.",inputSchema:systemSchemas.enrichment},
 {name:"bug_hunt_groups_list",description:"Прочитать страницу своих групп одинаковых проявлений.",inputSchema:systemSchemas["groups-list"]},
 {name:"bug_hunt_groups_get",description:"Прочитать ограниченную страницу участников своей группы.",inputSchema:systemSchemas["groups-get"]},
].map(tool=>({...tool,annotations:{readOnlyHint:true,idempotentHint:true}}));
type SystemExecute=(op:SystemOperation,p:Principal,input:unknown,ctx:WorkContext)=>Promise<unknown>;
type Investigate = (op: keyof typeof investigationSchemas,p:Principal,input:unknown,ctx:WorkContext)=>Promise<unknown>;
const installationInvestigationTools = [
 {name:"bug_hunt_investigation_cycle",operation:"cycle",description:"Записать сводку полного прохода по очереди установки."},
 {name:"bug_hunt_investigation_corrections",operation:"corrections",description:"Зафиксировать явные уточнения первоначальных заявок от того же источника."},
 {name:"bug_hunt_investigation_link",operation:"link",description:"Связать перечисленные подтверждённые заключения одной проверенной причины."},
 {name:"bug_hunt_investigation_dispatch",operation:"dispatch",description:"Записать начало внешней операции расследования."},
 {name:"bug_hunt_investigation_recover",operation:"recover",description:"Закрыть незавершённые попытки прежнего цикла под блокировкой обработчика."},
 {name:"bug_hunt_investigation_list",operation:"list",description:"Прочитать страницу технической очереди среды."},
 {name:"bug_hunt_investigation_card",operation:"card",description:"Прочитать состояние и технические признаки карточки очереди."},
] as const;
const investigationTools = [
 {name:"bug_hunt_investigation_claim",operation:"claim",description:"Взять указанную или следующую собственную карточку на диагностику только чтением."},
 {name:"bug_hunt_investigation_complete",operation:"complete",description:"Сохранить итог выданного задания и отметить карточку обработанной."},
 {name:"bug_hunt_investigation_fail",operation:"fail",description:"Зафиксировать сбой выданного задания без вывода о проблеме."},
] as const;
type VerificationExecute=(op:VerificationOperation,p:Principal,input:unknown,ctx:WorkContext)=>Promise<unknown>;
type Execute=(op:Operation,p:Principal,input:unknown,ctx:WorkContext)=>Promise<unknown>;
/** Запускает stateless listener с закрытой проверкой credential и ограниченными ресурсами. */
export async function startMcp(config:Config["mcp"],gate:ReturnType<typeof createGate>,authenticate:(authorization:string|undefined)=>Promise<Principal>,execute:Execute,executeSystem?:SystemExecute,executeVerification?:VerificationExecute,investigate?:Investigate,
 readInvestigatorDigest=()=>config.installationInvestigatorSha256){
 const baseDefinitions=[...toolDefinitions,...(executeSystem?systemToolDefinitions:[]),...(executeVerification?verificationTools.map(({operation,...tool})=>tool):[])];
 let connections=0;
 const http=createServer(async(req,res)=>{
  if(req.url!=="/mcp"||req.method!=="POST"){res.writeHead(req.url==="/mcp"?405:404).end();return;}
  if(connections>=config.maxConnections){res.writeHead(503).end();return;}
  connections++;
  let server:Server|undefined;
  let transport:StreamableHTTPServerTransport|undefined;
  const finish=()=>{connections--;void transport?.close().catch(()=>{});void server?.close().catch(()=>{});};
  res.once("close",finish);
  try{
   await gate.run(async ctx=>{
    const authorization=req.headers.authorization;
    const digest=readInvestigatorDigest();
    const isInvestigator=!!digest && /^[a-f0-9]{64}$/.test(digest) && authorization?.startsWith("Bearer ") &&
     authorization.length<=512 && timingSafeEqual(createHash("sha256").update(authorization.slice(7)).digest(),Buffer.from(digest,"hex"));
    const p:Principal=isInvestigator ?
     {ownerId:"",actorId:"service:bug-hunt-investigator",source:"codex",reviewer:false,installationInvestigator:true} :
     await authenticate(authorization);
    const diagnosticTools=!investigate ? [] : p.installationInvestigator
     ? [...installationInvestigationTools,...investigationTools]
     : config.investigators?.includes(p.actorId) ? investigationTools : [];
    const publicTools=p.installationInvestigator ? [] : baseDefinitions;
    const definitions=[...publicTools,...diagnosticTools.map(({operation,...tool})=>({...tool,inputSchema:investigationSchemas[operation]}))];
    const declared=Number(req.headers["content-length"]??0);
    if(declared>limits.requestBytes+4096)throw new Fault("REQUEST_TOO_LARGE");
    const chunks:Buffer[]=[];let size=0;
    const readTimer=setTimeout(()=>req.destroy(),Math.max(1,ctx.deadlineAt-Date.now()));
    try{for await(const chunk of req){size+=chunk.length;if(size>limits.requestBytes+4096)throw new Fault("REQUEST_TOO_LARGE");chunks.push(chunk);}}finally{clearTimeout(readTimer);}
    let body;try{body=JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(Buffer.concat(chunks)));}catch{throw new Fault("INVALID_ARGUMENT");}
    if(!body||typeof body!=="object"||Array.isArray(body))throw new Fault("INVALID_ARGUMENT");
    server=new Server({name:"brai-bug-hunt",version:"1.0.0"},{capabilities:{tools:{}},instructions:agentInstructions});
    transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true,enableDnsRebindingProtection:true,allowedHosts:config.allowedHosts,allowedOrigins:config.allowedOrigins});
    server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:definitions}));
    server.setRequestHandler(CallToolRequestSchema,async request=>{
     const found=definitions.find(t=>t.name===request.params.name);
     if(!found)return {isError:true,content:[{type:"text",text:JSON.stringify(failure(new Fault("FORBIDDEN")))}]};
     if(found.name==="bug_hunt_help"){
      if(Object.keys(request.params.arguments??{}).length)return {isError:true,content:[{type:"text",text:JSON.stringify(failure(new Fault("INVALID_ARGUMENT")))}]};
      return {content:[{type:"text",text:agentGuide.help}]};
     }
     const op=found.name.slice("bug_hunt_".length) as Operation;
     try {
      const systemOp=found.name.slice("bug_hunt_".length).replaceAll("_","-") as SystemOperation;
      const verification=verificationTools.find(tool=>tool.name===found.name);
      const diagnostic=diagnosticTools.find(tool=>tool.name===found.name);
      const value=diagnostic&&investigate?await investigate(diagnostic.operation,p,request.params.arguments??{},ctx):verification&&executeVerification?await executeVerification(verification.operation,p,request.params.arguments??{},ctx):systemToolDefinitions.some(tool=>tool.name===found.name)&&executeSystem
       ?await executeSystem(systemOp,p,request.params.arguments??{},ctx)
       :await execute(op,p,request.params.arguments??{},ctx);
      const result={content:[],structuredContent:value as Record<string,unknown>};
      if(Buffer.byteLength(JSON.stringify({jsonrpc:"2.0",id:body.id,result}))>limits.responseBytes)throw new Fault("RESULT_TOO_LARGE");
      return result;
     }catch(error){return {isError:true,content:[{type:"text",text:JSON.stringify(verificationTools.some(tool=>tool.name===found.name)?verificationFailure(error,found.name==="bug_hunt_verification_run"):systemToolDefinitions.some(tool=>tool.name===found.name)?systemFailure(error):failure(error,op==="report"||diagnosticTools.some(tool=>tool.name===found.name)))}]};}
    });
    await server.connect(transport);
    await transport.handleRequest(req,res,body);
   },true);
  }catch(error){
   if(!res.headersSent){const dto=failure(error,true);res.writeHead(({UNAUTHENTICATED:401,FORBIDDEN:403,INVALID_ARGUMENT:400,REQUEST_TOO_LARGE:413,RESULT_TOO_LARGE:413,DEADLINE_EXCEEDED:504} as Record<string,number>)[dto.code]??503,{"content-type":"application/json"}).end(JSON.stringify(dto));}
  }
 });
 // Ограничивает также sockets до получения заголовков или аутентификации.
 http.maxConnections=config.maxConnections;
 http.requestTimeout=10000;http.headersTimeout=10000;http.keepAliveTimeout=1000;
 await new Promise<void>((resolve,reject)=>{http.once("error",reject);http.listen(config.port,config.host,()=>{http.removeListener("error",reject);resolve();});});
 const address=http.address();if(!address||typeof address==="string")throw new Error("MCP_LISTEN_FAILED");
 return {http,url:"http://"+(config.host.includes(":")?"["+config.host+"]":config.host)+":"+address.port+"/mcp",
  async close(){http.closeAllConnections();await new Promise<void>(resolve=>http.close(()=>resolve()));}};
}
