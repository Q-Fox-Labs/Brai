// ABOUTME: Передаёт в Admin проверенный локальный контекст и исходный запрос.
// ABOUTME: После разрыва связи не повторяет запись и не обещает отказ до приёма.
import {createHash} from "node:crypto";
import type {Config} from "./config.js";
import {Fault,limits,type Principal,type ReportInput,validate} from "./contracts.js";
import type {WorkContext} from "./load.js";
import type {Wire} from "./identity.js";
import {SystemFault} from "./system-contracts.js";

export type Channel="v1"|"v2"|"verification"|"processing"|"investigation";
/** Сохраняет единый срок исполнения для локальной проверки и HTTPS. */
export function transport(cfg:Config,wire:Wire){
 return async(channel:Channel,op:string,principal:Principal|null,input:unknown,ctx:WorkContext):Promise<any>=>{
  const mutation=["report","review","membership-update","proposal-resolve","classification-override","pause","run-request","cancel"].includes(op)
    ||channel==="processing"&&op!=="status"||channel==="investigation"&&!["list","card"].includes(op);
  const {url,token,installationId}=cfg.central;
  const send=async(evidence?:true)=>{
   try{
    const res=await fetch(url,{method:"POST",redirect:"error",signal:ctx.signal,
     headers:{"content-type":"application/json",authorization:"Bearer "+token},
     body:JSON.stringify({installationId,channel,op,principal,input,evidence})});
    if(res.status===401){await res.body?.cancel();throw new Fault("UNAUTHENTICATED");}
    if(!res.ok||!res.body){await res.body?.cancel();throw new Error();}
    const chunks:Buffer[]=[];let size=0;
    for await(const part of res.body){
     size+=part.length;
     if(size>limits.responseBytes)throw new Error();
     chunks.push(Buffer.from(part));
    }
    const reply=JSON.parse(Buffer.concat(chunks).toString());
    if(reply?.checkEvidence===true||Object.hasOwn(reply,"value")||typeof reply?.error?.code==="string")return reply;
    throw new Error();
   }catch(error){
    if(error instanceof Fault)throw error;
    throw new Fault(ctx.signal.aborted?"DEADLINE_EXCEEDED":"DEPENDENCY_UNAVAILABLE",mutation?"unknown":"not_accepted");
   }
  };
  let reply=await send();
  // Проверяем ссылки только по запросу центра после поиска сохранённой квитанции.
  if(reply.checkEvidence){
   if(channel!=="v1"||op!=="report"||!principal||!cfg.artifactsEnabled)throw new Fault("DEPENDENCY_UNAVAILABLE");
   validate("report",input);
   for(const artifactId of (input as ReportInput).observation.evidence_artifact_ids??[]){
    if(ctx.signal.aborted)throw new Fault("DEADLINE_EXCEEDED");
    const a=await wire("brai.artifacts.v1.get",{artifactId});
    if(a?.artifactId!==artifactId||a.ownerId!==principal.ownerId||a.status!=="ready")throw new Fault("NOT_FOUND");
   }
   reply=await send(true);
  }
  if(op==="report"&&typeof (input as ReportInput)?.request_id==="string"){
   const conflict=reply.error?.code==="IDEMPOTENCY_CONFLICT"&&/^[a-f0-9]{64}$/.test(reply.contractRef);
   console.log(JSON.stringify({service:"bug-hunt",operation:op,outcome:reply.error?.code??"accepted",
    contract_witness:conflict?"request_payload_changed":undefined,contract_ref:conflict?reply.contractRef:undefined,
    request_id_sha256:createHash("sha256").update((input as ReportInput).request_id).digest("hex")}));
  }
  if(reply.error){
   const {code,outcome}=reply.error;
   if(channel==="v2"||channel==="processing")throw new SystemFault(code,outcome);
   throw new Fault(code,outcome);
  }
  if(!Object.hasOwn(reply,"value"))throw new Fault("DEPENDENCY_UNAVAILABLE");
  return reply.value;
 };
}
