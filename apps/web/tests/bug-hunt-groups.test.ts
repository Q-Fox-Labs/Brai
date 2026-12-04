// ABOUTME: Проверяет обход личных групп и доступ к исходным заголовкам.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BugHuntError, type BugHuntRequest } from "../app/bug-hunt/api.ts";
import { observationCount, readNamedGroups, type Group, type GroupMember } from "../app/bug-hunt/group-list.ts";

const singleton: Group = { id: "single", revision: 1, member_count: 1, created_at: "2026-12-04T11:00:00Z" };
const repeat: Group = { ...singleton, id: "repeat", revision: 3, member_count: 2 };
const member: GroupMember = {
  case_id: "download", title: "Скачивание большого файла обрывается", method: "exact", registered_at: "2026-12-04T11:00:00Z",
};

test("the personal repeats view skips singleton pages without requesting their members", async () => {
  const calls: unknown[] = [];
  const request: BugHuntRequest = async <T>(operation: string, input: unknown) => {
    calls.push([operation, input]);
    if (operation === "groups-list") {
      return (calls.length === 1
        ? { items: Array.from({ length: 20 }, (_, index) => ({ ...singleton, id: String(index) })), next_cursor: "second" }
        : { items: [singleton, repeat], next_cursor: "third" }) as T;
    }
    return { group: repeat, items: [member] } as T;
  };
  const result = await readNamedGroups(request, { repeats: true, signal: new AbortController().signal });
  assert.deepEqual(result, { items: [{ group: repeat, title: member.title, lastObserved: member.registered_at }], next_cursor: "third" });
  assert.deepEqual(calls, [
    ["groups-list", {}],
    ["groups-list", { cursor: "second" }],
    ["groups-get", { group_id: repeat.id, limit: 1, history_limit: 1 }],
  ]);
});

test("transfer choices retain visible singleton groups and omit a vanished group", async () => {
  const request: BugHuntRequest = async <T>(operation: string, input: unknown) => {
    if (operation === "groups-list") {
      assert.deepEqual(input, { case_id: "source" });
      return { items: [repeat, singleton], next_cursor: null } as T;
    }
    if ((input as { group_id: string }).group_id === repeat.id) throw new BugHuntError("NOT_FOUND");
    return { group: singleton, items: [member] } as T;
  };
  assert.deepEqual(await readNamedGroups(request, { caseId: "source", repeats: false, signal: new AbortController().signal }),
    { items: [{ group: singleton, title: member.title, lastObserved: member.registered_at }], next_cursor: null });
});

test("groups with no remaining observations stay accessible for audit", async () => {
  const empty = { ...singleton, member_count: 0 };
  const request: BugHuntRequest = async <T>(operation: string) => (operation === "groups-list"
    ? { items: [empty], next_cursor: null }
    : { group: empty, items: [] }) as T;
  const signal = new AbortController().signal;
  assert.deepEqual(await readNamedGroups(request, { repeats: true, signal }), { items: [], next_cursor: null });
  const result = await readNamedGroups(request, { caseId: "source", repeats: false, signal });
  assert.equal(result.items[0].group.id, empty.id);
  assert.match(result.items[0].title, /^Группа от /);
});

test("observation counts use Russian singular and plural forms", () => {
  assert.deepEqual([1, 2, 5, 11, 21].map(observationCount),
    ["1 наблюдение", "2 наблюдения", "5 наблюдений", "11 наблюдений", "21 наблюдение"]);
});
