// ABOUTME: Показывает подтверждённые проблемы, исходные регистрации и заключения расследований.
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { BugHuntError, type BugHuntRequest } from "./api";
import { formatDate, mergePage, sources, type Detail, type Page } from "./model";
import { investigationFact, verdicts } from "./observation";
import { observationCount } from "./group-list";

type Problem = { id: string; title: string; member_count: number; confirmed_count: number; updated_at: string };
type Member = { id: string; title: string; report_id: string; problem_title: string; source: string; component_id: string;
  investigation_id: string | null; verdict: string | null; updated_at: string; scope: Record<string,string> | null };
const validId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function problemLink(id: string | null) {
  const url = new URL(location.href);
  url.searchParams.delete("case");
  if (id) url.searchParams.set("problem", id);
  else url.searchParams.delete("problem");
  return url.pathname + url.search;
}

function useProblemPage<T extends {id: string}>(request: BugHuntRequest, problem: string | null, refresh: number) {
  const [page, setPage] = useState<Page<T> | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setBusy(true); setError("");
    if (!cursor) setPage(null);
    void request<Page<T>>(problem ? "operator-problem-cases" : "operator-problems",
      { ...(problem && {problem_id: problem}), ...(cursor && {cursor}) }, controller.signal).then(next => {
        if (!controller.signal.aborted) setPage(prev => prev && cursor
          ? {...next, items: mergePage(prev.items, next.items, row => row.id)} : next);
      }).catch((failure: Error) => { if (!controller.signal.aborted) setError(failure.message); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [request, problem, cursor, retry, refresh]);
  return {page, footer: <>
    {busy && <p role="status" className="bh-muted">Загружаем…</p>}
    {error && <div><p role="alert" className="bh-error">{error}</p><Button variant="outline" onClick={() => setRetry(n => n + 1)}>Повторить</Button></div>}
    {page?.next_cursor && !error && <Button variant="outline" disabled={busy} onClick={() => setCursor(page.next_cursor)}>Показать ещё</Button>}
  </>};
}

export function Problems({request, refresh, onOpen, locked, briefs = false}: {
  briefs?: boolean;
  request: BugHuntRequest; refresh: number; onOpen: (id: string) => void; locked: boolean;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => {
    function read() {
      const id = new URLSearchParams(location.search).get("problem");
      setSelected(id && validId.test(id) ? id : null);
    }
    read(); window.addEventListener("popstate", read);
    return () => window.removeEventListener("popstate", read);
  }, []);
  function navigate(id: string | null) {
    history.pushState(null, "", problemLink(id)); setSelected(id);
  }
  return selected
    ? <ProblemDetail key={selected+refresh} id={selected} request={request} refresh={refresh} onBack={() => navigate(null)} onOpen={onOpen} locked={locked}/>
    : <ProblemList key={refresh} briefs={briefs} request={request} refresh={refresh} onSelect={navigate}/>;
}

function ProblemList({request, refresh, onSelect, briefs}: {briefs: boolean; request: BugHuntRequest; refresh: number; onSelect: (id: string) => void}) {
  const {page, footer} = useProblemPage<Problem>(request, null, refresh);
  const [expanded, setExpanded] = useState<string | null>(null);
  return <section className="bh-problems"><h2>{briefs ? "Ожидают исправления" : "Активные проблемы"}</h2>
    {briefs && <p className="bh-muted">Одно поручение на проблему. Исправление запускает человек. После установки запишите изменение и версию для повторной проверки.</p>}
    {page && !page.items.length && <p className="bh-muted">Подтверждённых проблем пока нет.</p>}
    <ul className="bh-list">{page?.items.map(p => <li key={p.id}>
      <a href={problemLink(p.id)} onClick={event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault(); onSelect(p.id);
      }}><span><strong>{p.title}</strong><small>{observationCount(p.member_count)} · {formatDate(p.updated_at, true)}</small></span><ArrowRight aria-hidden="true"/></a>
      {briefs && <div className="bh-brief-row">
        <Button variant="outline" aria-expanded={expanded===p.id} onClick={()=>setExpanded(expanded===p.id?null:p.id)}>
          {expanded===p.id?"Свернуть":"Открыть поручение"}</Button>
        {expanded===p.id && <ProblemBrief id={p.id} request={request}/>}
      </div>}
    </li>)}</ul>{footer}
  </section>;
}

function ProblemDetail({id,request,refresh,onBack,onOpen,locked}: {id: string;request: BugHuntRequest;refresh: number;onBack: () => void;onOpen: (id: string) => void;locked: boolean}) {
  const {page, footer} = useProblemPage<Member>(request, id, refresh);
  const [expanded, setExpanded] = useState<string | null>(null);
  const title = page?.items[0]?.problem_title;
  return <article className="bh-problems"><Button variant="ghost" onClick={onBack}><ArrowLeft aria-hidden="true"/>Все проблемы</Button>
    <h2>{title || "Карточка проблемы"}</h2>
    {title && <ProblemBrief id={id} request={request}/>}
    <h3>Исходные заявки и расследования</h3>
    <ul className="bh-problem-members">{page?.items.map(m => <li key={m.id}>
      <strong>{m.title}</strong>
      {m.verdict==="recheck" && <small>На перепроверке · прежний вывод сохранён в истории</small>}
      <small>{sources[m.source] ?? m.source} · {m.component_id} · {formatDate(m.updated_at)}</small>
      {m.scope?.commit_sha && <small>Проверенная версия <code title={m.scope.commit_sha}>{m.scope.commit_sha.slice(0,12)}</code></small>}
      <div className="bh-actions"><Button variant="outline" disabled={locked} onClick={() => onOpen(m.id)}>Исходная заявка</Button>
        {m.investigation_id && <Button variant="outline" aria-expanded={expanded === m.id}
          onClick={() => setExpanded(expanded === m.id ? null : m.id)}>Расследование</Button>}</div>
      {expanded === m.id && <Finding key={m.investigation_id} member={m} problemId={id} request={request}/>}
    </li>)}</ul>{footer}
  </article>;
}

type FindingResult = NonNullable<NonNullable<Detail["investigation"]>["result"]>;

async function readFinding(member: Member, problemId: string, request: BugHuntRequest, signal: AbortSignal) {
  const sourceDisposition = member.verdict === "superseded" || member.verdict === "obsolete";
  const finding = sourceDisposition
    ? await request<Detail>("get", {case_id:member.id,limit:1}, signal).then(card => ({
        id:card.investigation?.id,case_id:card.case.id,result:card.investigation?.result
      }))
    : await request<{id:string;case_id:string;result:FindingResult}>("operator-problem-finding", {
        problem_id:problemId,investigation_id:member.investigation_id
      }, signal);
  if (!finding.result || finding.id !== member.investigation_id || finding.case_id !== member.id)
    throw Error("Состав проблемы изменился. Обновите карточку.");
  return finding.result;
}

type ProblemTask = {problem_id:string;task_id:string;installation:null|{change_ref:string;installed_version:string;verification:string}};

function ProblemBrief({id,request}: {id:string;request:BugHuntRequest}) {
  const active=useRef<AbortController|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [task,setTask]=useState<ProblemTask|null>(null);
  const [change,setChange]=useState("");
  const [version,setVersion]=useState("");
  const [proof,setProof]=useState("");
  const [refresh,setRefresh]=useState(0);
  const [legacy,setLegacy]=useState(false);
  const previousTask=useRef<string|null>(null);
  const pending=useRef<{request_id:string;task_id:string;problem_id:string;change_ref:string;installed_version:string;verification:string}|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  useEffect(()=>{
    const controller=new AbortController();
    setTask(null);setLegacy(false);setError("");
    void request<ProblemTask>("problem-task",{problem_id:id},controller.signal).then(value=>{
      if(controller.signal.aborted)return;
      if(previousTask.current && previousTask.current!==value.task_id){
        pending.current=null;setChange("");setVersion("");setProof("");
        setError("Состав подтверждений изменился. Проверьте новое поручение перед записью результата.");
      }
      previousTask.current=value.task_id;
      setTask(value);setLegacy(false);
    }).catch((failure:Error)=>{
      if(controller.signal.aborted)return;
      if(failure instanceof BugHuntError && failure.code==="INVALID_ARGUMENT")setLegacy(true);
      else setError(failure.message);
    });
    return ()=>controller.abort();
  },[id,request,refresh]);
  async function record() {
    if(!task || active.current) return;
    const controller=new AbortController();
    active.current=controller;setBusy(true);setError("");
    const input=pending.current??{request_id:crypto.randomUUID(),problem_id:task.problem_id,task_id:task.task_id,
      change_ref:change.trim(),installed_version:version.trim(),verification:proof.trim()};
    pending.current=input;
    try {
      await request("problem-installed",input,controller.signal);
      if(!controller.signal.aborted){pending.current=null;setRefresh(r=>r+1);}
    } catch(failure) {
      if(controller.signal.aborted)return;
      if(failure instanceof BugHuntError && failure.outcome==="not_accepted")pending.current=null;
      setError(failure instanceof Error?failure.message:"Не удалось сохранить проверку.");
    } finally {
      active.current=null;
      if(!controller.signal.aborted)setBusy(false);
    }
  }
  async function download() {
    if(active.current || (!task && !legacy)) return;
    const controller=new AbortController();
    active.current=controller;setBusy(true);setError("");
    try {
      let cursor:string|null=null;
      const members:Member[]=[];
      do {
        const page:Page<Member>=await request("operator-problem-cases",{
          problem_id:id,...(cursor && {cursor})
        },controller.signal);
        members.push(...page.items);
        cursor=page.next_cursor;
      } while(cursor);
      if(!members.length) throw Error("Обновите карточку проблемы.");
      const url=new URL(location.pathname,location.origin);
      url.searchParams.set("problem",id);
      const lines=[members[0].problem_title, "Поручение на исправление",url.href,"",
        "Исправьте подтверждённое поведение и повторите проверку на установленной версии."];
      for(const m of members) {
        url.search="";url.searchParams.set("case",m.id);
        lines.push("",m.title, "Исходная заявка "+url.href,"Регистрация "+m.report_id,
          "Источник "+(sources[m.source]??m.source)+" · "+m.component_id);
        if(!m.investigation_id) continue;
        if(m.verdict==="recheck"){
          lines.push("На перепроверке. Прежнее заключение исключено из поручения.");
          continue;
        }
        const finding=await readFinding(m,id,request,controller.signal);
        lines.push("Расследование "+m.investigation_id,verdicts[finding.verdict]??finding.verdict,
          finding.description,...Object.entries(finding.scope).map(([k,v])=>k+" = "+v),
          ...finding.evidence.map(e=>[e.source,e.observed_at,investigationFact(e)].join(" · ")));
      }
      if(task) {
        const after=await request<ProblemTask>("problem-task",{problem_id:id},controller.signal);
        if(after.task_id!==task.task_id || after.problem_id!==task.problem_id) throw Error("Состав проблемы изменился. Обновите карточку.");
        lines.splice(2,0,"Поручение "+task.task_id);
        if(after.installation) lines.push("","Изменение "+after.installation.change_ref,"Установленная версия "+after.installation.installed_version,after.installation.verification);
      }
      controller.signal.throwIfAborted();
      const blob=URL.createObjectURL(new Blob([lines.join("\n")],{type:"text/plain;charset=utf-8"}));
      const link=document.createElement("a");
      link.href=blob;link.download="bug-hunt-problem-"+id+".txt";link.click();
      setTimeout(()=>URL.revokeObjectURL(blob),0);
    } catch(failure) {
      if(!controller.signal.aborted) setError(failure instanceof Error?failure.message:"Не удалось скачать поручение.");
    } finally {
      active.current=null;
      if(!controller.signal.aborted) setBusy(false);
    }
  }
  return <section className="bh-card-section"><h3>Поручение на исправление</h3>
    <Button variant="outline" disabled={busy || (!task && !legacy)} onClick={()=>void download()}>Скачать поручение по проблеме</Button>
    {legacy && <p className="bh-muted">Результат установки можно записать в исходной заявке.</p>}
    {task?.installation ? <dl className="bh-facts">
      <div><dt>Изменение</dt><dd>{task.installation.change_ref}</dd></div>
      <div><dt>Указанная версия установки</dt><dd>{task.installation.installed_version}</dd></div>
      <div><dt>Проверка при установке</dt><dd>{task.installation.verification}</dd></div>
      <div><dt>Дальше</dt><dd>Bug Hunt повторно проверит исходные заявки. Если сбой подтвердится, проблема вернётся в работу.</dd></div>
    </dl> : task && <details><summary>Записать результат после установки</summary>
      <form className="bh-fix-form" onSubmit={e=>{e.preventDefault();void record();}}>
        <label>Ссылка или ID изменения<input required value={change} disabled={busy||!!pending.current} onChange={e=>setChange(e.target.value)}/></label>
        <label>Фактически установленная версия<input required value={version} disabled={busy||!!pending.current} onChange={e=>setVersion(e.target.value)}/></label>
        <label>Что проверили после установки<textarea required value={proof} disabled={busy||!!pending.current} onChange={e=>setProof(e.target.value)}/></label>
        <Button type="submit" disabled={busy||!change.trim()||!version.trim()||!proof.trim()}>Сохранить проверку</Button>
      </form></details>}
    {error && <div><p role="alert" className="bh-error">{error}</p><Button variant="outline" onClick={()=>setRefresh(n=>n+1)}>Сверить состояние</Button></div>}
  </section>;
}

function Finding({member,problemId,request}: {member: Member;problemId: string;request: BugHuntRequest}) {
  const [value, setValue] = useState<FindingResult | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController(); setError(""); setValue(null);
    void readFinding(member,problemId,request,controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setValue(result);
    }).catch((failure: Error) => { if (!controller.signal.aborted) setError(failure.message); });
    return () => controller.abort();
  }, [problemId, member.id, member.investigation_id, member.verdict, request, retry]);
  if (error) return <div><p role="alert">{error}</p><Button variant="outline" onClick={() => setRetry(n => n+1)}>Повторить</Button></div>;
  if (!value) return <p role="status">Загружаем заключение…</p>;
  return <section className="bh-card-section"><h4>{member.verdict==="recheck"?"Предыдущий вывод · на перепроверке":verdicts[value.verdict] ?? value.verdict}</h4>
    <p className="bh-text">{value.description}</p>
    {Object.values(value.scope).length > 0 && <p>Проверенная версия · {Object.values(value.scope).join(" · ")}</p>}
    <ul className="bh-bullets">{value.evidence.map((e,i) => <li key={i}><p className="bh-text">{investigationFact(e)}</p><small>{e.source} · {formatDate(e.observed_at)}</small></li>)}</ul>
    {value.advice && <p className="bh-text">{value.advice.text}</p>}
    <small>ID расследования · {member.investigation_id}</small>
  </section>;
}
