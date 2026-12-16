// ABOUTME: Контракты очереди и общие подписи для наблюдений Bug Hunt.
// ABOUTME: Ручной просмотр и решение расследователя отображаются независимо.
export type ReviewState = "new" | "triaged" | "archived";
export type Summary = {
  id: string; owner_id: string; title: string; component_id: string; source: string;
  progress?: string; review_state: ReviewState; revision: number; registered_at: string;
};
export type Review = {
  id: string; explanation: string; old_state: ReviewState; new_state: ReviewState; registered_at: string;
};
export type Coverage = { state: string; indexed_reports: number; total_reports: number };
export type SearchRow = { case_id: string; title: string; snippet: string };
export type Page<T> = { total?: number; items: T[]; next_cursor: string | null };
export type Detail = {
  case: Summary;
  report: { id: string; observation: Record<string, string | null | string[]> };
  reviews: Page<Review>;
  investigation?: {
    recheck?: boolean; state: string; applicability: string; case_id?: string; id?: string;
    result?: {
      verdict: string; description: string; advice?: { kind: string; text: string };
      evidence: { source: string; observed_at: string; fact: string }[];
      scope: Record<string, string>;
    };
  };
};

export function canPrepareRemediation(detail: Detail) {
  const finding = detail.investigation;
  const result = finding?.result;
  if (detail.case.review_state === "archived" || finding?.recheck || !finding?.id || result?.verdict !== "confirmed" || !result.evidence.length) return false;
  if (result.evidence.some(item => item.source === "bug-hunt:current-functional-check")) return true;
  return ["commit_sha", "component_version", "deployment_revision"].every(key => {
    const reported = detail.report.observation[key];
    return typeof reported !== "string" || !reported.trim() || reported.trim().toLowerCase() === "unknown" || result.scope[key] === reported;
  });
}

export const states: Record<ReviewState, string> = { new: "Новое", triaged: "Разобрано", archived: "В архиве" };
export const sources: Record<string, string> = { codex: "Codex", hermes: "Hermes", web: "Веб" };
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const short = new Intl.DateTimeFormat("ru", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const full = new Intl.DateTimeFormat("ru", { dateStyle: "medium", timeStyle: "short" });
export function formatDate(value: string, compact = false) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : (compact ? short : full).format(date);
}

export function mergePage<T>(previous: T[], next: T[], key: (item: T) => string): T[] {
  const items = new Map(previous.map(item => [key(item), item]));
  for (const item of next) items.set(key(item), item);
  return [...items.values()];
}
