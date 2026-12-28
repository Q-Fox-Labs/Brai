// ABOUTME: Проверяет команду инициализации тестового тома после разбора Docker Compose.
// ABOUTME: Не подключается к Docker Engine и не требует образов или рабочих настроек.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import test from "node:test";

test("Compose preserves the JavaScript and the final LF of the Artifacts fixture", () => {
  const compose = fileURLToPath(new URL("../compose.production-test.yml", import.meta.url));
  const config = execFileSync("docker", [
    "compose", "--env-file", "/dev/null", "-f", compose, "--profile", "artifacts-initialize",
    "config", "--format", "json",
  ], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      BRAI_ARTIFACTS_IMAGE: "fixture-artifacts",
      BRAI_ARTIFACTS_RUNTIME_CONTEXT: ".",
      BRAI_WEB_RUNTIME_CONTEXT: ".",
      BRAI_AUTH_IMAGE: "fixture-auth",
      BRAI_TIMER_IMAGE: "fixture-timer",
      BRAI_SOURCE_REVISION: "a".repeat(40),
      BRAI_ARTIFACTS_TEST_SUBNET: "192.0.2.0/24",
      BRAI_ARTIFACTS_PRIVATE_HOST_IP: "192.0.2.1",
    },
  });
  const command = JSON.parse(config).services["artifacts-volume-init"].command;
  assert.deepEqual(command.slice(0, 2), ["node", "-e"]);
  assert.equal(command.length, 3);
  execFileSync(process.execPath, ["--check"], {input: command[2]});
  assert.ok(command[2].includes("artifact fixture bytes\\n"));
});
