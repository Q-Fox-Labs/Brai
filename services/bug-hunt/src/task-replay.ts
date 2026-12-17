// ABOUTME: Проверяет противоречие между ответом остановки BB и двумя чтениями списка задач.
// ABOUTME: Принимает только обезличенную последовательность от оператора. Команд и текста чата здесь нет.
import {createHash} from "node:crypto";
import type {CurrentCheck} from "./apply-current-check.js";
import {canonical} from "./contracts.js";

export const taskSource="functional-check:bb:stop-list";
export const taskFamily="bb:background-tasks:stop:stale";
export const taskRef=(id:string)=>createHash("sha256").update(canonical([taskFamily,id])).digest("hex");

type Step={at:string;seq:number;position?:number;task:string;state:string};
type Witness={id:string;report:string;reported_at:string;tasks:[Step,Step,Step][]};
type Trace=Omit<CurrentCheck,"result">&{
 result:{scope:CurrentCheck["result"]["scope"]};
 trace:{operation:string;active_since:string;witnesses:Witness[]};
};

function requireFact(value:unknown):asserts value {
 if(!value)throw Error("INVALID_OPERATION_TRACE");
}
const digest=(s:string)=>typeof s==="string" && /^[a-f0-9]{64}$/.test(s);

/** Вердикт вычисляется заново. Одна строка running или один отказ остановки не дают вывода. */
export function replayTaskTrace(input:Trace):CurrentCheck {
 const {trace,covered,component,tool,environment,result}=input;
 requireFact(trace.operation===taskFamily && component==="bb" && tool==="bb" && environment==="DEV" &&
  !input.commit_sha && !("verdict" in result) && Array.isArray(covered) && covered.length &&
  Array.isArray(trace.witnesses) && covered.length===trace.witnesses.length);
 const started=Date.parse(trace.active_since);
 requireFact(Number.isFinite(started) && result.scope.component_version?.startsWith("BB ") &&
  /^DEV@tool:bb:[a-f0-9]{64}$/.test(result.scope.deployment_revision??""));
 const links=new Map<string,string>(),tasks=new Set<string>();
 const lastEvents=new Map<string,number>();
 const observations=[];
 let earliest=Infinity;
 for(const row of trace.witnesses){
  const report=Date.parse(row.reported_at);
  requireFact(report<=Date.now() && report>started && digest(row.report) && !links.has(row.id) &&
   Array.isArray(row.tasks) && row.tasks.length);
  links.set(row.id,row.report);
  const distinct=new Set<string>();
  for(const path of row.tasks){
   requireFact(Array.isArray(path) && path.length===3);
   const [before,stop,after]=path;
   requireFact(before.state==="running" && stop.state==="background_task_not_running" && after.state==="running" &&
    digest(before.task) && before.task===stop.task && stop.task===after.task && !distinct.has(before.task));
   let time=started,sequence=0,position=-1;
   for(const step of path){
    const index=step.position??0;
    requireFact(Number.isSafeInteger(step.seq) && step.seq>0 && Number.isSafeInteger(index) && index>=0 &&
     (step.seq>sequence || (step.seq===sequence && index>position && Date.parse(step.at)===time)) &&
     Date.parse(step.at)>=time && Date.parse(step.at)<=report);
    position=index;
    sequence=step.seq;
    time=Date.parse(step.at);
   }
   earliest=Math.min(earliest,Date.parse(before.at));
   lastEvents.set(row.id,Math.max(time,lastEvents.get(row.id)??-Infinity));
   tasks.add(before.task);
   distinct.add(before.task);
   observations.push({at:Date.parse(stop.at),receipt:taskRef(canonical(path))});
  }
 }
 requireFact(new Set(links.values()).size===covered.length);
 const members=covered.map(m=>{
  const report=links.get(m.id);
  requireFact(report);
  return {...m,report_ref:report,last_event_at:new Date(lastEvents.get(m.id)!).toISOString()};
 });
 const description="При остановке BB сообщает, что задача не выполняется, но затем снова показывает её работающей.";
 return {check_id:input.check_id,component,tool,environment,covered:members,
  result:{scope:result.scope,verdict:"confirmed",description,evidence:[{
   source:taskSource,observed_at:new Date(earliest).toISOString(),
   fact:"Проверены список до остановки, отказ background_task_not_running и повторный список со статусом running. "+
    "Задач — "+tasks.size+". Наблюдений — "+observations.length+". Первая ошибка — "+
    new Date(Math.min(...observations.map(o=>o.at))).toISOString()+". SHA-256 проверки "+taskRef(canonical(observations))+
    ". Вывод относится к согласованности статусов в этой версии BB. Текущая работа процессов из него не следует."
  }]}};
}
