// ABOUTME: Проверяет доступность поручения при повторной проверке старого сообщения.
import assert from "node:assert/strict";
import { test } from "node:test";
import { canPrepareRemediation, type Detail } from "../app/bug-hunt/model.ts";

test("only a verified current check can supersede the reported version in the repair form", () => {
  const result = { verdict: "confirmed", description: "Ошибка чтения", scope: { commit_sha: "new" },
    evidence: [{ source: "journal", observed_at: "2026-12-10", fact: "Ошибка" }] };
  const detail: Detail = {
    case: { id: "case", owner_id: "owner", title: "Ошибка", component_id: "example", source: "web",
      review_state: "triaged", revision: 1, registered_at: "2026-12-10" },
    report: { id: "report", observation: { commit_sha: "old" } }, reviews: { items: [], next_cursor: null },
    investigation: { id: "investigation", state: "processed", applicability: "investigated", result },
  };
  assert.equal(canPrepareRemediation(detail), false);
  detail.report.observation.commit_sha = "new";
  assert.equal(canPrepareRemediation(detail), true);
  detail.report.observation.commit_sha = "old";
  result.evidence[0].source = "bug-hunt:current-functional-check";
  assert.equal(canPrepareRemediation(detail), true);
  result.verdict = "fixed";
  assert.equal(canPrepareRemediation(detail), false);
  result.verdict = "confirmed";
  detail.case.review_state = "archived";
  assert.equal(canPrepareRemediation(detail), false);
});
