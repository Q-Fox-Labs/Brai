"use client";
// ABOUTME: Объединяет очередь и карточку Bug Hunt в общей рабочей оболочке Brai.
import { useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Archive, Check, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import WorkspaceFrame from "../shell/workspace-frame";
import { BugHuntError, useBugHuntApi } from "./api";
import { mergePage, uuid, type Detail, type ReviewState } from "./model";
import { CardReference, Diagnosis, Observation, ReviewHistory } from "./observation";
import { Queue } from "./queue";
import Systematization from "./systematization";
import Verification from "./verification";
import "./styles.css";

const choices = {
  triaged: { label: "Отметить разобранным", icon: Check, explanation: "Что выяснили по этому наблюдению?" },
  archived: { label: "В архив", icon: Archive, explanation: "Почему наблюдение можно убрать из очереди?" },
  new: { label: "Вернуть в работу", icon: RotateCcw, explanation: "Почему наблюдение нужно разобрать снова?" },
};
type Decision = { request_id: string; case_id: string; expected_revision: number; review_state: ReviewState; explanation: string };
const unknownDecision = "Результат сохранения неизвестен. Уточните его повтором того же запроса.";

function savedDecision(key: string): Decision | null {
  try {
    const input = JSON.parse(sessionStorage.getItem(key) ?? "null") as Decision | null;
    return input && uuid.test(input.case_id) && uuid.test(input.request_id) && Number.isSafeInteger(input.expected_revision)
      && Object.hasOwn(choices, input.review_state) && typeof input.explanation === "string" && input.explanation.trim() ? input : null;
  } catch { return null; }
}

export default function BugHuntScreen({ userId, onUnauthorized, admin = false }: {
  userId: string; onUnauthorized: () => void; admin?: boolean;
}) {
  const request = useBugHuntApi(userId, onUnauthorized);
  const decisionKey = "brai.bug-hunt.review." + userId;
  const [reviewer, setReviewer] = useState(false);
  const [rightsError, setRightsError] = useState("");
  const [rightsCheck, setRightsCheck] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const [openCount, setOpenCount] = useState(0);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [detailError, setDetailError] = useState("");
  const [loading, setLoading] = useState(false);
  const [refreshed, setRefreshed] = useState(0);
  const [groups, showGroups] = useState(false);
  const [decision, setDecision] = useState<ReviewState | null>(null);
  const [explanation, setExplanation] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [pending, setPending] = useState<Decision | null>(null);
  const [decisionError, setDecisionError] = useState("");
  const [notice, setNotice] = useState("");
  const cardRequest = useRef<AbortController | null>(null);
  const lifetime = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const [verificationPending, setVerificationPending] = useState(false);
  const [relatedPending, setRelatedPending] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const unresolved = admin ? savedDecision(decisionKey) : null;
    if (unresolved) {
      setPending(unresolved);
      setExplanation(unresolved.explanation);
      setDecisionError(unknownDecision);
    }
    const id = unresolved?.case_id ?? new URLSearchParams(location.search).get("case");
    if (id && uuid.test(id)) {
      setSelected(id.toLowerCase()); setOpened(id.toLowerCase()); setOpenCount(1);
    }
    return () => { controller.abort(); cardRequest.current?.abort(); };
  }, [admin, decisionKey]);

  useEffect(() => {
    const controller = new AbortController();
    setRightsError("");
    void request<{ reviewer: boolean }>("capabilities", {}, controller.signal)
      .then(value => { if (!controller.signal.aborted) { setReviewer(value.reviewer); if (admin && !value.reviewer) setRightsError("Доступ к очереди есть у администраторов и создателя."); } })
      .catch((failure: Error) => { if (!controller.signal.aborted) setRightsError(failure.message); });
    return () => controller.abort();
  }, [admin, request, rightsCheck]);

  async function loadDetail(id: string, cursor?: string) {
    cardRequest.current?.abort();
    const controller = new AbortController();
    cardRequest.current = controller;
    setLoading(true); setDetailError("");
    try {
      const value = await request<Detail>("get", { case_id: id, limit: 10, ...(cursor && { cursor }) }, controller.signal);
      if (controller.signal.aborted) return;
      if (!admin && value.case.owner_id !== userId) throw new BugHuntError("NOT_FOUND");
      setDetail(previous => cursor && previous
        ? { ...previous, reviews: { ...value.reviews, items: mergePage(previous.reviews.items, value.reviews.items, item => item.id) } }
        : value);
    } catch (failure) {
      if (!controller.signal.aborted) setDetailError((failure as Error).message);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  useEffect(() => {
    if (selected && (!admin || reviewer)) void loadDetail(selected);
    return () => cardRequest.current?.abort();
  }, [selected, request, admin, reviewer]);

  function select(id: string) {
    if (selected !== id) {
      if (verificationPending || relatedPending) return;
      if (pending || writing.current) {
        setNotice("Сначала уточните результат сохранения.");
        setOpened(selected); setOpenCount(value => value + 1);
        return;
      }
      cardRequest.current?.abort();
      setDetail(null); setDetailError(""); setDecision(null); setNotice(""); setSelected(id);
    }
    setOpened(id);
    setOpenCount(value => value + 1);
  }

  function beginDecision(target: ReviewState) {
    setDecision(target); setExplanation(""); setDecisionError(""); setNotice("");
  }

  function recordPending(input: Decision | null) {
    setPending(input);
    try {
      if (input) sessionStorage.setItem(decisionKey, JSON.stringify(input));
      else sessionStorage.removeItem(decisionKey);
    } catch { /* Повтор в открытой карточке доступен без хранилища. */ }
  }

  async function submit(target: ReviewState) {
    const controller = lifetime.current;
    if (!detail || !controller || controller.signal.aborted || writing.current
      || (!pending && (!explanation.trim() || loading || detailError || !decisionStillAvailable))) return;
    const input = pending ?? {
      request_id: crypto.randomUUID(), case_id: detail.case.id,
      expected_revision: detail.case.revision, review_state: target, explanation: explanation.trim(),
    };
    writing.current = true;
    recordPending(input); setSubmitting(true); setDecisionError("");
    try {
      await request("review", input, controller.signal);
      if (controller.signal.aborted) return;
      recordPending(null); setDecision(null); setNotice("Решение сохранено");
      setRefreshed(value => value + 1);
      await loadDetail(input.case_id);
    } catch (failure) {
      if (controller.signal.aborted) return;
      const error = failure as BugHuntError;
      if (error.outcome === "not_accepted") {
        recordPending(null);
        setDecisionError(error.message);
        if (error.code === "REVISION_CONFLICT") {
          setRefreshed(value => value + 1);
          await loadDetail(input.case_id);
        }
      } else {
        setDecisionError(unknownDecision);
      }
    } finally {
      writing.current = false;
      if (!controller.signal.aborted) setSubmitting(false);
    }
  }

  const current = detail?.case.id === selected ? detail : null;
  const cardFallback = <div className="bh-empty">
    {detailError ? <><p className="bh-error" role="alert">{detailError}</p><Button variant="outline" onClick={() => { if (selected) void loadDetail(selected); }}>Загрузить снова</Button></>
      : <p role="status">Загружаем наблюдение…</p>}
  </div>;

  const canDecide = admin && reviewer && current;
  const targets: ReviewState[] = current?.case.review_state === "new" ? ["triaged", "archived"]
    : current?.case.review_state === "triaged" ? ["archived"] : ["new"];
  const decisionStillAvailable = !decision || targets.includes(decision);
  const reviewActions = canDecide && <div className="bh-review-bar">
    <div className="bh-actions">
      {pending ? <Button onClick={() => setDecision(pending.review_state)}>Уточнить решение</Button>
        : targets.map(target => {
          const action = choices[target];
          return <Button key={target} variant={target === "archived" ? "outline" : "default"} disabled={submitting || loading || !!detailError} onClick={() => beginDecision(target)}>
            <action.icon aria-hidden="true" />{action.label}
          </Button>;
        })}
    </div>
    {notice && <p className="bh-muted" role="status">{notice}</p>}
    {detailError && <p role="alert" className="bh-error">{detailError}</p>}
  </div>;

  return <>
    <WorkspaceFrame section={admin ? "admin-bug-hunt" : "bug-hunt"} userId={userId} title={admin ? "Администрирование" : "Наблюдения о сбоях"}
      rightCloseLabel="К очереди" rightTabOnOpen={verificationPending || relatedPending ? undefined : "observation"} openRightSignal={opened ? opened + ":" + openCount : null} onRightClose={() => setOpened(null)}
      tabs={selected ? [
        { id: "observation", label: "Карточка", content: current ? <article className="bh-card" key={current.case.id}>
          <Observation detail={current} userId={userId} admin={admin} refreshing={loading} reload={() => void loadDetail(current.case.id)} />
          {reviewActions}
        </article> : cardFallback },
        { id: "diagnostic", label: "Диагностика", content: current ? <div className="bh-card" key={current.case.id}>
          <CardReference detail={current} />
          <Diagnosis detail={current} onSelect={select} />
          {current.case.owner_id === userId
            ? <Verification request={request} caseId={current.case.id} reviewer={admin && reviewer} onPending={setVerificationPending} />
            : <section className="bh-card-section"><h3>Проверка воспроизведения</h3>
                <p className="bh-muted">Ход проверки и её материалы видит владелец наблюдения.</p>
              </section>}
        </div> : cardFallback },
        { id: "related", label: "Связи", content: current ? <div className="bh-card" key={current.case.id}>
          <CardReference detail={current} />
          <Systematization userId={userId} reviewer={admin && reviewer} caseId={current.case.id} onOpen={select} onUnauthorized={onUnauthorized} onPending={setRelatedPending} />
        </div> : cardFallback },
        { id: "history", label: "История", content: current ? <div className="bh-card">
          <CardReference detail={current} />
          <ReviewHistory detail={current} loading={loading} onMore={() => void loadDetail(current.case.id, current.reviews.next_cursor ?? undefined)} />
          {detailError && <p role="alert" className="bh-error">{detailError}</p>}
        </div> : cardFallback },
      ] : []}>
      {admin && !reviewer ? <main className="bh-empty">
        {rightsError ? <><p className="bh-error" role="alert">{rightsError}</p><Button variant="outline" onClick={() => setRightsCheck(value => value + 1)}>Проверить доступ</Button></>
          : <p role="status">Проверяем доступ к очереди…</p>}
      </main> : <>
        <Queue admin={admin} request={request} selected={selected} onSelect={select} locked={verificationPending || relatedPending} refreshed={refreshed} showGroups={groups} onToggleGroups={() => showGroups(value => !value)} />
        {groups && <div className="bh-personal-groups"><Systematization userId={userId} reviewer={false} caseId={null} onOpen={select} onUnauthorized={onUnauthorized} /></div>}
      </>}
    </WorkspaceFrame>
    <Dialog.Root open={decision !== null} onOpenChange={open => { if (!open && !submitting) setDecision(null); }}>
      {decision && <Dialog.Portal>
        <Dialog.Overlay className="bh-dialog-backdrop" />
        <Dialog.Content className="bh-dialog">
          <Dialog.Title>{choices[decision].label}</Dialog.Title>
          <Dialog.Description>{current?.case.title}</Dialog.Description>
          <form onSubmit={event => { event.preventDefault(); void submit(decision); }}>
            <label>Объяснение решения<textarea value={explanation} placeholder={choices[decision].explanation} maxLength={4000} required disabled={submitting || !!pending}
              onChange={event => setExplanation(event.target.value)} /></label>
            {decisionError && <p role="alert" className="bh-error">{decisionError}</p>}
            {!pending && !decisionStillAvailable && <p role="status" className="bh-muted">Состояние карточки изменилось. Закройте окно и выберите доступное действие.</p>}
            {!pending && detailError && <p role="alert" className="bh-error">{detailError}</p>}
            <div className="bh-actions">
              {!pending && detailError && <Button type="button" variant="outline" disabled={loading} onClick={() => { if (selected) void loadDetail(selected); }}>Обновить карточку</Button>}
              <Button type="submit" disabled={submitting || (!pending && (!explanation.trim() || loading || !!detailError || !decisionStillAvailable))}>{submitting ? "Сохраняем…" : pending ? "Повторить тот же запрос" : "Сохранить решение"}</Button>
              <Dialog.Close asChild><Button type="button" variant="ghost" disabled={submitting}>Закрыть</Button></Dialog.Close>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>}
    </Dialog.Root>
  </>;
}
