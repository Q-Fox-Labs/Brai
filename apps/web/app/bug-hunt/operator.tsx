// ABOUTME: Показывает поручение по подтверждённому сбою и показатели установленного Bug Hunt.
// ABOUTME: Разделяет результат обработки очереди и статистику отдельных попыток.
import {formatDate} from "./model";
import {useEffect,useRef,useState} from "react";
import {Button} from "@/components/ui/button";
import {BugHuntError,type BugHuntRequest} from "./api";
import {canPrepareRemediation,type Detail} from "./model";

type Proof={source:string;observed_at:string;fact:string};
const priorities={low:"Низкий",normal:"Обычный",high:"Высокий",urgent:"Срочный"} as const;
type Priority=keyof typeof priorities;
type Assignment={
 priority?:Priority;
 task_id:string;case_id:string;investigation_id:string;source_case_id:string;title:string;component_id:string;
 description:string;operation:string;expected:string;observed:string;scope:Record<string,string>;evidence:Proof[];
 state:"prepared"|"installed";installation:null|{change_ref:string;installed_version:string;verification:string};
};

function downloadAssignment(task:Assignment,priorityText:string) {
 const caseLink=new URL(window.location.pathname,window.location.origin);
 caseLink.searchParams.set("case",task.case_id);
 const lines=[task.title,"","Поручение "+task.task_id,"Карточка "+caseLink.href,
  "Приоритет исправления "+priorityText,
  "Расследование "+task.investigation_id,"Источник вывода "+task.source_case_id,"Компонент "+task.component_id,
  ...Object.entries(task.scope).map(([key,value])=>key+" = "+value),"","Действие",task.operation,
  "Ожидалось",task.expected,"Наблюдалось",task.observed,"","Подтверждённый вывод",task.description,"","Доказательства",
  ...task.evidence.flatMap(fact=>[fact.source+" · "+fact.observed_at,fact.fact,""]),
  "После установки запишите в карточке ссылку на изменение, фактически установленную версию и результат повторной проверки."];
 const url=URL.createObjectURL(new Blob([lines.join("\n")],{type:"text/plain;charset=utf-8"}));
 const link=document.createElement("a");
 link.href=url;link.download="bug-hunt-"+task.task_id+".txt";link.click();
 setTimeout(()=>URL.revokeObjectURL(url),0);
}

export function Remediation({detail,userId,reviewer,request}:{detail:Detail;userId:string;reviewer:boolean;request:BugHuntRequest}) {
 const [task,setTask]=useState<Assignment|null>(null);
 const [busy,setBusy]=useState(true);
 const [error,setError]=useState("");
 const [prioritySupported,setPrioritySupported]=useState(false);
 const [priority,setPriority]=useState<Priority|"">("");
 const [change,setChange]=useState("");
 const [version,setVersion]=useState("");
 const [proof,setProof]=useState("");
 const [refresh,setRefresh]=useState(0);
 const lifetime=useRef<AbortController|null>(null);
 const submitting=useRef(false);
 const pending=useRef<{operation:string;input:Record<string,string>}|null>(null);
 const id=detail.case.id;
 const pendingKey="bug-hunt-remediation:"+userId+":"+id;
 function clearPending() {
  pending.current=null;
  try {sessionStorage.removeItem(pendingKey);} catch { /* Хранилище может быть отключено. */ }
 }
 useEffect(()=>{
  const controller=new AbortController();
  try {
   const cached=sessionStorage.getItem(pendingKey);
   if(cached) {
    const saved=JSON.parse(cached);
    if(saved?.input?.case_id===id && ["task-prepare","task-installed"].includes(saved.operation)) {
     pending.current=saved;setPriority(saved.input.priority??"");
     setChange(saved.input.change_ref??"");setVersion(saved.input.installed_version??"");setProof(saved.input.verification??"");
    }
   }
  } catch { /* Повтор в открытой карточке хранится также в ref. */ }
  lifetime.current=controller;setBusy(true);setError("");
  let supportsPriority=true;
  void request<{task:Assignment|null}>("task-read",{case_id:id,include_priority:true},controller.signal)
   .catch((failure:unknown)=>{
    if (!(failure instanceof BugHuntError) || failure.code!=="INVALID_ARGUMENT" || controller.signal.aborted) throw failure;
    supportsPriority=false;
    return request<{task:Assignment|null}>("task-read",{case_id:id},controller.signal);
   })
   .then(value=>{if(controller.signal.aborted)return;
    setPrioritySupported(supportsPriority);setTask(value.task);
    if(value.task && (pending.current?.operation==="task-prepare" || value.task.state==="installed"))clearPending();})
   .catch((failure:Error)=>{if(!controller.signal.aborted)setError(failure.message);})
   .finally(()=>{if(!controller.signal.aborted)setBusy(false);});
  return ()=>controller.abort();
 },[request,id,pendingKey,refresh]);
 async function save(operation:string,fields:Record<string,string>) {
  const signal=lifetime.current?.signal;
  if(!signal||signal.aborted||submitting.current)return;
  submitting.current=true;setBusy(true);setError("");
  const write=pending.current??{operation,input:{case_id:id,request_id:crypto.randomUUID(),...fields}};
  try {
   pending.current=write;
   try {sessionStorage.setItem(pendingKey,JSON.stringify(write));} catch { /* Текущая попытка сохранена в памяти. */ }
   await request(write.operation,write.input,signal);
   if(signal.aborted)return;
   clearPending();setRefresh(count=>count+1);
  } catch(failure) {
   if(signal.aborted)return;
   if(failure && typeof failure==="object" && "outcome" in failure && failure.outcome==="not_accepted")clearPending();
   setError(failure instanceof Error?failure.message:"Не удалось сохранить результат.");setBusy(false);
  } finally {submitting.current=false;}
 }
 const finding=detail.investigation;
 const priorityText=task?.priority ? priorities[task.priority] : prioritySupported ? "не задан" : "недоступен в этой версии";
 const confirmed=finding?.id && canPrepareRemediation(detail);
 return <section className="bh-card-section" aria-label="Исправление">
  <h3>Поручение на исправление</h3>
  {error && <p role="alert" className="bh-error">{error}</p>}
  {error && <Button variant="outline" onClick={()=>setRefresh(n=>n+1)}>Сверить состояние</Button>}
  {busy ? <p role="status">Загружаем поручение…</p> : detail.investigation?.recheck && task?.state!=="installed" ? <p>Дождитесь повторной проверки исходного действия.</p> : task ? <>
   <p>{task.state==="installed"?"Исправление проверено оператором на установленной версии.":"Поручение готово. Передайте его исполнителю для отдельного запуска."}</p>
   <p>Приоритет исправления — {priorityText}.</p>
   <Button variant="outline" onClick={()=>downloadAssignment(task,priorityText)}>Скачать поручение с доказательствами</Button>
   {task.installation ? <dl className="bh-facts">
    <div><dt>Изменение</dt><dd>{task.installation.change_ref}</dd></div>
    <div><dt>Установленная версия</dt><dd>{task.installation.installed_version}</dd></div>
    <div><dt>Проверка</dt><dd>{task.installation.verification}</dd></div>
   </dl> : reviewer && <form className="bh-fix-form" onSubmit={event=>{
    event.preventDefault();void save("task-installed",{task_id:task.task_id,change_ref:change.trim(),installed_version:version.trim(),verification:proof.trim()});
   }}>
    <label>Ссылка или ID изменения<input required disabled={!!pending.current} value={change} onChange={event=>setChange(event.target.value)} /></label>
    <label>Фактически установленная версия<input required disabled={!!pending.current} value={version} onChange={event=>setVersion(event.target.value)} /></label>
    <label>Что проверили после установки<textarea required disabled={!!pending.current} value={proof} onChange={event=>setProof(event.target.value)} /></label>
    <Button type="submit" disabled={!change.trim()||!version.trim()||!proof.trim()}>Сохранить результат проверки</Button>
   </form>}
  </> : confirmed && reviewer ? <form className="bh-fix-form" onSubmit={event=>{
   event.preventDefault();if(!prioritySupported && priority)return;void save("task-prepare",{investigation_id:finding.id!,...(priority ? {priority} : {})});
  }}>
   {prioritySupported ? <label>Приоритет исправления<select value={priority} disabled={!!pending.current} onChange={event=>setPriority(event.target.value as Priority|"")}>
    <option value="">Не задан</option>
    {Object.entries(priorities).map(([value,label])=><option key={value} value={value}>{label}</option>)}
   </select></label> : <>
    <p>Установленная версия Bug Hunt позволяет подготовить поручение без приоритета.</p>
    {priority && !pending.current && <Button type="button" variant="outline" onClick={()=>setPriority("")}>Снять выбранный приоритет</Button>}
    <Button type="button" variant="outline" onClick={()=>setRefresh(n=>n+1)}>Проверить версию</Button>
   </>}
   <Button type="submit" disabled={!prioritySupported && !!priority}>Подготовить отдельное поручение</Button>
  </form> :
   !error && <p className="bh-muted">Поручение может подготовить проверяющий после подтверждения дефекта.</p>}
 </section>;
}

type Stats={cycle?:{at:string;groups:number;planned:number;remaining:number;completed:number;failed:number;
 location:number;ambiguous:number;component:number;scenario:number;probes:number};observations:number;repeats:number;repeat_groups:number;completed_attempts:number;mean_seconds:number|null;
 classified:number;compared:number;agreed:number;dispatched:number;metered:number;total_tokens:string|null};

export function OperatorStatistics({request,refresh}:{request:BugHuntRequest;refresh:number}) {
 const [stats,setStats]=useState<Stats|null>(null);const [error,setError]=useState("");
 useEffect(()=>{
  const controller=new AbortController();setStats(null);setError("");
  void request<Stats>("operator-summary",{},controller.signal)
   .then(value=>{if(!controller.signal.aborted)setStats(value);})
   .catch((failure:Error)=>{if(!controller.signal.aborted)setError(failure.message);});
  return ()=>controller.abort();
 },[request,refresh]);
 if(error)return <p role="alert" className="bh-error">{error}</p>;
 if(!stats)return <p role="status">Загружаем показатели…</p>;
 const cycle=stats.cycle;
 return <section className="bh-card-section"><h2>Работа автоматического разбора</h2>
  {cycle ? <>
   <p className={cycle.failed||cycle.remaining?"bh-error":"bh-muted"}>{formatDate(cycle.at)} · {cycle.failed||cycle.remaining?"Разбор не завершён":"Очередь обработана"}</p>
   <dl className="bh-facts">
    <div><dt>Завершено заявок за проход</dt><dd>{cycle.completed} из {cycle.planned} · групп {cycle.groups} · запусков сценариев {cycle.probes}</dd></div>
    <div><dt>Осталось на проверке</dt><dd>{cycle.remaining} · ошибок выполнения {cycle.failed}</dd></div>
    {cycle.planned>0 && <div><dt>Совместный разбор</dt><dd>{cycle.planned} заявок в {cycle.groups} группах. На {cycle.planned-cycle.groups} меньше отдельных проверок в плане.</dd></div>}
    {!!cycle.remaining && !cycle.completed && <div><dt>Нет продвижения</dt><dd className="bh-error">За проход ни одна заявка не получила решения. Проверьте источники и доступность сценариев.</dd></div>}
    {!!cycle.remaining && <div><dt>Что ещё проверить</dt><dd>Неясна установка — {cycle.ambiguous}. Другой контур — {cycle.location}. Нет версии компонента — {cycle.component}. Нужен результат сценария — {cycle.scenario}.</dd></div>}
   </dl>
  </> : <p className="bh-muted">Пока нет отчёта о полном проходе очереди</p>}
  <h2>Статистика установки</h2><dl className="bh-facts">
  <div><dt>Повторные наблюдения сверх первого в группе</dt><dd>{stats.repeats} из {stats.observations}, групп с повторами — {stats.repeat_groups}</dd></div>
  <div><dt>Среднее время завершённого расследования</dt><dd>{stats.mean_seconds===null?"Нет завершённых попыток":Math.round(stats.mean_seconds)+" с · попыток "+stats.completed_attempts}</dd></div>
  <div><dt>Совпадение типа Jev с ручной оценкой</dt><dd>{stats.compared?stats.agreed+" из "+stats.compared:"Нет сопоставимых оценок"} · классифицировано карточек {stats.classified}</dd></div>
  <div><dt>Расход модели расследований</dt><dd>{stats.dispatched} зарегистрированных отправок. {stats.total_tokens===null?"Данных о токенах нет":stats.total_tokens+" токенов в "+stats.metered+" попытках"}. Денежная стоимость недоступна.</dd></div>
 </dl></section>;
}
