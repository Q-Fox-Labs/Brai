// ABOUTME: Проверяет первый HTML аккаунта до выполнения браузерных эффектов.
// ABOUTME: Подменяет дочерние экраны и контролы; состояние входа берёт из настоящего Account.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { AccountSession } from "../server/account-session.ts";

const filename = new URL("../app/account.tsx", import.meta.url);
const source = readFileSync(filename, "utf8");
const require = createRequire(filename);
const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const module = { exports: {} as { default: ComponentType<{ initialSession: AccountSession; agentMode?: "dev_agent" | "hermes_telegram"; telegramBotUsername?: string | null; telegramObserverEnabled?: boolean; adminChatsEnabled?: boolean }> } };
const control = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
const screen = () => createElement("main", null, "workspace content");
let pathname = "/agent";
new Function("require", "module", "exports", output)((name: string) => {
  if (name.endsWith(".css")) return {};
  if (name === "next/navigation") return { usePathname: () => pathname };
  if (name === "./alerts/provider") return { AlertsProvider: control };
  if (name === "./auth/screen") return { AuthScreen: () => createElement("main", null, "Вход в Brai"), AuthRequestError: Error };
  if (name === "./shell/login-galaxy") return { LoginGalaxy: control };
  if (name === "./navigation") return { default: ({ showAgent }: { showAgent?: boolean }) => createElement("nav", null, showAgent ? "Agent visible" : "Agent hidden") };
  if (name.startsWith("@/components/ui/")) return new Proxy({}, { get: () => control });
  if (name === "./agent/admin-chats") return { default: () => createElement("main", null, "All user chats") };
  if (name === "./admin/screen") return { default: screen, AdminStorageOverview: () => createElement("main", null, "Хранилище владельцев") };
  if (name === "./agent/screen") return { default: () => createElement("main", null, "DEV Agent client") };
  if (name === "./agent/telegram-entry") return { default: ({ enabled }: { enabled: boolean }) => createElement("main", null, enabled ? "Telegram observer" : "Telegram entry") };
  if (name.startsWith("./")) return { default: screen };
  return require(name);
}, module, module.exports);

test("verified session renders workspace on first HTML without a client auth request", () => {
  const html = renderToStaticMarkup(createElement(module.exports.default, { initialSession: { status: "authenticated", user: { id: "owner", email: "owner@example.test" } } }));
  assert.ok(html.includes("workspace-content"));
  assert.ok(html.includes("workspace content"));
  assert.ok(html.includes("DEV Agent client"));
  assert.ok(!html.includes("Вход в Brai"));
  assert.ok(!html.includes("Проверяем вход"));
});

test("anonymous document renders login immediately; auth outage renders retry without a false logout", () => {
  const login = renderToStaticMarkup(createElement(module.exports.default, { initialSession: { status: "anonymous" } }));
  assert.ok(login.includes("Вход в Brai"));
  assert.ok(!login.includes("Проверяем вход"));
  const offline = renderToStaticMarkup(createElement(module.exports.default, { initialSession: { status: "unavailable" } }));
  assert.ok(offline.includes("Повторить подключение"));
  assert.ok(!offline.includes("Вход в Brai"));
  assert.ok(!offline.includes("workspace-content"));
});

test("Hermes mode replaces the DEV Agent screen with the Telegram workspace entry", () => {
  const html = renderToStaticMarkup(createElement(module.exports.default, {
    initialSession: { status: "authenticated", user: { id: "owner", email: "owner@example.test" } },
    agentMode: "hermes_telegram",
    telegramBotUsername: "brai_hermes_bot",
  }));
  assert.ok(html.includes("Telegram entry"));
  assert.ok(!html.includes("DEV Agent client"));
});

test("enabled DEV observer opens without mounting the Codex client", () => {
  const html = renderToStaticMarkup(createElement(module.exports.default, {
    initialSession: { status: "authenticated", user: { id: "other", email: "other@example.test" } },
    agentMode: "hermes_telegram", telegramObserverEnabled: true,
  }));
  assert.ok(html.includes("Telegram observer"));
  assert.ok(!html.includes("DEV Agent client"));
});
test("Telegram members never mount the global Agent; Creator and email mode keep it", () => {
  const render = (user: { id: string; role?: "user" | "creator"; status?: "active"; agentOwnerId?: string | null; email?: string }) => renderToStaticMarkup(createElement(module.exports.default, { initialSession: { status: "authenticated", user } }));
  const member = render({ id: "member", role: "user", status: "active", agentOwnerId: null });
  assert.ok(member.includes("Agent hidden"));
  assert.ok(!member.includes("DEV Agent client"));
  for (const user of [{ id: "member", role: "user" as const, status: "active" as const }, { id: "demoted", role: "user" as const, status: "active" as const, agentOwnerId: "demoted" }]) {
    const html = render(user);
    assert.ok(html.includes("Agent hidden")); assert.ok(!html.includes("DEV Agent client"));
  }
  const creator = render({ id: "creator", role: "creator", status: "active", agentOwnerId: "creator" });
  assert.ok(creator.includes("Agent visible")); assert.ok(creator.includes("DEV Agent client"));
  const legacy = render({ id: "legacy", email: "legacy@example.test" });
  assert.ok(legacy.includes("Agent visible")); assert.ok(legacy.includes("DEV Agent client"));
});

test("DEV Hermes Creator sees all chats in Agent; members keep the Telegram entry", () => {
  for (const [role, status, expected] of [["creator", "active", true], ["user", "active", false], ["creator", "blocked", false]] as const) {
    const html = renderToStaticMarkup(createElement(module.exports.default, {
      initialSession: { status: "authenticated", user: { id: "a", role, status } },
      agentMode: "hermes_telegram", telegramObserverEnabled: true,
    }));
    assert.equal(html.includes("All user chats"), expected);
    assert.equal(html.includes("Telegram observer"), false);
    if (!expected) assert.ok(html.includes("Telegram entry"));
  }
});

test("Admin SSR renders only storage and stays outside the global workspace", () => {
  const initialSession = {status:"authenticated",user:{id:"admin",role:"admin",status:"active"}} as const;
  const render = () => renderToStaticMarkup(createElement(module.exports.default, {
    initialSession, agentMode:"hermes_telegram", telegramObserverEnabled:true,
  }));
  try {
    pathname = "/admin";
    const html = render();
    assert.match(html,/Хранилище владельцев/);
    assert.doesNotMatch(html,/Agent visible|All user chats|workspace content|Telegram observer/);
    pathname = "/agent";
    assert.doesNotMatch(render(),/Хранилище владельцев|Agent visible|All user chats|workspace content/);
  } finally { pathname = "/agent"; }
});
