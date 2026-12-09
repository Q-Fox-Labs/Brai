// ABOUTME: Проверяет разовый bootstrap первого профиля на отдельной тестовой PostgreSQL.
// ABOUTME: Использует штатные миграции, CLI и очередь Auth с синтетическими записями.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Pool } from "pg";
import { lifecycleWorker } from "../../dist/lifecycle.js";
import { v2 } from "../../dist/v2.js";

const databaseURL = new URL(process.env.AUTH_TEST_OWNER_URL);
if (databaseURL.hostname !== "127.0.0.1" || !["15459", "15463"].includes(databaseURL.port)
    || databaseURL.pathname !== "/brai_auth_test" || databaseURL.username !== "auth_owner") {
  throw new Error("Refusing non-fixture database");
}
const appURL = new URL(databaseURL);
appURL.username = "auth_app";
appURL.password = "fixture-app";

const env = {
  ...process.env, AUTH_DATABASE_URL: databaseURL.href, AUTH_OWNER_ROLE: "auth_owner",
  AUTH_APP_ROLE: "auth_app", AUTH_SECRET: "fixture-auth-secret-32-characters-long",
  AUTH_ORIGIN: "https://fixture.example", AUTH_IDENTITY_MODE: "telegram",
};
const run = promisify(execFile);
const auth = (script, extra = {}) => run(process.execPath,
  [fileURLToPath(new URL("../../dist/" + script + ".js", import.meta.url))],
  { env: { ...env, ...extra } },
);

test("first-profile CLI preserves legacy roles and retries the same new creator through Auth", async t => {
  const owner = new Pool({ connectionString: databaseURL.href });
  const app = new Pool({ connectionString: appURL.href });
  const directory = await mkdtemp(join(tmpdir(), "auth-first-profile-"));
  t.after(async () => {
    await Promise.all([owner.end(), app.end(), rm(directory, { recursive: true, force: true })]);
  });
  await auth("migrate");
  assert.deepEqual((await owner.query('SELECT id FROM "user"')).rows, []);
  const firstIdentity = { userId: "fixture-first", telegramId: "10001", name: "Fixture first" };
  const secondIdentity = { userId: "fixture-second", telegramId: "10002", name: "Fixture second" };
  const otherUserId = "fixture-reassigned";
  const pathFor = async (label, input) => {
    const path = join(directory, label + ".json");
    await writeFile(path, JSON.stringify(input), { mode: 0o600 });
    return { AUTH_BOOTSTRAP_FILE: path };
  };
  const legacy = await pathFor("legacy", { ...firstIdentity, profileId: "fixture-legacy-profile" });
  const first = await pathFor("first", firstIdentity);
  const second = await pathFor("second", secondIdentity);
  const profiles = async () => (await owner.query(
    "SELECT user_id,profile_id,role,status FROM brai_identity ORDER BY user_id")).rows;
  const queue = async () => (await owner.query(
    "SELECT id,state,lease_token,required_policy_version FROM brai_user_operation ORDER BY generation")).rows;
  const remove = async ids => {
    await owner.query("DELETE FROM brai_owner_bootstrap WHERE user_id=ANY($1::text[])", [ids]);
    await owner.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [ids]);
  };
  const readiness = () => v2("lifecycle-claim", { checkAvailability: true },
    { identityMode: "telegram" }, app, () => {});
  try {
    await auth("bootstrap", legacy);
    await assert.rejects(() => auth("bootstrap-first-profile", first), /FIRST_PROFILE_REVIEW_REQUIRED/);
    assert.deepEqual(await profiles(), [{
      user_id: firstIdentity.userId, profile_id: "fixture-legacy-profile", role: "admin", status: "active",
    }]);
    assert.deepEqual(await queue(), []);
    await remove([firstIdentity.userId]);

    const contenders = await Promise.allSettled([first, second].map(input => auth("bootstrap-first-profile", input)));
    assert.equal(contenders.filter(result => result.status === "fulfilled").length, 1);
    const [profile] = await profiles();
    assert.equal((await profiles()).length, 1);
    assert.equal(profile.role, "creator");
    assert.equal(profile.status, "provisioning");
    assert.ok(profile.profile_id);
    const repeat = profile.user_id === firstIdentity.userId ? first : second;
    const [pending] = await queue();
    assert.equal(pending.state, "pending");
    assert.equal(pending.required_policy_version, 1);
    assert.deepEqual(await lifecycleWorker(app, "claim", { workerId: "fixture-legacy-worker" }),
      { operation: null });
    assert.deepEqual(await readiness(), { ready: true });
    assert.deepEqual(await queue(), [pending]);
    await owner.query("REVOKE UPDATE ON brai_user_operation FROM auth_app");
    try {
      await assert.rejects(readiness, /Lifecycle queue unavailable/);
      assert.deepEqual(await queue(), [pending]);
    } finally {
      await owner.query("GRANT UPDATE ON brai_user_operation TO auth_app");
    }
    await owner.query("REVOKE SELECT ON sys_telegram_account FROM auth_app");
    try {
      await assert.rejects(readiness, /Lifecycle queue unavailable|permission denied/);
      assert.deepEqual(await queue(), [pending]);
    } finally {
      await owner.query("GRANT SELECT ON sys_telegram_account TO auth_app");
    }
    await auth("bootstrap-first-profile", repeat);
    assert.deepEqual(await queue(), [pending]);

    const take = async () => (await lifecycleWorker(app, "claim",
      { workerId: "fixture-worker", rolePolicyVersion: 1 })).operation;
    const complete = (operation, success) => lifecycleWorker(app, "complete", {
      operationId: operation.id, leaseToken: operation.leaseToken, success,
    });
    const failed = await take();
    assert.equal(failed.id, pending.id);
    assert.equal((await complete(failed, false)).accepted, true);
    const telegramId = profile.user_id === firstIdentity.userId ? firstIdentity.telegramId : secondIdentity.telegramId;
    await owner.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,false,now(),now())',
      [otherUserId, "Fixture reassigned", "reassigned@fixture.example"]);
    await owner.query("INSERT INTO brai_identity(user_id,telegram_id,profile_id,role,status) VALUES($1,'10003','fixture-other','user','active')",
      [otherUserId]);
    await owner.query("UPDATE sys_telegram_account SET user_id=$1 WHERE telegram_id=$2", [otherUserId, telegramId]);
    const beforeReassignment = await profiles();
    const beforeRejectedRetry = await queue();
    await assert.rejects(() => auth("bootstrap-first-profile", repeat), /FIRST_PROFILE_REVIEW_REQUIRED/);
    assert.deepEqual(await profiles(), beforeReassignment);
    assert.deepEqual(await queue(), beforeRejectedRetry);
    await owner.query("UPDATE sys_telegram_account SET user_id=$1 WHERE telegram_id=$2", [profile.user_id, telegramId]);
    await remove([otherUserId]);
    await auth("bootstrap-first-profile", repeat);
    const retried = await take();
    assert.notEqual(retried.id, failed.id);
    assert.equal(retried.user.profileId, profile.profile_id);
    assert.equal((await complete(retried, true)).accepted, true);
    await auth("bootstrap-first-profile", repeat);
    assert.deepEqual(await profiles(), [{ ...profile, status: "active" }]);
    assert.equal((await queue()).length, 2);
  } finally {
    await remove([firstIdentity.userId, secondIdentity.userId, otherUserId]);
  }
});
