// ABOUTME: Проверяет обновление пользователей при переходе из Welcome без перезагрузки.
// ABOUTME: Запоздалый ответ с прежним составом не должен скрывать получившего доступ гостя.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import ts from "typescript";

type Props = { children?: ReactNode; onClick?: () => void; value?: string; users?: { id: string }[] };
function elements(node: ReactNode): ReactElement<Props>[] {
 if (Array.isArray(node)) return node.flatMap(elements);
 return isValidElement<Props>(node) ? [node, ...elements(node.props.children)] : [];
}

function directory(fetch: typeof globalThis.fetch) {
 const file = new URL("../app/admin/screen.tsx", import.meta.url);
 const code = ts.transpileModule(readFileSync(file, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
 }).outputText;
 const state: unknown[] = [];
 let index = 0;
 const hooks = {
  useEffect: () => {},
  useRef(initial: unknown) { return state[index++] ??= { current: initial }; },
  useState(initial: unknown) {
   const slot = index++;
   if (!(slot in state)) state[slot] = initial;
   return [state[slot], (next: unknown) => { state[slot] = next; }];
  },
 };
 const require = createRequire(import.meta.url);
 const mod = { exports: {} as typeof import("../app/admin/screen") };
 new Function("require", "module", "exports", "fetch", code)((name: string) => {
  if (name === "react") return hooks;
  if (name === "react/jsx-runtime") return require(name);
  if (name === "./access-panel") return { telegramContacts: () => [], userName: (user: { id: string }) => user.id };
  if (name === "./archive-target") return { ARCHIVE_TARGET: "archive" };
  return {};
 }, mod, mod.exports, fetch);
 const render = () => {
  index = 0;
  return elements(mod.exports.default({ userId: "owner", actorRole: "creator" }));
 };
 function open(section: string) {
  const button = render().find(node => node.type === "button" && node.props.children === section);
  assert.ok(button?.props.onClick);
  button.props.onClick();
 }
 return { open, render };
}

test("returning from Welcome refreshes both directories and ignores a stale users response", async () => {
 const requests: ((response: Response) => void)[] = [];
 const calls: string[] = [];
 const { open, render } = directory(async (url, options) => {
  calls.push(`${url} ${options?.cache}`);
  return new Promise<Response>(resolve => requests.push(resolve));
 });
 const guest = { id: "approved", role: "guest", status: "active" };
 open("Welcome");
 open("Пользователи");
 open("Данные");
 assert.deepEqual(calls, Array(2).fill("/api/admin?operation=users-list no-store"));
 requests[1](Response.json({ users: [guest] }));
 await setImmediate();
 requests[0](Response.json({ users: [] }));
 await setImmediate();
 assert.ok(render().some(node => node.type === "option" && node.props.value === guest.id));
 open("Пользователи");
 assert.equal(requests.length, 3);
 requests[2](Response.json({ users: [guest, { id: "second", role: "user" }] }));
 await setImmediate();
 assert.deepEqual(render().find(node => node.props.users)?.props.users?.map(user => user.id), ["approved", "second"]);
});
