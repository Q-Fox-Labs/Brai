// ABOUTME: Показывает подтверждённые проблемы, исходные регистрации и заключения расследований.
import { useEffect, useState } from "react";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { BugHuntRequest } from "./api";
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

export function Problems({request, refresh, onOpen, locked}: {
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
    : <ProblemList key={refresh} request={request} refresh={refresh} onSelect={navigate}/>;
}

function ProblemList({request, refresh, onSelect}: {request: BugHuntRequest; refresh: number; onSelect: (id: string) => void}) {
  const {page, footer} = useProblemPage<Problem>(request, null, refresh);
  return <section className="bh-problems"><h2>Подтверждённые проблемы</h2>
    {page && !page.items.length && <p className="bh-muted">Подтверждённых проблем пока нет.</p>}
    <ul className="bh-list">{page?.items.map(p => <li key={p.id}>
      <a href={problemLink(p.id)} onClick={event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault(); onSelect(p.id);
      }}><span><strong>{p.title}</strong><small>{observationCount(p.member_count)} · {formatDate(p.updated_at, true)}</small></span><ArrowRight aria-hidden="true"/></a>
    </li>)}</ul>{footer}
  </section>;
}

function ProblemDetail({id,request,refresh,onBack,onOpen,locked}: {id: string;request: BugHuntRequest;refresh: number;onBack: () => void;onOpen: (id: string) => void;locked: boolean}) {
  const {page, footer} = useProblemPage<Member>(request, id, refresh);
  const [expanded, setExpanded] = useState<string | null>(null);
  const title = page?.items[0]?.problem_title;
  return <article className="bh-problems"><Button variant="ghost" onClick={onBack}><ArrowLeft aria-hidden="true"/>Все проблемы</Button>
    <h2>{title || "Карточка проблемы"}</h2>
    <h3>Исходные заявки и расследования</h3>
    <ul className="bh-problem-members">{page?.items.map(m => <li key={m.id}>
      <strong>{m.title}</strong>
      <small>{sources[m.source] ?? m.source} · {m.component_id} · {formatDate(m.updated_at)}</small>
      <div className="bh-actions"><Button variant="outline" disabled={locked} onClick={() => onOpen(m.id)}>Исходная заявка</Button>
        {m.investigation_id && <Button variant="outline" aria-expanded={expanded === m.id}
          onClick={() => setExpanded(expanded === m.id ? null : m.id)}>Расследование</Button>}</div>
      {expanded === m.id && <Finding key={m.investigation_id} member={m} problemId={id} request={request}/>}
    </li>)}</ul>{footer}
  </article>;
}

type FindingResult = NonNullable<NonNullable<Detail["investigation"]>["result"]>;

function Finding({member,problemId,request}: {member: Member;problemId: string;request: BugHuntRequest}) {
  const [value, setValue] = useState<FindingResult | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController(); setError(""); setValue(null);
    const sourceDisposition=member.verdict==="superseded" || member.verdict==="obsolete";
    const selected=sourceDisposition ? request<Detail>("get",{case_id:member.id,limit:1},controller.signal).then(card=>({
      id:card.investigation?.id,case_id:card.case.id,result:card.investigation?.result
    })) : request<{id:string;case_id:string;result:FindingResult}>("operator-problem-finding", {
      problem_id:problemId,investigation_id:member.investigation_id
    }, controller.signal);
    void selected.then(detail => {
      if (controller.signal.aborted) return;
      if (!detail.result || detail.id !== member.investigation_id || detail.case_id !== member.id) throw Error("Обновите карточку проблемы.");
      setValue(detail.result);
    }).catch((failure: Error) => { if (!controller.signal.aborted) setError(failure.message); });
    return () => controller.abort();
  }, [problemId, member.id, member.investigation_id, member.verdict, request, retry]);
  if (error) return <div><p role="alert">{error}</p><Button variant="outline" onClick={() => setRetry(n => n+1)}>Повторить</Button></div>;
  if (!value) return <p role="status">Загружаем заключение…</p>;
  return <section className="bh-card-section"><h4>{verdicts[value.verdict] ?? value.verdict}</h4>
    <p className="bh-text">{value.description}</p>
    {Object.values(value.scope).length > 0 && <p>Проверенная версия · {Object.values(value.scope).join(" · ")}</p>}
    <ul className="bh-bullets">{value.evidence.map((e,i) => <li key={i}><p className="bh-text">{investigationFact(e)}</p><small>{e.source} · {formatDate(e.observed_at)}</small></li>)}</ul>
    {value.advice && <p className="bh-text">{value.advice.text}</p>}
    <small>ID расследования · {member.investigation_id}</small>
  </section>;
}
