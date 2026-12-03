// ABOUTME: Ищет в общей очереди через существующие операции Bug Hunt.
import { BugHuntError, type BugHuntRequest } from "./api.ts";
import { uuid, type Page, type ReviewState, type Summary } from "./model.ts";

export async function searchOperatorPage(request: BugHuntRequest, query: string, filters: QueueFilters, cursor: string | null, signal: AbortSignal): Promise<Page<Summary>> {
  const term = query.toLowerCase();
  if (uuid.test(term)) {
    try {
      const { case: item } = await request<{ case: Summary }>("get", { case_id: term, limit: 1 }, signal);
      const at = Date.parse(item.registered_at);
      const matches = (!filters.review_state || item.review_state === filters.review_state)
        && (!filters.component_id || item.component_id === filters.component_id)
        && (!filters.source || item.source === filters.source)
        && (!filters.registered_from || at >= Date.parse(filters.registered_from))
        && (!filters.registered_to || at <= Date.parse(filters.registered_to));
      return { items: matches ? [item] : [], next_cursor: null };
    } catch (error) {
      if (!(error instanceof BugHuntError) || error.code !== "NOT_FOUND") throw error;
      return { items: [], next_cursor: null };
    }
  }

  // Общий список использует фильтры и курсоры сервиса. Читаем следующую
  // страницу, только если загруженная страница целиком без совпадений.
  let next = cursor;
  for (;;) {
    signal.throwIfAborted();
    const page = await request<Page<Summary>>("operator-list", { filters, limit: 50, ...(next && { cursor: next }) }, signal);
    const items = page.items.filter(item => item.title.toLowerCase().includes(term));
    if (items.length || !page.next_cursor) return { items, next_cursor: page.next_cursor };
    next = page.next_cursor;
  }
}

export type QueueFilters = {
  review_state?: ReviewState; component_id?: string; source?: string;
  registered_from?: string; registered_to?: string;
};
