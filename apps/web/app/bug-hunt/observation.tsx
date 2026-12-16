// ABOUTME: Показывает исходное наблюдение, происхождение и доступные файлы.
// ABOUTME: Ручной просмотр и решение расследователя отображаются независимо.
import { useEffect, useState, type ReactNode } from "react";
import { Clipboard, Download, FileText, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatDate, sources, states, uuid, type Detail } from "./model";
import { Progress, ReviewStatus } from "./queue";

const metadata = [
  ["error_code", "Код ошибки"], ["component_version", "Версия компонента"], ["commit_sha", "Коммит"],
  ["deployment_revision", "Версия установки"], ["client_occurred_at", "Время сбоя"], ["run_id", "ID запуска"],
  ["conversation_ref", "Ссылка на диалог"], ["supersedes_report_id", "Предыдущее наблюдение"],
];
const diagnosticStates: Record<string, string> = {
  pending: "Расследование ещё не началось", running: "Расследование идёт", failed: "Технический сбой расследования. Карточка в очереди на повтор",
  outcome_unknown: "Итог расследования пока неизвестен", unavailable: "Результат расследования недоступен",
};
export const verdicts: Record<string, string> = {
  confirmed: "Дефект подтверждён", expected_behavior: "Ожидаемое поведение",
  superseded: "Заменено уточнением источника", obsolete: "Неактуально для проверенной установки",
  fixed: "Исправлено в проверенной версии", insufficient_evidence: "Нужна повторная проверка",
};
const adviceLabels: Record<string, string> = { correct_path: "Как выполнить действие", workaround: "Обходной путь", stop: "Когда стоит остановиться" };

function followUp(detail:Detail) {
 const observation=detail.report.observation;
 const versioned=["commit_sha","component_version","deployment_revision"].some(key=>{
  const value=observation[key];
  return typeof value==="string" && value.trim() && value.trim().toLowerCase()!=="unknown";
 });
 const correlated=typeof observation.run_id==="string" && uuid.test(observation.run_id) &&
  typeof observation.error_code==="string" && /^[A-Z][A-Z0-9_:.\-]{2,95}$/.test(observation.error_code);
 const component=detail.case.component_id!=="unknown";
 if (correlated && component) return "Bug Hunt проверяет журнал по ID операции и коду ошибки при каждом плановом разборе.";
 if (versioned && component) return "Для поиска в журнале не хватает кода ошибки или ID операции. Bug Hunt подхватит доказанный вывод по точному повтору в этой версии.";
 return "По сохранённым сведениям связать этот случай с проверенным событием нельзя. " +
  (!component ? "В карточке не указан компонент." : "Для сопоставления не хватает версии и привязки к записи журнала.");
}

export function investigationFact(item:{source:string;fact:string}) {
  if (item.source === "operator:retirement-attestation:v1") return "Оператор установки подтвердил это заключение.";
  if (item.source === "operator:installed-component-inventory") {
    try {
      const receipt=JSON.parse(item.fact);
      if (receipt.component_installed === false && typeof receipt.component === "string" && typeof receipt.source_sha === "string")
        return `Компонент ${receipt.component} отсутствует в составе ${receipt.environment} на версии ${receipt.source_sha}.`;
    } catch { /* Preserve the original evidence text. */ }
  }
  return item.fact;
}

export function Diagnosis({ detail, onSelect }: { detail: Detail; onSelect: (id: string) => void }) {
  const diagnosis = detail.investigation;
  const result = diagnosis?.result;
  const lastReview = detail.reviews.items[0];
  const status = detail.case.review_state === "archived" && diagnosis?.state === "failed"
    ? "Последняя попытка завершилась техническим сбоем"
    : diagnosis?.state === "pending" && detail.case.review_state !== "new"
    ? "Для текущей версии наблюдения вывода нет"
    : diagnosticStates[diagnosis?.state ?? ""] ?? "Пока нет вывода";
  return <section className="bh-card-section" aria-label="Результат расследования">
    <h3>{diagnosis?.recheck ? "На перепроверке" : "Результат расследования"}</h3>
    {diagnosis?.recheck && <p className="bh-muted">Bug Hunt проверит исходное действие на установленной версии. Ниже приведён предыдущий вывод.</p>}
    {lastReview && <div className="bh-last-review">
      <h4>Последнее решение проверяющего</h4>
      <p className="bh-text">{lastReview.explanation}</p>
    </div>}
    {diagnosis?.case_id && diagnosis.applicability === "similar" && <div className="bh-diagnosis">
      <p>Есть разбор похожего наблюдения. Сверьте условия, прежде чем использовать его вывод.</p>
      <Button variant="outline" onClick={() => onSelect(diagnosis.case_id!)}>Открыть связанное наблюдение</Button>
    </div>}
    {result ? <div className="bh-diagnosis">
      <h4>{verdicts[result.verdict] ?? result.verdict}</h4>
      {diagnosis?.applicability === "exact" && <p className="bh-muted">Вывод для совпадающего наблюдения</p>}
      <p className="bh-text">{result.description}</p>
      {result.verdict==="superseded" && result.evidence.map(e=>/^bug-hunt:successor:([0-9a-f-]{36})$/.exec(e.source)?.[1]).filter(Boolean).map(id=>
        <Button key={id} variant="outline" onClick={()=>onSelect(id!)}>Открыть уточнённую заявку</Button>)}
      {result.verdict === "insufficient_evidence" && detail.case.review_state !== "archived" &&
        <p className="bh-muted">{followUp(detail)}</p>}
      {!diagnosis?.recheck && result.advice && <><h4>{adviceLabels[result.advice.kind] ?? "Рекомендация"}</h4><p className="bh-text">{result.advice.text}</p></>}
      <details className="bh-disclosure">
        <summary>Условия и факты</summary>
        <dl className="bh-facts">
          {metadata.map(([key, label]) => result.scope[key] && <div key={key}><dt>{label}</dt><dd><code>{result.scope[key]}</code></dd></div>)}
        </dl>
        <ul className="bh-bullets">{result.evidence.map((item, index) => <li key={index}>
          <p className="bh-text">{investigationFact(item)}</p><small>{item.source} · {formatDate(item.observed_at)}</small>
        </li>)}</ul>
      </details>
    </div> : <p className="bh-muted">{status}</p>}
  </section>;
}

function ownProgress({ investigation }: Detail) {
  if (investigation?.recheck) return "recheck";
  if (investigation?.applicability === "investigated") return investigation.result?.verdict;
  return investigation?.state === "processed" ? "insufficient_evidence" : investigation?.state;
}

export function CardReference({ detail }: { detail: Detail }) {
  return <header className="bh-card-reference">
    <Progress progress={ownProgress(detail)} review={detail.case.review_state} />
    <h2>{detail.case.title}</h2>
  </header>;
}

export function Observation({ detail, userId, reload, refreshing, admin, diagnosis }: {
  detail: Detail; userId: string; reload: () => void; refreshing: boolean; admin: boolean; diagnosis: ReactNode;
}) {
  const [copyStatus, setCopyStatus] = useState("");
  const card = detail.case;
  const observation = detail.report.observation;
  const attachments = Array.isArray(observation.evidence_artifact_ids) ? observation.evidence_artifact_ids : [];
  async function copy() {
    const link = new URL(location.pathname, location.origin);
    link.searchParams.set("case", card.id);
    try { await navigator.clipboard.writeText(link.href); setCopyStatus("Скопировано"); }
    catch { setCopyStatus("Не удалось скопировать"); }
  }
  return <>
    <header className="bh-card-heading">
      <div className="bh-card-meta"><Progress progress={ownProgress(detail)} review={card.review_state} /><span><code>{card.component_id}</code> / {sources[card.source] ?? card.source}</span></div>
      <h2>{card.title}</h2>
      <div className="bh-card-meta">
        <time dateTime={card.registered_at}>{formatDate(card.registered_at)}</time>
        <div className="bh-actions">
          <span className="bh-muted" role="status">{copyStatus}</span>
          <Button variant="ghost" size="icon" title="Скопировать ссылку" aria-label="Скопировать ссылку" onClick={() => void copy()}><Clipboard /></Button>
          <Button variant="ghost" size="icon" title="Обновить карточку" aria-label="Обновить карточку" disabled={refreshing} onClick={reload}><RefreshCw /></Button>
        </div>
      </div>
    </header>
    {diagnosis}
    <section className="bh-card-section bh-comparison" aria-label="Результат наблюдения">
      <div><h3>Что произошло</h3><p className="bh-text">{observation.observed}</p></div>
      <div><h3>Что ожидалось</h3><p className="bh-text">{observation.expected}</p></div>
    </section>
    <section className="bh-card-section">
      <h3>Действие и условия</h3><p className="bh-text">{observation.operation}</p>
      {observation.steps && <p className="bh-text bh-muted">{observation.steps}</p>}
    </section>
    <section className="bh-card-section">
      <details className="bh-disclosure">
        <summary>Технические данные</summary>
        <dl className="bh-facts">
          <div><dt>ID наблюдения</dt><dd><code>{card.id}</code></dd></div>
          <div><dt>ID регистрации</dt><dd><code>{detail.report.id}</code></dd></div>
          {admin && <div><dt>Владелец</dt><dd><code>{card.owner_id}</code></dd></div>}
          <div><dt>Версия карточки</dt><dd>{card.revision}</dd></div>
          {metadata.map(([key, label]) => observation[key] && <div key={key}><dt>{label}</dt><dd><code>{observation[key]}</code></dd></div>)}
        </dl>
        {observation.diagnostic_text && <pre className="bh-code">{observation.diagnostic_text}</pre>}
      </details>
    </section>
    {attachments.length > 0 && <section className="bh-card-section">
      <h3>Вложения <span className="bh-muted">{attachments.length}</span></h3>
      <ul className="bh-file-list">{attachments.map((id, index) => <li key={id}>
        <FileText aria-hidden="true" /><span>Файл {index + 1}</span>
        {card.owner_id === userId ? <EvidenceLink caseId={card.id} artifactId={id} userId={userId} index={index} /> : <small>Доступен владельцу</small>}
      </li>)}</ul>
    </section>}
  </>;
}

function EvidenceLink({ caseId, artifactId, userId, index }: { caseId: string; artifactId: string; userId: string; index: number }) {
  const url = "/api/bug-hunt/evidence?" + new URLSearchParams({ case_id: caseId, artifact_id: artifactId, account: userId });
  const [status, setStatus] = useState("loading");
  useEffect(() => {
    const controller = new AbortController();
    void fetch(url, { method: "HEAD", cache: "no-store", signal: controller.signal })
      .then(response => { if (!controller.signal.aborted) setStatus(response.ok ? "ready" : "unavailable"); })
      .catch(() => { if (!controller.signal.aborted) setStatus("unavailable"); });
    return () => controller.abort();
  }, [url]);
  return status === "ready" ? <a href={url} target="_blank" rel="noopener noreferrer" aria-label={`Скачать файл ${index + 1}`}><Download aria-hidden="true" /> Скачать</a>
    : <small>{status === "loading" ? "Проверяем доступ…" : "Файл недоступен"}</small>;
}

export function ReviewHistory({ detail, loading, onMore }: { detail: Detail; loading: boolean; onMore: () => void }) {
  return <section className="bh-card-section">
    <h3>История разбора</h3>
    {!detail.reviews.items.length && <p className="bh-muted">Решений по этому наблюдению пока нет</p>}
    <ol className="bh-timeline">{detail.reviews.items.map(review => <li key={review.id}>
      <div className="bh-card-meta"><ReviewStatus state={review.new_state} /><time dateTime={review.registered_at}>{formatDate(review.registered_at)}</time></div>
      <p className="bh-text">{review.explanation}</p>
      <small>Прежнее состояние · {states[review.old_state]}</small>
    </li>)}</ol>
    {detail.reviews.next_cursor && <Button variant="outline" disabled={loading} onClick={onMore}>Показать ещё решения</Button>}
  </section>;
}
