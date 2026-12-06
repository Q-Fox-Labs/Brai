// ABOUTME: Читает группы с названиями из исходных наблюдений через действующее API.
import { BugHuntError, type BugHuntRequest } from "./api.ts";
import { formatDate, type Page } from "./model.ts";

export type Group = { id: string; revision: number; member_count: number; created_at: string };
export type GroupMember = { case_id: string; title: string; method: string; registered_at: string };
export type GroupHistory = { id: string; explanation: string; old_revision: number; new_revision: number; registered_at: string };
export type GroupDetail = Page<GroupMember> & { group: Group; history: Page<GroupHistory> };
export type NamedGroup = { group: Group; title: string; lastObserved: string | null };

const plural = new Intl.PluralRules("ru");
export function observationCount(count: number) {
  const form = plural.select(count);
  return `${count} ${form === "one" ? "наблюдение" : form === "few" ? "наблюдения" : "наблюдений"}`;
}

export async function readNamedGroups(request: BugHuntRequest, options: {
  caseId?: string; cursor?: string | null; repeats: boolean; signal: AbortSignal;
}): Promise<Page<NamedGroup>> {
  const { caseId, repeats, signal } = options;
  let cursor = options.cursor;
  const minimum = repeats ? 2 : 0;
  for (;;) {
    signal.throwIfAborted();
    const page = await request<Page<Group>>("groups-list", {
      ...(caseId && { case_id: caseId }), ...(cursor && { cursor }),
    }, signal);
    const items: NamedGroup[] = [];
    for (const candidate of page.items) {
      if (candidate.member_count < minimum) continue;
      signal.throwIfAborted();
      try {
        const preview = await request<GroupDetail>("groups-get", { group_id: candidate.id, limit: 1, history_limit: 1 }, signal);
        if (preview.group.member_count < minimum) continue;
        const latest = preview.items[0];
        items.push({
          group: preview.group,
          title: latest?.title ?? `Группа от ${formatDate(preview.group.created_at)}`,
          lastObserved: latest?.registered_at ?? null,
        });
      } catch (failure) {
        if (!(failure instanceof BugHuntError) || failure.code !== "NOT_FOUND") throw failure;
      }
    }
    if (items.length || !page.next_cursor) return { items, next_cursor: page.next_cursor };
    cursor = page.next_cursor;
  }
}
