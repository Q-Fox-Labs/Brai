// ABOUTME: Показывает повторы по названиям наблюдений и раскрывает состав в строке.
import { useEffect, useId, useState } from "react";
import { ArrowRight, ChevronRight, Layers } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { BugHuntRequest } from "./api";
import { observationCount, readNamedGroups, type GroupDetail, type NamedGroup } from "./group-list";
import { formatDate, mergePage, type Page } from "./model";

export function Repeats({ request, refresh, selected, locked, onOpen, onShowAll }: {
  request: BugHuntRequest; refresh: number; selected: string | null; locked: boolean;
  onOpen: (id: string) => void; onShowAll: () => void;
}) {
  const [page, setPage] = useState<Page<NamedGroup> | null>(null);
  const [more, setMore] = useState<{ refresh: number; cursor: string } | null>(null);
  const [retry, setRetry] = useState(0);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const cursor = more?.refresh === refresh ? more.cursor : null;
    setError(""); setBusy(true);
    if (!cursor) { setPage(null); setExpanded(null); }
    void readNamedGroups(request, { cursor, repeats: true, signal: controller.signal })
      .then(next => {
        if (controller.signal.aborted) return;
        setPage(previous => cursor && previous
          ? { ...next, items: mergePage(previous.items, next.items, item => item.group.id) }
          : next);
      })
      .catch((error: Error) => { if (!controller.signal.aborted) setError(error.message); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [request, refresh, more, retry]);

  return <section className="bh-repeats" aria-label="Повторы" aria-busy={busy}>
    {busy && !page && <p className="bh-repeat-message bh-muted" role="status">Ищем повторы в ваших наблюдениях…</p>}
    {error && <div className="bh-repeat-message">
      <p role="alert" className="bh-error">Не удалось загрузить повторы. {error}</p>
      <Button variant="outline" onClick={() => { setMore(null); setRetry(value => value + 1); }}>Загрузить снова</Button>
    </div>}
    {page && (
      page.items.length ? <ul className="bh-repeat-list">
        {page.items.map(item => <RepeatRow key={item.group.id} item={item}
          request={request} open={expanded === item.group.id} selected={selected}
          onToggle={() => setExpanded(expanded === item.group.id ? null : item.group.id)}
          locked={locked} onOpen={onOpen} />)}
      </ul> : !busy && !error && <div className="bh-repeat-empty">
        <span className="bh-repeat-icon"><Layers aria-hidden="true" /></span>
        <h2>Повторов пока нет</h2>
        <p>Здесь появятся группы из нескольких наблюдений. Отдельные обращения доступны в общем списке.</p>
        <Button variant="outline" onClick={onShowAll}>Все наблюдения <ArrowRight aria-hidden="true" /></Button>
      </div>
    )}
    {page?.next_cursor && !error && <div className="bh-repeat-message">
      <Button variant="outline" disabled={busy}
        onClick={() => { if (page.next_cursor) setMore({ refresh, cursor: page.next_cursor }); }}>
        {busy ? "Ищем ещё…" : "Показать ещё повторы"}
      </Button>
    </div>}
  </section>;
}

function RepeatRow({ item, request, open, selected, onToggle, locked, onOpen }: {
  item: NamedGroup; request: BugHuntRequest; open: boolean; selected: string | null;
  onToggle: () => void; locked: boolean; onOpen: (id: string) => void;
}) {
  const id = useId();
  return <li className="bh-repeat" data-expanded={open}>
    <button className="bh-repeat-toggle" type="button" aria-expanded={open} aria-controls={id} onClick={onToggle}>
      <Layers aria-hidden="true" className="bh-repeat-layer" />
      <span><strong>{item.title}</strong>{item.lastObserved && <time dateTime={item.lastObserved}>Последнее · {formatDate(item.lastObserved, true)}</time>}</span>
      <small>{observationCount(item.group.member_count)}</small>
      <ChevronRight className="bh-repeat-chevron" aria-hidden="true" />
    </button>
    <div id={id} hidden={!open}>
      {open && <RepeatMembers request={request} groupId={item.group.id} selected={selected} locked={locked} onOpen={onOpen} />}
    </div>
  </li>;
}

function RepeatMembers({ request, groupId, selected, locked, onOpen }: {
  request: BugHuntRequest; groupId: string; selected: string | null; locked: boolean; onOpen: (id: string) => void;
}) {
  const [page, setPage] = useState<GroupDetail | null>(null);
  const [paging, setPaging] = useState({ cursor: null as string | null, attempt: 0 });
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setBusy(true); setError("");
    void request<GroupDetail>("groups-get", {
      group_id: groupId, history_limit: 1, ...(paging.cursor && { cursor: paging.cursor }),
    }, controller.signal).then(next => {
      if (controller.signal.aborted) return;
      setPage(previous => paging.cursor && previous
        ? { ...next, items: mergePage(previous.items, next.items, member => member.case_id) } : next);
    }).catch((error: Error) => { if (!controller.signal.aborted) setError(error.message); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [request, groupId, paging]);

  return <div className="bh-repeat-members" aria-busy={busy}>
    {page && page.group.member_count < 2 && <p className="bh-muted">Состав изменился. Чтобы обновить список повторов, нажмите «Обновить повторы».</p>}
    {page?.items.length ? <ul>{page.items.map(member => <li key={member.case_id}>
      <button type="button" disabled={locked && selected !== member.case_id}
        aria-current={selected === member.case_id ? "true" : undefined} onClick={() => onOpen(member.case_id)}>
        <span>{member.title}</span><time dateTime={member.registered_at}>{formatDate(member.registered_at, true)}</time>
        <ArrowRight aria-hidden="true" />
      </button>
    </li>)}</ul> : busy && <p role="status" className="bh-muted">Загружаем обращения…</p>}
    {error && <div className="bh-repeat-message">
      <p className="bh-error" role="alert">{error}</p>
      <Button variant="outline" onClick={() => setPaging(previous => ({ cursor: null, attempt: previous.attempt + 1 }))}>Загрузить снова</Button>
    </div>}
    {page?.next_cursor && !error && <Button variant="ghost" disabled={busy} onClick={() => setPaging({ cursor: page.next_cursor, attempt: 0 })}>
      {busy ? "Загружаем…" : "Ещё обращения"}
    </Button>}
  </div>;
}
