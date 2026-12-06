// ABOUTME: Показывает отдельные проверки наблюдения и их доказательства.
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { BugHuntError, type BugHuntRequest } from "./api";
import { formatDate, mergePage, type Page } from "./model";

const states: Record<string, string> = {
  queued: "В очереди", running: "Проверяется", waiting_dependency: "Ждёт доступности сервиса",
  blocked_policy: "Ограничено политикой", outcome_unknown: "Исход неизвестен",
  completed: "Проверка завершена", failed: "Проверка прервана из-за ошибки", cancelled: "Отменена",
};
const verdicts: Record<string, string> = {
  confirmed: "Дефект подтверждён", refuted: "Предположение опровергнуто", insufficient_evidence: "Недостаточно данных",
};
const reproductions: Record<string, string> = {
  reproduced: "Воспроизведено", not_reproduced: "Не воспроизведено", not_attempted: "Не запускалось",
  blocked: "Запуск ограничен", invalid_test: "Проверка непригодна",
};

type Run = { id: string; state: string; revision: number };
type Investigation = {
  investigation_id: string; state: string; code: string | null; executor: string; config_revision: string;
  model: { id: string; effort: string | null } | null;
  snapshot: { source: { commit: string } | null; cases: { case_id: string }[] };
  applicability: string; cancel_requested: boolean; manual_revision: number;
  results: { payload: {
    verdict: string; claim: string; expected: string; facts: string[]; missing: string[];
    limitations: string[]; reproduction_outcome: string; evidence_availability: string;
  } }[];
  reviews: { verdict: string; explanation: string; registered_at: string }[];
  evidence: { id: string; kind: string; sha256: string }[];
  effects: { id: string; kind: string; state: string; code: string | null }[];
};
type Mutation = { operation: string; input: Record<string, unknown> };
type Evidence = { id: string; text: string; next_offset: number | null };

export default function Verification({ request, caseId, reviewer, onPending }: {
  request: BugHuntRequest; caseId: string; reviewer: boolean; onPending: (pending: boolean) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [runs, setRuns] = useState<Page<Run> | null>(null);
  const [detail, setDetail] = useState<Investigation | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [disabled, setDisabled] = useState(false);
  const [evidence, setEvidence] = useState<Evidence | null>(null);
  const [reason, setReason] = useState("");
  const [reviewVerdict, setReviewVerdict] = useState("insufficient_evidence");
  const [pending, setPending] = useState<Mutation | null>(null);
  const [due, setDue] = useState<string | null>(null);
  const cancellation = useRef<AbortController | null>(null);

  const call = <T,>(operation: string, input: unknown) => request<T>("verification." + operation, input, cancellation.current?.signal);
  async function perform(action: () => Promise<void>) {
    if (cancellation.current?.signal.aborted) return;
    setBusy(true); setError("");
    try { await action(); }
    catch (failure) {
      if (cancellation.current?.signal.aborted) return;
      const error = failure as BugHuntError;
      if (error.code === "MANUAL_DISABLED" || error.code === "PAUSED") setDisabled(true);
      setError(error.message);
    } finally { if (!cancellation.current?.signal.aborted) setBusy(false); }
  }
  async function open(id: string) {
    const value = await call<Investigation>("get", { investigation_id: id });
    setDetail(value); setEvidence(null);
  }
  async function load(cursor?: string) {
    const value = await call<Page<Run> & { next_due_at: string | null }>("list", { case_id: caseId, limit: 20, ...(cursor && { cursor }) });
    setRuns(previous => cursor && previous ? { ...value, items: mergePage(previous.items, value.items, item => item.id) } : value);
    setDue(value.next_due_at);
    if (!cursor) {
      if (value.items.length) await open(value.items[0].id);
      else { setDetail(null); setEvidence(null); }
    }
  }

  useEffect(() => {
    if (!expanded) return;
    const controller = new AbortController();
    cancellation.current = controller;
    void perform(load);
    return () => controller.abort();
  }, [expanded, caseId, request]);

  async function mutate(mutation: Mutation) {
    await perform(async () => {
      setPending(mutation); onPending(true);
      try {
        await call(mutation.operation, mutation.input);
      } catch (failure) {
        if ((failure as BugHuntError).outcome === "not_accepted") {
          setPending(null); onPending(false);
          throw failure;
        }
        throw new Error("Исход запроса неизвестен. Повторите тот же запрос для сверки.");
      }
      setPending(null); onPending(false); setReason("");
      await load();
    });
  }
  function change(operation: string, input: Record<string, unknown>) {
    void mutate({ operation, input: { request_id: crypto.randomUUID(), ...input } });
  }
  function readEvidence(id: string, offset = 0) {
    if (detail) void perform(async () => setEvidence(await call<Evidence>("evidence.get", {
      investigation_id: detail.investigation_id, evidence_id: id, offset, limit: 4096,
    })));
  }
  const result = detail?.results[0]?.payload;
  const manual = detail?.reviews[0];
  const active = detail && !["completed", "failed", "cancelled"].includes(detail.state) && !detail.cancel_requested;

  return <details className="bh-card-section bh-disclosure" onToggle={event => { if (event.currentTarget.open) setExpanded(true); }}>
    <summary>Проверка воспроизведения</summary>
    {expanded && <section className="bh-verification" aria-busy={busy}>
      {error && <p role="alert" className="bh-error">{error}</p>}
      {due && <p className="bh-muted">Следующая плановая проверка · <time dateTime={due}>{formatDate(due)}</time></p>}
      {busy && !runs && <p role="status" className="bh-muted">Загружаем проверки…</p>}
      {runs?.items.length === 0 && <p className="bh-muted">Проверка ещё не запускалась</p>}
      <div className="bh-actions">
        <Button variant="outline" disabled={busy || !!pending} onClick={() => { setDisabled(false); void perform(load); }}>Обновить проверки</Button>
        {pending && <Button disabled={busy} onClick={() => void mutate(pending)}>Повторить тот же запрос</Button>}
      </div>
      {!!runs?.items.length && runs.items.length > 1 && <label>Проверка
        <select value={detail?.investigation_id ?? ""} disabled={busy || !!pending} onChange={event => void perform(() => open(event.target.value))}>
          <option value="" disabled>Выберите проверку</option>
          {runs.items.map(item => <option key={item.id} value={item.id}>Проверка {item.revision} · {states[item.state] ?? item.state}</option>)}
        </select>
      </label>}
      {runs?.next_cursor && <Button variant="outline" disabled={busy || !!pending} onClick={() => void perform(() => load(runs.next_cursor!))}>Показать ранние проверки</Button>}
      {detail && <>
        <strong>{states[detail.state] ?? detail.state}{detail.cancel_requested && " · Запрошена отмена"}</strong>
        {detail.applicability === "stale" && <p className="bh-muted">Вывод относится к прежнему составу группы.</p>}
        {manual && <div className="bh-diagnosis">
          <h4>Ручной вывод · {verdicts[manual.verdict] ?? manual.verdict}</h4>
          <p className="bh-text">{manual.explanation}</p>
        </div>}
        {result && <div className="bh-diagnosis">
          <h4>{verdicts[result.verdict] ?? result.verdict}</h4>
          <p className="bh-text">{result.claim}</p>
          <p className="bh-text">{result.expected}</p>
          <p className="bh-muted">{reproductions[result.reproduction_outcome] ?? result.reproduction_outcome}</p>
          {Boolean(result.facts.length || result.missing.length || result.limitations.length) && <details className="bh-disclosure">
            <summary>Факты, недостающие данные и ограничения</summary>
            {Object.entries({ "Факты": result.facts, "Чего не хватает": result.missing, "Ограничения": result.limitations }).map(([label, items]) => items.length > 0 &&
              <div key={label}><h4>{label}</h4><ul className="bh-bullets">{items.map((item, index) => <li key={index}>{item}</li>)}</ul></div>)}
          </details>}
        </div>}
        <details className="bh-disclosure"><summary>Версия, доказательства и выполненные шаги</summary>
          <dl className="bh-facts">
            <div><dt>Исполнитель</dt><dd>{detail.executor === "codex_app_server" ? "Codex" : "Providers"}</dd></div>
            {detail.model && <div><dt>Модель</dt><dd>{detail.model.id}{detail.model.effort && " / " + detail.model.effort}</dd></div>}
            <div><dt>Конфигурация</dt><dd>{detail.config_revision}</dd></div>
            <div><dt>Коммит</dt><dd><code>{detail.snapshot.source?.commit ?? "Не указан"}</code></dd></div>
            <div><dt>Наблюдений</dt><dd>{detail.snapshot.cases.length}</dd></div>
            {detail.code && <div><dt>Код</dt><dd><code>{detail.code}</code></dd></div>}
            {result && <div><dt>Доказательства</dt><dd>{result.evidence_availability === "available" ? "Доступны" : "Часть недоступна"}</dd></div>}
          </dl>
          <ul className="bh-related-list">{detail.evidence.map(item => <li key={item.id}>
            <button type="button" disabled={busy || !!pending} onClick={() => readEvidence(item.id)}>{item.kind} · {item.sha256.slice(0, 12)}</button>
          </li>)}</ul>
          {evidence && <div><pre className="bh-code">{evidence.text}</pre>
            {evidence.next_offset !== null && <Button variant="outline" disabled={busy} onClick={() => readEvidence(evidence.id, evidence.next_offset!)}>Следующий фрагмент</Button>}
          </div>}
          <ul className="bh-bullets">{detail.effects.map(item => <li key={item.id}>{item.kind} · {states[item.state] ?? item.state}{item.code && " · " + item.code}</li>)}</ul>
        </details>
      </>}
      {runs && !pending && <details className="bh-disclosure"><summary>Действия с проверкой</summary>
        <label>Основание запуска, отмены или ручного вывода
          <textarea value={reason} maxLength={4000} disabled={busy} onChange={event => setReason(event.target.value)} />
        </label>
        <div className="bh-actions">
          <Button variant="outline" disabled={busy || disabled} onClick={() => change("run.request", { target: { kind: "case", id: caseId }, ...(reason.trim() && { reason }) })}>Запросить проверку</Button>
          {active && <Button variant="outline" disabled={busy || !reason.trim()} onClick={() => change("cancel", { investigation_id: detail.investigation_id, reason })}>Запросить отмену</Button>}
        </div>
        {reviewer && detail && <div className="bh-related-section">
          <label>Ручной вывод<select disabled={busy} value={reviewVerdict} onChange={event => setReviewVerdict(event.target.value)}>
            {Object.entries(verdicts).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select></label>
          <Button variant="outline" disabled={busy || !reason.trim()} onClick={() => change("review", {
            investigation_id: detail.investigation_id, expected_revision: detail.manual_revision, verdict: reviewVerdict, explanation: reason,
          })}>Сохранить вывод</Button>
        </div>}
      </details>}
    </section>}
  </details>;
}
