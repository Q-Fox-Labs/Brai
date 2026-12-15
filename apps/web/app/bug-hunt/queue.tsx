// ABOUTME: Показывает очередь, поиск и фильтры без смены выбранной карточки.
// ABOUTME: Ручной просмотр и решение расследователя отображаются независимо.
import { useEffect, useRef, useState } from "react";
import { Archive, ArrowDown, Check, ChevronRight, Inbox, RefreshCw, RotateCw, Search, SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { BugHuntError, type BugHuntRequest } from "./api";
import { OperatorStatistics } from "./operator";
import { Problems } from "./problems";
import { Repeats } from "./repeats";
import { searchOperatorPage, type QueueFilters } from "./queue-search";
import { formatDate, mergePage, sources, states, type Coverage, type Page, type ReviewState, type SearchRow, type Summary } from "./model";

type Filter = { component: string; source: string; from: string; to: string };
const noFilters: Filter = { component: "", source: "", from: "", to: "" };
const views = [
  { id: "active", label: "В работе", icon: Inbox },
  { id: "confirmed", label: "Подтверждены", icon: Check },
  { id: "recheck", label: "На перепроверке", icon: RotateCw },
  { id: "closed", label: "Архив", icon: Archive },
  { id: "", label: "Все заявки", icon: null },
] as const;
type View = typeof views[number]["id"];
const labels: Record<string,string> = {
  recheck:"Повторная проверка", pending:"В очереди", running:"Проверяется", failed:"Сбой проверки", outcome_unknown:"Сверка запуска",
  insufficient_evidence:"Нужна проверка", confirmed:"Подтверждено", fixed:"Исправлено",
  expected_behavior:"Штатно", obsolete:"Неактуально", superseded:"Уточнено", archived:"В архиве",
};

/** Статус текущей ревизии. Решение человека доступно отдельно в истории. */
export function Progress({ progress, review }: { progress?: string; review: ReviewState }) {
  const value = review === "archived" ? "archived" : progress;
  if (!value || !labels[value]) return <span className="bh-muted">Ручной статус · {states[review]}</span>;
  const state = ["recheck","failed","insufficient_evidence","outcome_unknown","pending"].includes(value) ? "new" :
    ["running","confirmed"].includes(value) ? "triaged" : "archived";
  return <span className="bh-status" data-state={state} title={`Ручной статус · ${states[review]}`}><span aria-hidden="true" />{labels[value]}</span>;
}

export function ReviewStatus({ state }: { state: ReviewState }) {
  return <span className="bh-status" data-state={state}><span aria-hidden="true" />{states[state]}</span>;
}

export function Queue({ admin, request, selected, onSelect, locked, refreshed, showGroups, onToggleGroups }: {
  admin: boolean; request: BugHuntRequest; selected: string | null; onSelect: (id: string) => void;
  locked: boolean; refreshed: number; showGroups: boolean; onToggleGroups: () => void;
}) {
  const [legacy, setLegacy] = useState(false);
  const [view, setView] = useState<View>("active");
  const [problems, setProblems] = useState(admin);
  const [briefs, setBriefs] = useState(false);
  const [noRecheck, setNoRecheck] = useState(false);
  const showingProblems = admin && problems && !showGroups;
  const [query, setQuery] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [draft, setDraft] = useState(noFilters);
  const [filters, setFilters] = useState(noFilters);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [filterError, setFilterError] = useState("");
  const [page, setPage] = useState<Page<Summary | SearchRow> | null>(null);
  const [coverage, setCoverage] = useState<Coverage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [more, setMore] = useState<{ key: string; cursor: string } | null>(null);
  const rows = useRef<HTMLUListElement>(null);
  const requestKey = JSON.stringify([view, submitted, filters, reload, refreshed]);
  const filterCount = Object.values(filters).filter(Boolean).length;

  useEffect(() => {
    if (showGroups || showingProblems) return;
    const controller = new AbortController();
    const isMore = more?.key === requestKey;
    setLoading(true);
    setError("");
    if (!isMore) { setPage(null); setCoverage(null); }
    const parameters: QueueFilters = {
      ...(filters.component && { component_id: filters.component }),
      ...(filters.source && { source: filters.source }),
      ...(filters.from && { registered_from: new Date(filters.from).toISOString() }),
      ...(filters.to && { registered_to: new Date(filters.to).toISOString() }),
    };
    const fullText = !admin && submitted;
    const operation = admin ? "operator-list" : fullText ? "search" : "list";
    const selectedCursor = isMore ? more.cursor : null;
    const response: Promise<Page<Summary | SearchRow> & { coverage?: Coverage }> = admin && submitted
      ? searchOperatorPage(request, submitted, parameters, selectedCursor, controller.signal)
      : request(operation, {
          ...(!fullText && !legacy && {stage: view || "all"}), filters: parameters, limit: 20, ...(selectedCursor && { cursor: selectedCursor }), ...(fullText && { query: submitted }),
        }, controller.signal);
    void response.then(next => {
      if (controller.signal.aborted) return;
      setPage(previous => isMore && previous
        ? { ...next, items: mergePage(previous.items, next.items, item => "case_id" in item ? item.case_id : item.id) }
        : next);
      setCoverage(next.coverage ?? null);
    }).catch((failure: Error) => {
      if (controller.signal.aborted) return;
      if (!legacy && !submitted && !selectedCursor && failure instanceof BugHuntError && failure.code === "INVALID_ARGUMENT") {
        if (view === "recheck") { setNoRecheck(true); setView("active"); }
        else { setLegacy(true); setView(""); }
        return;
      }
      setError(failure.message);
    })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [request, admin, legacy, view, submitted, filters, reload, refreshed, more, requestKey, showGroups, showingProblems]);

  function refresh() { setMore(null); setReload(value => value + 1); }
  function clearFilters() { setDraft(noFilters); setFilters(noFilters); setQuery(""); setSubmitted(""); setMore(null); setFilterError(""); }
  return <main className="bh-queue">
    <h1 className="sr-only">{admin ? "Bug Hunt" : "Наблюдения"}</h1>
    <div className="bh-queue-nav">
      <nav className="bh-views" aria-label="Разделы наблюдений">
        {admin && <button type="button" aria-pressed={showingProblems && !briefs} onClick={() => { setBriefs(false); setProblems(true); if (showGroups) onToggleGroups(); }}>Активные проблемы</button>}
        {admin && <button type="button" aria-pressed={showingProblems && briefs} onClick={() => {
          setBriefs(true); setProblems(true); if (showGroups) onToggleGroups();
        }}>К исправлению</button>}
        {views.filter(item => (!legacy || !item.id) && !(admin && item.id === "confirmed") && !(noRecheck && item.id === "recheck")).map(({ id, label, icon: Icon }) => <button key={id} type="button" aria-pressed={!showingProblems && !showGroups && view === id}
          onClick={() => { setProblems(false); if (showGroups) onToggleGroups(); if (view !== id) { setMore(null); setView(id); setQuery(""); setSubmitted(""); } }}>{Icon && <Icon aria-hidden="true" />}{label}</button>)}
        {admin && <button type="button" aria-pressed={showGroups} onClick={()=>{if(!showGroups)onToggleGroups();}}>Состояние Bug Hunt</button>}
        {!admin && <button type="button" aria-pressed={showGroups} onClick={() => { if (!showGroups) onToggleGroups(); }}>Повторы</button>}
      </nav>
      <Button variant="ghost" size="icon" title={showGroups ? (admin ? "Обновить состояние" : "Обновить повторы") : showingProblems ? "Обновить проблемы" : "Обновить очередь"}
        aria-label={showGroups ? (admin ? "Обновить состояние" : "Обновить повторы") : showingProblems ? "Обновить проблемы" : "Обновить очередь"} disabled={loading && !showGroups && !showingProblems} onClick={refresh}><RefreshCw /></Button>
    </div>
    {showGroups && admin && <OperatorStatistics request={request} refresh={reload+refreshed} />}
    {showGroups && !admin && <Repeats request={request} refresh={reload} selected={selected} locked={locked} onOpen={onSelect}
      onShowAll={() => { clearFilters(); setView(""); onToggleGroups(); }} />}
    {showingProblems && <Problems key={String(briefs)} briefs={briefs} request={request} refresh={reload+refreshed} onOpen={onSelect} locked={locked}/>}
    {!showGroups && !showingProblems && <>
      {noRecheck && !legacy && <p className="bh-query" role="status">Установленная версия сервиса пока не поддерживает очередь перепроверки.</p>}
      {view==="recheck" && <p className="bh-query">После установки или смены версии Bug Hunt проверяет исходное действие. Прежний результат остаётся в истории.</p>}
      {legacy && <p role="status" className="bh-query">Текущая версия сервиса показывает только ручной статус. Откройте карточку для просмотра расследования.</p>}
      <div className="bh-tools">
        <form className="bh-search" onSubmit={event => {
          event.preventDefault();
          const next = query.trim();
          if (next !== submitted) { setMore(null); setSubmitted(next); if (next) setView(""); }
          if (filtersOpen) setFiltersOpen(false);
        }}>
          <Search aria-hidden="true" />
          <input type="search" aria-label={admin ? "Заголовок или ID" : "Текст или код ошибки"} placeholder={admin ? "Заголовок или ID" : "Текст или код ошибки"} value={query} maxLength={500} onChange={event => {
            const value = event.target.value;
            setQuery(value);
            if (!value && submitted) { setMore(null); setSubmitted(""); }
          }} />
          <Button variant="secondary" type="submit">Найти</Button>
        </form>
        <Button variant="outline" aria-expanded={filtersOpen} aria-controls="bh-filters" onClick={() => setFiltersOpen(!filtersOpen)}>
          <SlidersHorizontal aria-hidden="true" /> Фильтры{filterCount > 0 && <span className="bh-count">{filterCount}</span>}
        </Button>
      </div>
      {filtersOpen && <form id="bh-filters" className="bh-filter-form" onSubmit={event => {
        event.preventDefault();
        if (draft.from && draft.to && draft.from > draft.to) { setFilterError("Начало периода должно быть раньше окончания."); return; }
        setFilterError(""); setMore(null); setFilters({ ...draft, component: draft.component.trim() }); setFiltersOpen(false);
      }}>
        <label>Компонент<input placeholder="Например, hermes" value={draft.component} maxLength={128} onChange={event => setDraft({ ...draft, component: event.target.value })} /></label>
        <label>Источник<select value={draft.source} onChange={event => setDraft({ ...draft, source: event.target.value })}>
          <option value="">Любой источник</option>{Object.entries(sources).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select></label>
        <label>С даты<input type="datetime-local" value={draft.from} onChange={event => setDraft({ ...draft, from: event.target.value })} /></label>
        <label>По дату<input type="datetime-local" value={draft.to} onChange={event => setDraft({ ...draft, to: event.target.value })} /></label>
        {filterError && <p className="bh-error" role="alert">{filterError}</p>}
        <div className="bh-actions"><Button type="submit">Применить</Button><Button type="button" variant="ghost" onClick={clearFilters}>Сбросить</Button></div>
      </form>}
      <section aria-label="Список наблюдений" aria-busy={loading} className="bh-results">
        <div className="bh-results-head">
          <span>Наблюдение</span>
          <span aria-live="polite">{loading && !page ? "Загрузка…" : page ? `Показано ${page.items.length}${page.total == null ? "" : " из " + page.total}` : ""}</span>
        </div>
        {locked && <p className="bh-query" role="status">Завершите запрос в открытой карточке, чтобы перейти к другому наблюдению</p>}
        {submitted && <p className="bh-query">Поиск по «{submitted}» {coverage && coverage.indexed_reports !== coverage.total_reports && <span> · В индексе {coverage.indexed_reports} из {coverage.total_reports}</span>}</p>}
        {error && <div className="bh-empty"><p className="bh-error" role="alert">{error}</p><Button variant="outline" onClick={refresh}>Загрузить заново</Button></div>}
        {!loading && !error && page?.items.length === 0 && <div className="bh-empty">
          <Inbox aria-hidden="true" />
          <h2>{filterCount || submitted ? "Ничего не найдено" : view === "active" ? "Очередь разбора пуста" : "Здесь пока пусто"}</h2>
          {filterCount || submitted ? <Button variant="outline" onClick={clearFilters}>Сбросить поиск и фильтры</Button>
            : view && <Button variant="outline" onClick={() => { setMore(null); setView(""); }}>Все наблюдения</Button>}
        </div>}
        <ul className="bh-list" ref={rows}>
          {page?.items.map(item => {
            const isSearch = "case_id" in item;
            const id = isSearch ? item.case_id : item.id;
            return <li key={id}><button type="button" aria-current={selected === id ? "true" : undefined} disabled={locked && selected !== id} onClick={() => onSelect(id)}
              onKeyDown={event => {
                const offset = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
                if (!offset) return;
                event.preventDefault();
                const buttons = Array.from(rows.current?.querySelectorAll("button") ?? []);
                buttons[buttons.indexOf(event.currentTarget) + offset]?.focus();
              }}>
              <span className="bh-row-text"><strong>{item.title}</strong>
                <span>{isSearch ? item.snippet : <><code>{item.component_id}</code><span aria-hidden="true"> / </span>{sources[item.source] ?? item.source}</>}</span>
              </span>
              {!isSearch && <span className="bh-row-meta"><Progress progress={item.progress} review={item.review_state} /><time dateTime={item.registered_at} title={formatDate(item.registered_at)}>{formatDate(item.registered_at, true)}</time></span>}
              <ChevronRight className="bh-row-arrow" aria-hidden="true" />
            </button></li>;
          })}
        </ul>
        {page?.next_cursor && !error && <div className="bh-more"><Button variant="outline" disabled={loading} onClick={() => { if (page.next_cursor) setMore({ key: requestKey, cursor: page.next_cursor }); }}>
          <ArrowDown aria-hidden="true" />{loading ? "Загружаем…" : "Показать ещё"}
        </Button></div>}
      </section>
    </>}
  </main>;
}
