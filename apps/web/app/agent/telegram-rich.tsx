// ABOUTME: Показывает структурированный RichMessage из фактического Telegram receipt.
// ABOUTME: Не разбирает Markdown/HTML и не выполняет кнопки; все строки экранирует React.
import { createElement, Fragment, type ReactNode } from "react";
import { telegramHref } from "./telegram-entities";
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const textTags = new Map(Object.entries({ bold: "strong", italic: "em", underline: "u", strikethrough: "s", code: "code", subscript: "sub", superscript: "sup", marked: "mark" }));
const mediaBlocks = new Map(Object.entries({
  photo: "Изображение", video: "Видео", animation: "Анимация", audio: "Аудиозапись", voice_note: "Голосовое сообщение",
  document: "Файл",
}));
function plain(value: unknown): string {
  const pending = [value], result: string[] = [];
  while (pending.length) {
    const part = pending.pop();
    if (typeof part === "string") result.push(part);
    else if (Array.isArray(part)) { for (let i = part.length - 1; i >= 0; i--) pending.push(part[i]); }
    else {
      const entry = object(part);
      pending.push(...["text", "blocks", "items", "cells", "summary", "caption", "credit", "alternative_text", "expression", "button"].flatMap(key => entry[key] === undefined ? [] : [entry[key]]).reverse());
    }
  }
  return result.join("");
}
function text(value: unknown, scope: string, depth = 0): ReactNode {
  if (depth > 48) return plain(value);
  if (typeof value === "string") return value;
  if (value === null || typeof value !== "object") return null;
  if (Array.isArray(value)) return value.map((part, i) => <Fragment key={i}>{text(part, scope, depth + 1)}</Fragment>);
  const item = object(value), type = item.type;
  const child = text(item.text, scope, depth + 1);
  const tag = typeof type === "string" ? textTags.get(type) : undefined;
  if (tag) return createElement(tag, null, child);
  if (type === "spoiler") return <span className="tg-spoiler" tabIndex={0}>{child}</span>;
  if (type === "anchor" && typeof item.name === "string") return <span id={scope + "/" + item.name} />;
  if (type === "reference" && typeof item.name === "string") return <span id={scope + "/ref/" + item.name}>{child}</span>;
  if (type === "anchor_link" && typeof item.anchor_name === "string") {
    return <a href={"#" + encodeURIComponent(item.anchor_name ? scope + "/" + item.anchor_name : scope)}>{child}</a>;
  }
  if (type === "reference_link" && typeof item.reference_name === "string") {
    return <a href={"#" + encodeURIComponent(scope + "/ref/" + item.reference_name)}>{child}</a>;
  }
  const href = telegramHref(type === "url" && typeof item.url === "string" ? item.url
    : type === "email_address" && typeof item.email_address === "string" ? "mailto:" + item.email_address
    : type === "phone_number" && typeof item.phone_number === "string" ? "tel:" + item.phone_number.replace(/[ ()-]/g, "")
    : type === "mention" && typeof item.username === "string" && /^@?[a-z\d_]+$/i.test(item.username) ? "https://t.me/" + item.username.replace(/^@/, "")
    : type === "text_mention" && typeof object(item.user).id === "number" ? "tg://user?id=" + object(item.user).id
    : undefined);
  if (href) return <a href={href} target="_blank" rel="noopener noreferrer">{child}</a>;
  if (type === "custom_emoji") return typeof item.alternative_text === "string" ? item.alternative_text : null;
  if (type === "mathematical_expression") return typeof item.expression === "string" ? <code>{item.expression}</code> : null;
  if (type === "button") {
    const button = object(item.button), label = text(button.text, scope, depth + 1);
    const target = typeof button.url === "string" ? telegramHref(button.url) : undefined;
    return target ? <a href={target} target="_blank" rel="noopener noreferrer">{label}</a> : label;
  }
  return child;
}
function blocks(value: unknown, scope: string, depth = 0): ReactNode {
  if (depth > 48) return plain(value);
  return list(value).map((raw, index) => {
    const item = object(raw), type = item.type, child = text(item.text, scope);
    let result: ReactNode;
    if (type === "divider") result = <hr />;
    else if (type === "heading") {
      const size = typeof item.size === "number" && Number.isInteger(item.size) && item.size >= 1 && item.size <= 6 ? item.size : 2;
      result = createElement("h" + size, null, child);
    }
    else if (type === "anchor" && typeof item.name === "string") result = <div id={scope + "/" + item.name} />;
    else if (type === "pre") result = <pre><code>{child}</code></pre>;
    else if (type === "footer") result = <footer>{child}</footer>;
    else if (type === "table") result = <div className="tg-rich-table"><table data-bordered={item.is_bordered === true} data-striped={item.is_striped === true} data-compact={item.is_compact === true}>{item.caption ? <caption>{text(item.caption, scope)}</caption> : null}<tbody>{list(item.cells).map((row, ri) => <tr key={ri}>{list(row).map((cell, ci) => {
      const entry = object(cell);
      const Cell = entry.is_header === true ? "th" : "td";
      return <Cell key={ci} colSpan={typeof entry.colspan === "number" ? entry.colspan : undefined}
        rowSpan={typeof entry.rowspan === "number" ? entry.rowspan : undefined}
        data-align={typeof entry.align === "string" ? entry.align : undefined}
        data-valign={typeof entry.valign === "string" ? entry.valign : undefined}
        data-visible={entry.text !== undefined || entry.blocks !== undefined}>{entry.blocks ? blocks(entry.blocks, scope, depth + 1) : text(entry.text, scope)}</Cell>;
    })}</tr>)}</tbody></table></div>;
    else if (type === "list") {
      const items = list(item.items), ordered = items.some(value => Number.isInteger(object(value).value));
      result = createElement(ordered ? "ol" : "ul", null, items.map((value, i) => {
        const entry = object(value);
        return <li key={i} value={typeof entry.value === "number" ? entry.value : undefined}
          data-marker={typeof entry.label === "string" && entry.label ? entry.label : undefined}>{entry.has_checkbox ? <input type="checkbox" checked={entry.is_checked === true} disabled aria-label="Отметка пункта" /> : null}{blocks(entry.blocks, scope, depth + 1)}</li>;
      }));
    } else if (type === "details") result = <details open={item.is_open === true}><summary>{text(item.summary, scope)}</summary>{blocks(item.blocks, scope, depth + 1)}</details>;
    else if (type === "blockquote" || type === "expandable_blockquote" || type === "pullquote") {
      const quote = <blockquote>{item.blocks ? blocks(item.blocks, scope, depth + 1) : child}{item.credit ? <cite>{text(item.credit, scope)}</cite> : null}</blockquote>;
      result = type === "expandable_blockquote" ? <details className="tg-expandable"><summary>Цитата</summary>{quote}</details> : quote;
    }
    else if (typeof type === "string" && mediaBlocks.has(type)) {
      const caption = object(item.caption);
      result = <figure className="tg-rich-media">
        <div className="tg-muted">{mediaBlocks.get(type)} · предпросмотр недоступен</div>
        {item.caption ? <figcaption>{text(caption.text, scope)}{caption.credit ? <cite>{text(caption.credit, scope)}</cite> : null}</figcaption> : null}
      </figure>;
    }
    else if (item.blocks) result = <div>{blocks(item.blocks, scope, depth + 1)}{text(object(item.caption).text, scope)}</div>;
    else if (type === "buttons") result = <div className="tg-buttons">{list(item.buttons).map((button, i) => {
      const entry = object(button), label = text(entry.text, scope);
      const href = typeof entry.url === "string" ? telegramHref(entry.url) : undefined;
      return href ? <a key={i} href={href} target="_blank" rel="noopener noreferrer">{label}</a> : <span key={i}>{label}</span>;
    })}</div>;
    else if (type === "mathematical_expression") result = <pre>{typeof item.expression === "string" ? item.expression : ""}</pre>;
    else result = <p>{child}{text(object(item.caption).text, scope)}</p>;
    return <Fragment key={index}>{result}</Fragment>;
  });
}
/** Отображает сохранённые текстовые блоки Telegram; вложения рендерит отдельный owner-checked компонент. */
export default function TelegramRichMessage({ value, messageId, fallback = "" }: { value: unknown; messageId: string; fallback?: string }) {
  const content = list(object(value).blocks);
  if (!content.length) return fallback;
  const scope = "tg-rich-" + messageId;
  return <div className="tg-rich" id={scope}>{blocks(content, scope)}</div>;
}
