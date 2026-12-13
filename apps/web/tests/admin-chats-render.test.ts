// ABOUTME: Проверяет точный Telegram текст и независимые изображения, аудио и документы.
// ABOUTME: Каждый файловый адрес остаётся за административной проверкой владельца.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import {test} from "node:test";
import {createElement, type ComponentType} from "react";
import {renderToStaticMarkup} from "react-dom/server";
import ts from "typescript";
import type {ChatMessage} from "../app/agent/admin-chat-client.ts";
const require = createRequire(import.meta.url);
function load(name: string): unknown {
  const file = new URL(`../app/agent/${name}.tsx`, import.meta.url);
  const output = ts.transpileModule(readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", output)((path: string) => {
    if (path === "./telegram-rich" || path === "./telegram-entities") return load(path.slice(2));
    if (path.endsWith(".css") || path === "./admin-chat-client" || path.startsWith("../")) return {};
    return require(path);
  }, mod, mod.exports);
  return mod.exports;
}
const { AdminMessageBody } = load("admin-chats") as { AdminMessageBody: ComponentType<{ message: ChatMessage; owner: string; album?: ChatMessage[] }> };
const id="11111111-1111-4111-8111-111111111111";
const makeMessage = (value: Partial<ChatMessage>): ChatMessage => ({ id: "1", role: "assistant", text: "", createdAt: "2026-11-08", ...value });
const render = (value: Partial<ChatMessage>, album?: ChatMessage[]) => renderToStaticMarkup(createElement(AdminMessageBody, { owner: "target-owner", message: makeMessage(value), album }));
test("actual Telegram text is never parsed, trimmed or rewritten",()=>{
 const text='  **буквальный текст**\n[[audio_as_voice]]\nMEDIA:/example/command\n  ';
 const html=render({text});
 assert.ok(html.includes(text));assert.ok(!html.includes("<audio"));assert.ok(!html.includes("<strong"));
});
test("image audio video and document refs use MIME and preserve an empty caption",()=>{
 const html=render({attachments:[
  {artifactId:id,filename:"image.bin",mimeType:"image/png"},
  {artifactId:"22222222-2222-4222-8222-222222222222",filename:"voice.bin",mimeType:"audio/ogg"},
  {artifactId:"33333333-3333-4333-8333-333333333333",filename:"video.bin",mimeType:"video/mp4"},
  {artifactId:"44444444-4444-4444-8444-444444444444",filename:"report.docx",mimeType:"application/octet-stream"}]});
 for(const value of ["<img","<audio","<video","report.docx","userId=target-owner","preview=1"])assert.ok(html.includes(value));
 assert.ok(!html.includes("/private/"));assert.ok(!html.includes("tg-text"));
});
test("two independently delivered errors retain their exact text",()=>{
 for(const text of ["❌ custom rejected the request: HTTP 403","🔑 Подключение отклонено\n\nКод: auth"]){
  assert.ok(render({text}).includes(text));
 }
 assert.equal(render({text:"",attachments:[]}),"");
});

test("actual RichMessage blocks retain text, tables and formatting without interpreting HTML",()=>{
 const html=render({richMessage:{blocks:[
  {type:"paragraph",text:["  Точный ",{type:"bold",text:"ответ"},"  "]},
  {type:"table",cells:[[{text:"Колонка"},{text:"Значение"}],[{text:"А"},{text:"Б"}]]},
  {type:"paragraph",text:{type:"url",text:"<script>literal</script>",url:"javascript:alert(1)"}}
 ]}});
 assert.match(html,/<strong>ответ<\/strong>/);assert.match(html,/<table\b/);assert.match(html,/Колонка/);
 assert.ok(html.includes("&lt;script&gt;literal&lt;/script&gt;"));assert.ok(!html.includes("href="));assert.ok(!html.includes("<script>"));
});

test("every attachment has a named direct download card and a readable size",()=>{
 for(const mimeType of ["image/png","audio/ogg","video/mp4","application/pdf","image/svg+xml"]){
  const html=render({messageType:"document",attachments:[{artifactId:id,filename:"Отчёт.pdf",mimeType,sizeBytes:1536}]});
  assert.match(html,/class="tg-file-card"/);assert.match(html,/download="Отчёт.pdf"/);
  assert.ok(html.includes('aria-label="Скачать Отчёт.pdf"'));assert.ok(html.includes("1,5 КБ"));
  if(mimeType==="image/svg+xml")assert.ok(!html.includes("<img"));
  if(mimeType==="image/png")assert.ok(html.includes("<img"));
 }
});
test("voice metadata and unsupported media retain a download without fake players",()=>{
 const voice=render({messageType:"voice",attachments:[{artifactId:id,filename:"voice.ogg",mimeType:"audio/ogg"}]});
 assert.match(voice,/<audio[^>]*controls/);assert.match(voice,/Аудиозапись/);assert.match(voice,/Скачать/);
 const unsupported=render({attachments:[{artifactId:id,filename:"clip.mov",mimeType:"video/quicktime"}]});
 assert.ok(!unsupported.includes("<video"));assert.match(unsupported,/Скачать clip.mov/);
});

test("plain Telegram formatting uses UTF-16 offsets and keeps nested formatting and links", () => {
  const html = render({ text: "😀 bold link <b>", presentation: { entities: [
    { type: "italic", offset: 3, length: 4 },
    { type: "text_link", offset: 8, length: 4, url: "https://example.org/news" },
    { type: "bold", offset: 3, length: 9 },
    { type: "text_link", offset: 13, length: 3, url: "javascript:alert(1)" },
    { type: "bold", offset: 100, length: 2 },
  ] } });
  assert.match(html, /😀 <strong><em>bold<\/em> <a href="https:\/\/example.org\/news"[^>]*>link<\/a><\/strong> &lt;b&gt;/);
  assert.ok(!html.includes("javascript"));
});

test("album media is grouped with the original caption once, above or below as received", () => {
  const presentation = { mediaGroupId: "album-1", entities: [{ type: "italic", offset: 0, length: 7 }] };
  const first = makeMessage({ messageType: "photo", text: "Подпись", presentation, attachments: [{ artifactId: id, filename: "one.jpg", mimeType: "image/jpeg" }] });
  const second = makeMessage({ id: "2", messageType: "photo", presentation, attachments: [{ artifactId: "second", filename: "two.jpg", mimeType: "image/jpeg" }] });
  const html = render(first, [first, second]);
  assert.equal((html.match(/Подпись/g) ?? []).length, 1);
  assert.match(html, /tg-album[^]*one.jpg[^]*two.jpg[^]*<em>Подпись<\/em>/);
  assert.ok(!html.includes("tg-file-card"));
  const above = { ...first, presentation: { ...presentation, captionAboveMedia: true } };
  assert.match(render(above, [above, second]), /<em>Подпись<\/em>[^]*tg-album/);
  const pending = { ...second, attachments: [], attachmentState: "pending" };
  assert.match(render(first, [first, pending]), /tg-album[^]*one.jpg[^]*Вложение пока недоступно/);
});

test("rich article separates headings and paragraphs and retains table structure", () => {
  const html = render({ richMessage: { blocks: [
    { type: "heading", size: 1, text: "Вечерний выпуск" },
    { type: "paragraph", text: "Первый абзац" },
    { type: "photo", caption: { text: "Подпись к иллюстрации" } },
    { type: "expandable_blockquote", blocks: [{ type: "paragraph", text: "Источник" }] },
    { type: "table", is_bordered: true, cells: [[{ text: "Заголовок", is_header: true, colspan: 2 }]] },
  ] } });
  assert.match(html, /<h1>Вечерний выпуск<\/h1><p>Первый абзац<\/p>/);
  assert.match(html, /<p>Первый абзац<\/p><figure[^>]*><div[^>]*>Изображение · предпросмотр недоступен<\/div><figcaption>Подпись к иллюстрации<\/figcaption><\/figure><details/);
  assert.match(html, /<details[^>]*><summary>Цитата<\/summary><blockquote><p>Источник/);
  assert.match(html, /<th colSpan="2"[^>]*>Заголовок<\/th>/i);
  assert.match(render({ text: "Сохранённый текст", richMessage: {} }), /Сохранённый текст/);
});

test("article references link within the current message and URL buttons keep their destinations", () => {
  const html = render({ richMessage: { blocks: [
    { type: "paragraph", text: [{ type: "reference_link", reference_name: "news", text: "[1]" }] },
    { type: "paragraph", text: { type: "reference", name: "news", text: "Источник" } },
    { type: "buttons", buttons: [{ text: "Читать", url: "https://example.org/news" }, { text: "Действие", callback_data: "hidden" }] },
  ] } });
  assert.match(html, /href="#tg-rich-1%2Fref%2Fnews">\[1\]<\/a>/);
  assert.match(html, /id="tg-rich-1\/ref\/news">Источник<\/span>/);
  assert.match(html, /href="https:\/\/example.org\/news"[^>]*>Читать<\/a>/);
  assert.ok(!html.includes("hidden"));
  assert.match(render({ text: "Автор", presentation: { entities: [{ type: "text_mention", offset: 0, length: 5, userId: "1234" }] } }), /href="tg:\/\/user\?id=1234"/);
});
