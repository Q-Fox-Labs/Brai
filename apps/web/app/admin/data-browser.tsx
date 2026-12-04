// ABOUTME: Читает разделы и записи для одного выбранного источника данных.
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AdminDetail } from "./detail";
import { AdminPersonalSection } from "./personal";
import { ARCHIVE_TARGET } from "./archive-target";
import { mergeChatPage } from "./chat-pages";
import { loadMemoryDetail } from "./memory-detail";

type Read = (operation: string, input: Record<string, string>) => Promise<unknown>;
type Category = "memory" | "chats" | "artifacts" | "personal";
type RecordCategory = Exclude<Category, "personal">;
type Item = { id: string; label: string };
type RecordPage = { items: Item[]; cursor: string | null };
const categories: Record<Category, string> = { chats: "Чаты", memory: "Память", artifacts: "Файлы", personal: "Личные сервисы" };
const idField: Record<RecordCategory, string> = { chats: "chatId", memory: "memoryId", artifacts: "artifactId" };

function parsePage(value: unknown): RecordPage {
 if (!value || typeof value !== "object" || !("items" in value) || !Array.isArray(value.items)) throw new Error("Не удалось прочитать список записей.");
 return {
  cursor: "nextCursor" in value && typeof value.nextCursor === "string" ? value.nextCursor : null,
  items: value.items.flatMap(row => {
   const id = row?.id || row?.artifactId;
   const label = [row?.title, row?.filename, row?.text].find(item => typeof item === "string" && item.trim());
   return typeof id === "string" && id ? [{ id, label: label || "Без названия" }] : [];
  }),
 };
}

export function AdminDataBrowser({ userId, name, request }: { userId: string; name: string; request: Read }) {
 const [category, setCategory] = useState<Category>("chats");
 const [page, setPage] = useState<RecordPage | null>(null);
 const [item, setItem] = useState<Item | null>(null);
 const [detail, setDetail] = useState<unknown>(null);
 const [chatCursor, setChatCursor] = useState<string | null>(null);
 const [error, setError] = useState("");
 const [loading, setLoading] = useState(true);
 const sequence = useRef(0);

 async function loadList(kind: RecordCategory, cursor?: string) {
  const current = ++sequence.current;
  setError(""); setLoading(true);
  try {
   const next = parsePage(await request(`admin-${kind}-list`, { userId, ...(cursor ? { cursor } : {}) }));
   if (sequence.current !== current) return;
   setPage(previous => cursor && previous ? {
    ...next, items: [...new Map([...previous.items, ...next.items].map(row => [row.id, row])).values()],
   } : next);
  } catch (failure) { if (sequence.current === current) setError((failure as Error).message); }
  finally { if (sequence.current === current) setLoading(false); }
 }

 useEffect(() => {
  if (category !== "personal") void loadList(category);
  return () => { sequence.current++; };
 }, [category, userId, request]);

 function choose(next: Category) {
  if (next === category) return;
  sequence.current++; setItem(null); setDetail(null); setChatCursor(null); setPage(null); setError("");
  setLoading(next !== "personal"); setCategory(next);
 }

 async function openRecord(kind: RecordCategory, record: Item, cursor?: string) {
  const current = ++sequence.current;
  setItem(record); setLoading(true); setError("");
  if (!cursor) { setDetail(null); setChatCursor(null); }
  const input = { userId, [idField[kind]]: record.id };
  const operation = `admin-${kind}-get`;
  try {
   const value = kind === "memory" ? await loadMemoryDetail(userId, record.id, part => {
    if (current !== sequence.current) throw new Error("Выбран другой источник данных.");
    return request(operation, { ...input, ...(part ? { cursor: part } : {}) });
   }) : await request(operation, { ...input, ...(cursor ? { cursor } : {}) });
   if (sequence.current !== current) return;
   if (kind === "chats") {
    const full = mergeChatPage(detail, value, !!cursor);
    setDetail(full); setChatCursor(full.nextCursor);
   } else setDetail(value);
  } catch (failure) { if (sequence.current === current) setError((failure as Error).message); }
  finally { if (sequence.current === current) setLoading(false); }
 }

 return <section className="admin-data" aria-label={`Данные источника ${name}`}>
  <div className="admin-data-heading"><h2>{name}</h2>{userId === ARCHIVE_TARGET && <span>Только чтение</span>}</div>
  <nav className="admin-tabs" aria-label="Виды данных">
   {(Object.keys(categories) as Category[]).filter(key => key !== "personal" || userId !== ARCHIVE_TARGET).map(key =>
    <button key={key} type="button" aria-pressed={category === key} onClick={() => choose(key)}>{categories[key]}</button>)}
  </nav>
  {category === "personal" ? <AdminPersonalSection userId={userId} /> : <div className="admin-data-body" aria-busy={loading}>
   {item && <div className="admin-record-heading">
    <Button variant="ghost" onClick={() => { sequence.current++; setItem(null); setDetail(null); setChatCursor(null); setError(""); setLoading(false); }}><ArrowLeft aria-hidden="true" />К списку</Button>
    <h3>{item.label}</h3>
   </div>}
   {error && <div className="admin-feedback">
    <p role="alert">{error}</p><Button variant="outline" onClick={() => item ? void openRecord(category, item, chatCursor ?? undefined) : void loadList(category)}>Загрузить снова</Button>
   </div>}
   {loading && <p className="admin-muted" role="status">Загружаем данные…</p>}
   {item && detail !== null && <AdminDetail value={detail} view={`admin-${category}-get`} userId={userId} />}
   {item && chatCursor && !error && <Button variant="outline" disabled={loading} onClick={() => void openRecord("chats", item, chatCursor)}>Загрузить ещё сообщения</Button>}
   {!item && page && <>
    {!page.items.length && !page.cursor ? <p className="admin-muted">Здесь пока нет записей.</p> :
     <ul className="admin-items">{page.items.map(record => <li key={record.id}>
      <button type="button" onClick={() => void openRecord(category, record)}><span>{record.label}</span><ChevronRight aria-hidden="true" /></button>
     </li>)}</ul>}
    {page.cursor && !error && <Button variant="outline" disabled={loading} onClick={() => void loadList(category, page.cursor!)}>Показать ещё</Button>}
   </>}
  </div>}
 </section>;
}
