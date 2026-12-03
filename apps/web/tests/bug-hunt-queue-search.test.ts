// ABOUTME: Проверяет поиск общей очереди через существующую пагинацию и права.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BugHuntError, type BugHuntRequest } from "../app/bug-hunt/api.ts";
import type { Summary } from "../app/bug-hunt/model.ts";
import { searchOperatorPage } from "../app/bug-hunt/queue-search.ts";

const caseId = "113e41c2-c126-488c-a58e-479a53a17c08";
const entry: Summary = {
  id: caseId, owner_id: "owner", title: "Экспорт не завершился", component_id: "web",
  source: "web", review_state: "new", revision: 1, registered_at: "2026-12-03T22:00:00Z",
};

test("operator title search preserves server filters, skips empty pages and returns the matching cursor", async () => {
  const calls: unknown[] = [];
  const request: BugHuntRequest = async <T>(operation: string, input: unknown) => {
    assert.equal(operation, "operator-list");
    calls.push(input);
    return (calls.length === 1
      ? { items: [{ ...entry, title: "Другое наблюдение" }], next_cursor: "second" }
      : { items: [entry], next_cursor: "third" }) as T;
  };
  const filters = { component_id: "web", source: "web" };
  const page = await searchOperatorPage(request, "ЭКСПОРТ", filters, null, new AbortController().signal);
  assert.deepEqual(page, { items: [entry], next_cursor: "third" });
  assert.deepEqual(calls, [{ filters, limit: 50 }, { filters, limit: 50, cursor: "second" }]);
});

test("operator ID search keeps the active filters and treats an unavailable ID as empty", async () => {
  const request: BugHuntRequest = async <T>(operation: string, input: unknown) => {
    assert.equal(operation, "get");
    assert.deepEqual(input, { case_id: caseId, limit: 1 });
    return { case: entry } as T;
  };
  const signal = new AbortController().signal;
  assert.deepEqual(await searchOperatorPage(request, caseId.toUpperCase(), { review_state: "new" }, null, signal), { items: [entry], next_cursor: null });
  assert.deepEqual(await searchOperatorPage(request, caseId, { review_state: "archived" }, null, signal), { items: [], next_cursor: null });
  await assert.rejects(searchOperatorPage(async () => { throw new BugHuntError("FORBIDDEN"); }, caseId, {}, null, signal), { code: "FORBIDDEN" });
  assert.deepEqual(await searchOperatorPage(async () => { throw new BugHuntError("NOT_FOUND"); }, caseId, {}, null, signal), { items: [], next_cursor: null });
});

test("operator title search does not request another page after cancellation", async () => {
  const controller = new AbortController();
  const request: BugHuntRequest = async <T>() => {
    controller.abort();
    return { items: [], next_cursor: "second" } as T;
  };
  await assert.rejects(searchOperatorPage(request, "Экспорт", {}, null, controller.signal), { name: "AbortError" });
});
