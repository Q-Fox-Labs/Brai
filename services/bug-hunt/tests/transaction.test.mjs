// ABOUTME: Проверяет исход транзакции и освобождение подключения для обоих API Bug Hunt.
// ABOUTME: Управляемый SQL-клиент воспроизводит потерю COMMIT и отказ ROLLBACK.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createTransaction } from "../dist/transaction.js";
import { Fault } from "../dist/contracts.js";
import { SystemFault } from "../dist/system-contracts.js";

for (const FaultType of [Fault, SystemFault]) {
 test(FaultType.name + " preserves transaction outcomes and release", async () => {
  for (const [failure, outcome] of [["SELECT 1", "not_accepted"], ["COMMIT", "unknown"], ["ROLLBACK", "unknown"], [null, null]]) {
   const calls = [];
   const db = { async query(sql) {
    calls.push(sql);
    if (sql === failure || (failure === "ROLLBACK" && sql === "SELECT 1")) throw Error("database unavailable");
    return 42;
   }, release() { calls.push("release"); } };
   const tx = createTransaction({ connect: async () => db }, {}, FaultType);
   const operation = tx(client => client.query("SELECT 1"), true);
   if (failure) await assert.rejects(operation, e => e instanceof FaultType && e.code === "DATABASE_UNAVAILABLE" && e.outcome === outcome);
   else assert.equal(await operation, 42);
   assert.equal(calls[0], "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
   assert.equal(calls.at(-2), failure ? "ROLLBACK" : "COMMIT");
   assert.equal(calls.filter(sql => sql === "release").length, 1);
  }
  const options = {};
  const calls = [];
  const db = { async query(sql) { calls.push(sql); }, release() { calls.push("release"); } };
  const tx = createTransaction({ connect: async () => db }, options, FaultType);
  const domainError = new FaultType("NOT_FOUND");
  await assert.rejects(tx(async () => { throw domainError; }), e => e === domainError);
  await assert.rejects(tx(async () => { options.deadlineAt = 0; }), e => e instanceof FaultType && e.code === "DEADLINE_EXCEEDED");
  assert.deepEqual(calls.slice(-2), ["ROLLBACK", "release"]);
  const count = calls.length;
  await assert.rejects(tx(async () => {}), e => e instanceof FaultType && e.code === "DEADLINE_EXCEEDED");
  assert.equal(calls.length, count);
 });
}
