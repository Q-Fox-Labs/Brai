// ABOUTME: Управляет связями, группами и предварительными метками наблюдений.
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { BugHuntError, useBugHuntApi } from "./api";
import { formatDate, mergePage, type Coverage, type Detail, type Page } from "./model";
import { observationCount, readNamedGroups, type GroupDetail, type GroupHistory, type NamedGroup } from "./group-list";

const comparisonFields = [["operation", "Действие"], ["observed", "Что произошло"], ["expected", "Что ожидалось"]] as const;

type Similar = { case_id: string; score: number };
type Proposal = { id: string; candidate_case_id: string; state: string; score: number };
type Enrichment = {
 local: { state: string; group_id: string | null; excluded_from_auto: boolean };
 classification: { payload: Record<string, unknown> } | null;
 override: { labels: Record<string, string>; revision: number; explanation: string } | null;
 model_state: string;
 proposals: Proposal[];
 processing?: {
  branches: { branch: string; state: string; code: string | null; attempt_count: number; coverage: string | null }[];
  classifications: {
   id: string; model_revision: string; profile_id: string; question_version: string; projection_version: string; registered_at: string;
   payload: { requested_model: string; actual_model: string; labels: Record<string, unknown>; coverage: string; excluded_fields: string[]; answers: Record<string, unknown> };
  }[];
 };
};

export default function Systematization({ userId, reviewer, detail, onOpen, onUnauthorized, onPending }: {
 userId: string; reviewer: boolean; detail: Detail; onOpen: (id: string) => void; onUnauthorized: () => void; onPending?: (pending: boolean) => void;
}) {
 const caseId = detail.case.id;
 const [comparison, setComparison] = useState<{ id: string; source: "search" | "proposal"; candidate: Detail | null } | null>(null);
 const [groupPage, setGroupPage] = useState<Page<NamedGroup> | null>(null);
 const [otherAudit, setOtherAudit] = useState<{ id: string; history: Page<GroupHistory> | null } | null>(null);
 const [groupDetail, setGroupDetail] = useState<GroupDetail | null>(null);
 const [selected, setSelected] = useState<string[]>([]);
 const [enrichment, setEnrichment] = useState<Enrichment | null>(null);
 const [similarPage, setSimilarPage] = useState<(Page<Similar> & { coverage: Coverage }) | null>(null);
 const [explanation, setExplanation] = useState("");
 const [target, setTarget] = useState("");
 const [caseTarget, setCaseTarget] = useState("");
 const [kind, setKind] = useState("unknown");
 const [impact, setImpact] = useState("unknown");
 const [error, setError] = useState("");
 const [busy, setBusy] = useState(false);
 const [pending, setPending] = useState<{ operation: string; input: Record<string, unknown> } | null>(null);
 const api = useBugHuntApi(userId, onUnauthorized);
 const controller = useRef<AbortController | null>(null);

 const groupsCursor = groupPage?.next_cursor;
 const groupId = enrichment?.local.group_id;
 const currentGroup = groupDetail?.group.id === groupId ? groupDetail : null;
 const group = currentGroup?.group;
 const members = currentGroup?.items ?? [];
 const membersCursor = currentGroup?.next_cursor;
 const history = currentGroup?.history.items ?? [];
 const historyCursor = currentGroup?.history.next_cursor;
 const similar = similarPage?.items ?? [];
 const similarCursor = similarPage?.next_cursor;
 const similarCoverage = similarPage?.coverage;

 async function request<T>(operation: string, input: unknown) {
  const signal = controller.current?.signal;
  const value = await api<T>(operation, input, signal);
  signal?.throwIfAborted();
  return value;
 }

 async function perform(action: () => Promise<void>) {
  const signal = controller.current?.signal;
  if (signal?.aborted) return;
  setBusy(true); setError("");
  try { await action(); }
  catch (failure) {
   if (signal?.aborted) return;
   const error = failure as BugHuntError;
   if (error.code === "CURSOR_STALE") {
    setGroupPage(current => current && { ...current, next_cursor: null });
    setGroupDetail(current => current && { ...current, next_cursor: null, history: { ...current.history, next_cursor: null } });
    setOtherAudit(current => current?.history ? { ...current, history: { ...current.history, next_cursor: null } } : current);
    setSimilarPage(current => current && { ...current, next_cursor: null });
   }
   setError(error.message);
  } finally { if (!signal?.aborted) setBusy(false); }
 }

 async function loadGroups(more = false) {
  const signal = controller.current?.signal;
  if (!signal) return;
  const page = await readNamedGroups(api, { caseId, cursor: more ? groupsCursor : null, repeats: false, signal });
  signal.throwIfAborted();
  setGroupPage(previous => more && previous
    ? { ...page, items: mergePage(previous.items, page.items, item => item.group.id) }
    : page);
 }

 async function openGroup(id: string, more = false) {
  const page = await request<GroupDetail>("groups-get", { group_id: id, limit: 50, ...(more && membersCursor && { cursor: membersCursor }) });
  setGroupDetail(previous => more && previous ? { ...page, history: previous.history, items: mergePage(previous.items, page.items, item => item.case_id) } : page);
  if (!more) { setSelected([]); setTarget(""); }
 }

 async function loadHistory() {
  if (!group || !historyCursor) return;
  const page = await request<GroupDetail>("groups-get", { group_id: group.id, limit: 1, history_limit: 20, history_cursor: historyCursor });
  setGroupDetail(previous => previous && { ...previous, history: { ...page.history, items: mergePage(previous.history.items, page.history.items, item => item.id) } });
 }

 async function openOtherAudit(id: string, cursor?: string | null) {
  if (!cursor) setOtherAudit({ id, history: null });
  const page = await request<GroupDetail>("groups-get", {
   group_id: id, limit: 1, ...(cursor && { history_cursor: cursor }),
  });
  setOtherAudit(previous => ({
   id, history: cursor && previous?.history
    ? { ...page.history, items: mergePage(previous.history.items, page.history.items, item => item.id) } : page.history,
  }));
 }

 async function refresh() {
  const value = await request<Enrichment>("enrichment", { case_id: caseId });
  const groupId = value.local.group_id;
  setEnrichment(value);
  setGroupDetail(previous => previous?.group.id === groupId ? previous : null);
  setOtherAudit(previous => previous?.id === groupId ? null : previous);
  setSelected([]); setTarget(""); setCaseTarget("");
  setSimilarPage(null);
  setComparison(null);
  if (groupId) await openGroup(groupId);
 }

 useEffect(() => {
  const cancellation = new AbortController();
  controller.current = cancellation;
  void perform(refresh);
  return () => cancellation.abort();
 }, [caseId, userId]);

 async function findSimilar(more = false) {
  const page = await request<Page<Similar> & { coverage: Coverage }>("similar", { case_id: caseId, limit: 50, ...(more && similarCursor && { cursor: similarCursor }) });
  setSimilarPage(previous => more && previous ? { ...page, items: mergePage(previous.items, page.items, item => item.case_id) } : page);
 }

 async function save(operation: string, input: Record<string, unknown>) {
  const signal = controller.current?.signal;
  setPending({ operation, input }); onPending?.(true);
  try { await request(operation, input); }
  catch (failure) {
   if (signal?.aborted) return;
   if ((failure as BugHuntError).outcome === "not_accepted") {
    setPending(null); onPending?.(false); throw failure;
   }
   throw new Error("Исход запроса неизвестен. Повторите тот же запрос для сверки.");
  }
  setPending(null); onPending?.(false); setExplanation("");
  setGroupPage(null); setOtherAudit(null); setCaseTarget(""); setTarget("");
  if (operation === "membership-update" || operation === "proposal-resolve") {
   setGroupDetail(null); setSelected([]); setComparison(null);
  }
  await refresh();
 }

 async function revisions(ids: (string | null)[]) {
  const unique = [...new Set(ids.filter((id): id is string => !!id))].sort();
  return Promise.all(unique.map(async id => {
   const value = await request<GroupDetail>("groups-get", { group_id: id, limit: 1 });
   return { group_id: id, revision: value.group.revision };
  }));
 }

 async function moveCases(ids: string[], origin: string | null, destination: string | null, exclude: boolean) {
  const expected_revisions = await revisions([origin, destination]);
  await save("membership-update", {
   request_id: crypto.randomUUID(), case_ids: ids, target_group_id: destination,
   expected_revisions, explanation, exclude_from_auto: exclude,
  });
 }

 async function moveCase(removeExclusion = false) {
  if (!enrichment) return;
  const origin = enrichment.local.group_id;
  await moveCases([caseId], origin, removeExclusion ? origin : caseTarget || null, !removeExclusion);
 }

 async function compare(id: string, source: "search" | "proposal") {
  setComparison({ id, source, candidate: null });
  const candidate = await request<Detail>("get", { case_id: id, limit: 1 });
  setComparison({ id, source, candidate });
 }

 async function resolve(proposal: Proposal, decision: "accepted" | "rejected") {
  if (!enrichment) return;
  const candidate = decision === "accepted" ? await request<Enrichment>("enrichment", { case_id: proposal.candidate_case_id }) : null;
  const expected_revisions = candidate ? await revisions([enrichment.local.group_id, candidate.local.group_id]) : [];
  await save("proposal-resolve", { request_id: crypto.randomUUID(), proposal_id: proposal.id, decision, expected_revisions, explanation });
 }
 const allowed=!!explanation.trim()&&[...explanation].length<=4000&&!busy&&!pending;
 const types:Record<string,string>={suspected_defect:"Возможная ошибка",usage:"Использование",configuration:"Настройка",limitation:"Ограничение",transient:"Временный сбой",insufficient_evidence:"Недостаточно данных",unknown:"Неизвестно"};
 const impacts:Record<string,string>={critical:"Критическое",high:"Высокое",medium:"Среднее",low:"Низкое",unknown:"Неизвестно"};
 const states:Record<string,string>={pending:"В очереди",running:"Обрабатывается",ready:"Готово",succeeded:"Готово",waiting_dependency:"Ожидает зависимость",blocked_policy:"Внешняя обработка запрещена",input_too_large:"Слишком большой объём данных",outcome_unknown:"Результат неизвестен",failed:"Ошибка обработки",budget_exhausted:"Лимит исчерпан",complete:"Полное",partial:"Неполное",accepted:"Принято",rejected:"Отклонено",stale:"Устарело"};
 const branches:Record<string,string>={local:"Локальная обработка",embedding:"Поиск похожих",classification:"Предварительный анализ"};
 const stateLabel = (value: string | null) => value ? states[value] ?? value : "Неизвестно";
 const coverageText = (value: Coverage) => `В индексе ${value.indexed_reports} из ${value.total_reports} наблюдений`;
 const analysis=enrichment?.processing?.classifications[0];
 const legacy=enrichment?.classification?.payload;
 const machineLabels=analysis?.payload.labels??(legacy?.labels as Record<string,unknown>|undefined)??{};
 const effectiveLabels={...machineLabels,...enrichment?.override?.labels};
 const usesMachine=["suspected_type","suspected_impact"].some(key=>machineLabels[key]!==undefined&&enrichment?.override?.labels[key]===undefined);
 const typeLabel=typeof effectiveLabels.suspected_type==="string"?(types[effectiveLabels.suspected_type]??effectiveLabels.suspected_type):"Не указано";
 const impactLabel=typeof effectiveLabels.suspected_impact==="string"?(impacts[effectiveLabels.suspected_impact]??effectiveLabels.suspected_impact):"Не указано";
 const explain = reviewer && <label>Объяснение изменения
   <textarea value={explanation} disabled={busy || !!pending} maxLength={4000} onChange={event => setExplanation(event.target.value)} />
 </label>;
 const groupOptions = (except: string | null | undefined) => {
  const options = groupPage?.items.filter(item => item.group.id !== except).map(({ group, title, lastObserved }) => ({
   id: group.id,
   label: [title, observationCount(group.member_count), lastObserved && formatDate(lastObserved)].filter(Boolean).join(" · "),
  })) ?? [];
  return options.map(({ id, label }) => <option key={id} value={id}>
   {options.some(other => other.id !== id && other.label === label) ? `${label} · ${id.slice(0, 8)}` : label}
  </option>);
 };
 const moreGroups = (!groupPage || groupsCursor) && <Button variant="ghost" disabled={busy || !!pending}
   onClick={() => void perform(() => loadGroups(!!groupPage))}>
   {groupPage ? "Ещё группы" : "Загрузить существующие группы"}
 </Button>;
 return <section className="bh-related" aria-label="Связи и метки наблюдения" aria-busy={busy}>
  <div className="bh-inline-heading">
   <h3>Связи и метки</h3>
   <Button variant="ghost" disabled={busy || !!pending} onClick={() => void perform(refresh)}>Обновить</Button>
  </div>
  {error && <p role="alert" className="bh-error">{error}</p>}
  {pending && <Button disabled={busy} onClick={() => void perform(() => save(pending.operation, pending.input))}>Повторить тот же запрос</Button>}

  {!enrichment && busy && <p role="status" className="bh-muted">Загружаем связи…</p>}
  {enrichment && <>
   {enrichment.proposals.length > 0 && <section className="bh-related-section">
     <h3>Предложенные связи</h3>
     <p className="bh-muted">Проверьте действие и результат, прежде чем связывать наблюдения.</p>
     <ul className="bh-related-list">{enrichment.proposals.map(item => <li key={item.id}>
       <span>Сходство текста · {Math.round(item.score * 100)}%</span>
       <Button variant="outline" disabled={busy || !!pending} onClick={() => {
        if (comparison?.source === "proposal" && comparison.id === item.candidate_case_id && comparison.candidate) setComparison(null);
        else void perform(() => compare(item.candidate_case_id, "proposal"));
       }}>{comparison?.source === "proposal" && comparison.id === item.candidate_case_id && comparison.candidate ? "Свернуть сравнение" : "Сравнить наблюдения"}</Button>
       {comparison?.source === "proposal" && comparison.id === item.candidate_case_id && <div className="bh-proposal">
        {comparison.candidate ? <>
         <Comparison detail={detail} candidate={comparison.candidate} />
         <Button variant="ghost" disabled={!!pending} onClick={() => onOpen(item.candidate_case_id)}>Открыть предложенное наблюдение</Button>
         {reviewer && item.state === "pending" && <>
          {explain}
          <div className="bh-actions">
           <Button disabled={!allowed} onClick={() => void perform(() => resolve(item, "accepted"))}>Связать</Button>
           <Button variant="outline" disabled={!allowed} onClick={() => void perform(() => resolve(item, "rejected"))}>Отклонить связь</Button>
          </div>
         </>}
        </> : busy && <p role="status" className="bh-muted">Загружаем наблюдение…</p>}
       </div>}
     </li>)}</ul>
   </section>}
  <section className="bh-related-section">
   <h3>Повторы в группе</h3>
   {groupId && !group && !busy && <p className="bh-muted">Чтобы увидеть состав группы, обновите связи.</p>}
   {!groupId && <p className="bh-muted">У этого наблюдения пока нет группы.</p>}
   {group?.member_count === 1 && <p className="bh-muted">В группе одно наблюдение.</p>}
   {enrichment?.local.excluded_from_auto && <p className="bh-muted">Автогруппировка отключена для этого наблюдения.</p>}
   {enrichment && reviewer && <details className="bh-disclosure"><summary>Перенести наблюдение</summary>
     <label>Куда перенести<select value={caseTarget} disabled={!!pending} onChange={event => setCaseTarget(event.target.value)}>
       <option value="">В отдельную группу</option>{groupOptions(enrichment.local.group_id)}
     </select></label>
     {moreGroups}
     {explain}
     <div className="bh-actions">
       <Button disabled={!allowed} onClick={() => void perform(() => moveCase())}>Перенести</Button>
       {enrichment.local.excluded_from_auto && <Button variant="outline" disabled={!allowed}
         onClick={() => void perform(() => moveCase(true))}>Разрешить автогруппировку</Button>}
     </div>
   </details>}
   {group && <section className="bh-related-section">
    <ul className="bh-related-list">{members.filter(item => item.case_id !== caseId || reviewer && group.member_count > 1).map(item => <li key={item.case_id}>
      <div className="bh-actions">{reviewer && <input aria-label={"Выбрать " + item.title} type="checkbox" checked={selected.includes(item.case_id)} disabled={!!pending}
        onChange={event => setSelected(current => event.target.checked ? [...current, item.case_id] : current.filter(id => id !== item.case_id))} />}
      {item.case_id === caseId ? <span>{item.title} · открыто</span> : <button type="button" disabled={!!pending} onClick={() => onOpen(item.case_id)}>{item.title}</button>}</div>
      <small>{item.method === "exact" ? "Точное совпадение по признакам сбоя" : "Связано при разборе"}</small>
    </li>)}</ul>
    {membersCursor && <Button variant="outline" disabled={busy || !!pending} onClick={() => void perform(() => openGroup(group.id, true))}>Ещё наблюдения</Button>}
    {reviewer && !!selected.length && <div className="bh-related-section">
      <label>Куда перенести выбранные наблюдения<select value={target} disabled={!!pending} onChange={event => setTarget(event.target.value)}>
        <option value="">В отдельную группу</option>{groupOptions(group.id)}
      </select></label>
      {moreGroups}
      {explain}
      <Button disabled={!allowed || selected.length > 50} onClick={() => void perform(() => moveCases(selected, group.id, target || null, true))}>Перенести выбранные ({selected.length})</Button>
      {selected.length > 50 && <p className="bh-muted">За один раз можно перенести до 50 наблюдений</p>}
    </div>}
    <details className="bh-disclosure"><summary>История изменений группы</summary>
     <GroupAudit items={history} />
     {historyCursor && <Button variant="outline" disabled={busy || !!pending} onClick={() => void perform(() => loadHistory())}>Ещё записи</Button>}
    </details>
   </section>}
   <details className="bh-disclosure"><summary>История других групп</summary>
    {moreGroups}
    {groupPage && <label>Группа<select value={otherAudit?.id ?? ""} disabled={busy || !!pending} onChange={event => {
     const id = event.target.value;
     if (id) void perform(() => openOtherAudit(id));
     else setOtherAudit(null);
    }}><option value="">Выберите группу</option>{groupOptions(groupId)}</select></label>}
    {groupPage && !groupPage.next_cursor && !groupPage.items.some(item => item.group.id !== groupId) &&
     <p className="bh-muted">Других групп нет.</p>}
    {otherAudit?.history && <>
     <GroupAudit items={otherAudit.history.items} />
     {otherAudit.history.next_cursor && <Button variant="outline" disabled={busy || !!pending}
      onClick={() => void perform(() => openOtherAudit(otherAudit.id, otherAudit.history?.next_cursor))}>Ещё записи о группе</Button>}
    </>}
    {otherAudit && !otherAudit.history && !busy && <Button variant="outline" disabled={!!pending}
     onClick={() => void perform(() => openOtherAudit(otherAudit.id))}>Повторить загрузку истории</Button>}
   </details>
  </section>

   <section className="bh-related-section">
    <div className="bh-inline-heading"><h3>Похожие наблюдения</h3><Button variant="outline" disabled={busy || !!pending} onClick={() => void perform(() => findSimilar())}>Найти похожие</Button></div>
    {similarCoverage && <p className="bh-muted">{coverageText(similarCoverage)}</p>}
    {similarCoverage && !similar.length && <p className="bh-muted">Совпадений пока нет</p>}
    <ul className="bh-related-list">{similar.map(item => <li key={item.case_id}>
     <span>Сходство текста · {Math.round(item.score * 100)}%</span>
     <Button variant="outline" disabled={busy || !!pending} onClick={() => {
      if (comparison?.source === "search" && comparison.id === item.case_id && comparison.candidate) setComparison(null);
      else void perform(() => compare(item.case_id, "search"));
     }}>{comparison?.source === "search" && comparison.id === item.case_id && comparison.candidate ? "Свернуть сравнение" : "Сравнить наблюдения"}</Button>
     {comparison?.source === "search" && comparison.id === item.case_id && comparison.candidate && <div className="bh-proposal">
      <Comparison detail={detail} candidate={comparison.candidate} candidateLabel="Похожее наблюдение" />
      <Button variant="ghost" disabled={!!pending} onClick={() => onOpen(item.case_id)}>Открыть похожее наблюдение</Button>
     </div>}
    </li>)}</ul>
    {similarCursor && <Button variant="outline" disabled={busy || !!pending} onClick={() => void perform(() => findSimilar(true))}>Ещё похожие</Button>}
   </section>

   <details className="bh-disclosure">
    <summary>Предварительные метки и обработка</summary>
    <dl className="bh-facts">
      <div><dt>Предполагаемый тип</dt><dd>{typeLabel}</dd></div>
      <div><dt>Влияние</dt><dd>{impactLabel}</dd></div>
      <div><dt>Источник</dt><dd>{enrichment.override ? (usesMachine ? "Проверяющий и Jev" : "Проверяющий") : Object.keys(machineLabels).length ? "Jev" : "Метки пока нет"}</dd></div>
    </dl>
    {enrichment.override?.explanation && <p className="bh-text">{enrichment.override.explanation}</p>}
    <details className="bh-disclosure"><summary>Как обработано наблюдение</summary>
     <p>Локальная обработка · {stateLabel(enrichment.local.state)}</p>
     <p>Предварительный анализ · {stateLabel(enrichment.model_state)}</p>
     {enrichment.processing?.branches.map(item => <p key={item.branch}>
       {branches[item.branch] ?? item.branch} · {stateLabel(item.state)}{item.coverage && " · " + stateLabel(item.coverage)} · попыток {item.attempt_count}{item.code && " · " + item.code}
     </p>)}
     {enrichment.processing?.classifications.map(item => <div key={item.id}>
      <p>{item.payload.actual_model} · {formatDate(item.registered_at)} · Покрытие {stateLabel(item.payload.coverage)}</p>
      <p>Запрошена {item.payload.requested_model} · версия {item.model_revision} · профиль {item.profile_id} · вопросы {item.question_version} · проекция {item.projection_version}</p>
      {item.payload.excluded_fields.length > 0 && <p>Исключённые поля · {item.payload.excluded_fields.join(", ")}</p>}
      <pre className="bh-code">{JSON.stringify(item.payload.answers, null, 2)}</pre>
     </div>)}
     {!analysis && legacy && <pre className="bh-code">{JSON.stringify(legacy, null, 2)}</pre>}
    </details>
    {reviewer && <details className="bh-disclosure"><summary>Уточнить метку вручную</summary>
      <div className="bh-field-grid">
       <label>Предполагаемый тип<select value={kind} disabled={!!pending} onChange={event => setKind(event.target.value)}>{Object.entries(types).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
       <label>Предполагаемое влияние<select value={impact} disabled={!!pending} onChange={event => setImpact(event.target.value)}>{Object.entries(impacts).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
      </div>
      {explain}
      <Button disabled={!allowed} onClick={() => void perform(() => save("classification-override", {
        request_id: crypto.randomUUID(), case_id: caseId, expected_revision: enrichment.override?.revision ?? 0,
        labels: { suspected_type: kind, suspected_impact: impact }, explanation,
      }))}>Сохранить метку</Button>
    </details>}
   </details>
  </>}


 </section>;
}

function GroupAudit({ items }: { items: GroupHistory[] }) {
 if (!items.length) return <p className="bh-muted">Записей пока нет</p>;
 return <ol className="bh-timeline">{items.map(item => <li key={item.id}>
  <p className="bh-text">{item.explanation}</p>
  <small>{formatDate(item.registered_at)} · версия {item.old_revision} → {item.new_revision}</small>
 </li>)}</ol>;
}

function Comparison({ detail, candidate, candidateLabel = "Предложенное наблюдение" }: {
 detail: Detail; candidate: Detail; candidateLabel?: string;
}) {
 const comparison = useRef<HTMLDivElement>(null);
 useEffect(() => {
  comparison.current?.scrollIntoView({ block: "nearest" });
 }, [candidate.case.id]);
 return <div className="bh-proposal-comparison" ref={comparison}>
  {[{ label: "Текущее наблюдение", value: detail }, { label: candidateLabel, value: candidate }].map(({ label, value }) =>
   <section key={label} aria-label={label}>
    <p className="bh-muted">{label}</p>
    <h4>{value.case.title}</h4>
    <dl>{comparisonFields.map(([key, name]) => value.report.observation[key] &&
     <div key={key}><dt>{name}</dt><dd className="bh-text">{value.report.observation[key]}</dd></div>
    )}</dl>
   </section>
  )}
 </div>;
}
