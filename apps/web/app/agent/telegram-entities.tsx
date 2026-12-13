// ABOUTME: Отображает диапазоны форматирования, которые сохранил Telegram.
// ABOUTME: UTF-16 смещения совпадают с индексами строки JavaScript.
import { createElement, Fragment, type ReactNode } from "react";
import type { TelegramEntity } from "./admin-chat-client";

const tags = new Map(Object.entries({
  bold: "strong", italic: "em", underline: "u", strikethrough: "s", code: "code", blockquote: "blockquote",
}));

export function telegramHref(value: string | undefined): string | undefined {
  if (!value || /[\s\u0000-\u001f\u007f]/.test(value)) return undefined;
  if (/^(?:https?:\/\/|mailto:|tel:)/i.test(value)) return value;
  if (/^tg:\/\/user\?id=[1-9]\d*$/i.test(value)) return value;
}

type Range = { start: number; end: number; children: Range[]; entity?: TelegramEntity };

function renderRange(range: Range, source: string): ReactNode {
  const content: ReactNode[] = [];
  let offset = range.start;
  for (const child of range.children) {
    content.push(source.slice(offset, child.start));
    content.push(<Fragment key={child.start}>{renderRange(child, source)}</Fragment>);
    offset = child.end;
  }
  content.push(source.slice(offset, range.end));
  const entity = range.entity;
  if (!entity) return content;
  const tag = tags.get(entity.type);
  if (tag) return createElement(tag, null, content);
  if (entity.type === "pre") return <pre><code>{content}</code></pre>;
  if (entity.type === "spoiler") return <span className="tg-spoiler" tabIndex={0}>{content}</span>;
  if (entity.type === "expandable_blockquote") return <details className="tg-expandable"><summary>Цитата</summary><blockquote>{content}</blockquote></details>;
  const label = source.slice(range.start, range.end);
  const href = telegramHref(entity.type === "text_link" ? entity.url
    : entity.type === "url" ? (/^[a-z][a-z\d+.-]*:/i.test(label) ? label : "https://" + label)
    : entity.type === "email" ? "mailto:" + label
    : entity.type === "phone_number" ? "tel:" + label.replace(/[ ()-]/g, "")
    : entity.type === "mention" && /^@[a-z\d_]+$/i.test(label) ? "https://t.me/" + label.slice(1)
    : entity.type === "text_mention" && entity.userId ? "tg://user?id=" + entity.userId
    : undefined);
  return href ? <a href={href} target="_blank" rel="noopener noreferrer">{content}</a> : content;
}

/** Сохраняет вложенные диапазоны и весь исходный текст, даже если диапазон неизвестен или повреждён. */
export default function TelegramEntities({ text, entities }: { text: string; entities?: TelegramEntity[] }) {
  if (!entities?.length) return text;
  const root: Range = { start: 0, end: text.length, children: [] };
  const stack = [root];
  const ordered = [...entities].sort((a, b) => a.offset - b.offset || b.length - a.length);
  for (const entity of ordered) {
    const start = entity.offset, end = start + entity.length;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > text.length) continue;
    while (stack.length > 1 && start >= stack.at(-1)!.end) stack.pop();
    const parent = stack.at(-1)!;
    if (end > parent.end) continue;
    const child = { start, end, entity, children: [] };
    parent.children.push(child);
    stack.push(child);
  }
  return renderRange(root, text);
}
