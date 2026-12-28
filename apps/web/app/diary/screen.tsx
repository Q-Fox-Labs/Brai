"use client";
// ABOUTME: Принимает аудиодневники и показывает обработанные записи в общей оболочке.
// ABOUTME: Повтор загрузки сохраняет ключ; принятый файл обрабатывается без браузера.
import {useCallback, useEffect, useRef, useState} from "react";
import {BookOpen, RefreshCw, Upload} from "lucide-react";
import WorkspaceFrame from "../shell/workspace-frame";
import {Button} from "@/components/ui/button";
import type {DiaryEntry, DiaryState, DiarySummary} from "./types";
import "./styles.css";
import {resumeUpload, uploadBytes, type UploadState} from "./upload";

type Props = {userId: string; onUnauthorized: () => void};
type UploadInput = {requestId: string; filename: string; mimeType: string; recordedAt: string | null; timezone: string};
const stage: Record<DiaryState, string> = {
  awaiting_upload: "Ожидает загрузки", transcribing: "Расшифровывается",
  correcting: "Подготавливается текст", ready: "Готово", needs_attention: "Нужно внимание",
};
const active = (state: DiaryState) => ["awaiting_upload", "transcribing", "correcting"].includes(state);
/** Файл может быть уже доступен до начала расшифровки. */
function stageName(entry: DiarySummary) {
  return entry.state === "awaiting_upload" && entry.audioArtifactId ? "Ожидает обработки" : stage[entry.state];
}
/** Показывает календарную дату без перевода между часовыми поясами. */
export function diaryDate(value: string | null): string {
  return value ? new Date(value + "T12:00:00").toLocaleDateString("ru-RU", {day: "numeric", month: "long", year: "numeric"}) : "Дата не определена";
}
function message(code?: string): string {
  if (code === "UPLOAD_INTERRUPTED") return "Загрузка прервалась. Выберите тот же файл ещё раз, чтобы продолжить её.";
  if (code === "TRANSCRIPT_LOST") return "Не удалось сохранить расшифровку. Исходное аудио остаётся в Дневнике.";
  if (code?.startsWith("LUNA_")) return "Подготовка текста остановилась. Исходная расшифровка сохранена; автоматического повтора нет.";
  if (code === "USER_REVOKED") return "Доступ к обработке этой записи изменился.";
  return "Обработка остановилась. Уже принятые материалы сохранены.";
}
/** Читает полный текст как текст: Markdown и инструкции дневника не исполняются. */
function updating(e: DiarySummary) { return active(e.state) || e.timelineStatus?.state === "analyzing" || e.timelineStatus?.state === "pending"; }

export function DiaryRecord({entry, userId, onRetry, retrying = false}: {entry: DiaryEntry; userId: string; onRetry?: () => void; retrying?: boolean}) {
  return <article className="diary-entry">
    <header><p className="diary-date">{diaryDate(entry.eventDate)}</p><h1>{entry.title}</h1>
      <p className="diary-muted">{stageName(entry)}</p>
    </header>
    {active(entry.state) && <p className="diary-processing" role="status">{entry.state === "awaiting_upload" && !entry.audioArtifactId ? "Загрузка ещё не подтверждена. Если передача прервалась, выберите тот же файл." : "Файл принят. Обработка продолжится на сервере."}</p>}
    {entry.audioProgress && <section className="diary-progress" aria-label="Обработка аудио" aria-live="polite">
      {[["Расшифровка", entry.audioProgress.transcribedFrames], ["Подготовка текста", entry.audioProgress.correctedFrames]].map(([label, frames]) => {
        const percent = Math.min(100, Math.floor(Number(frames) / entry.audioProgress!.totalFrames * 100));
        return <div key={label as string}><div className="diary-progress-label"><span>{label}</span><span>{percent}%</span></div><progress aria-label={label as string} max={100} value={percent}/></div>;
      })}
    </section>}
    {entry.state === "transcribing" && !entry.audioProgress && <p className="diary-muted">Подготавливаем аудио к расшифровке…</p>}
    {entry.state === "needs_attention" && <p className="diary-message diary-error" role="alert">{message(entry.errorCode ?? undefined)}</p>}
    {onRetry && entry.state === "needs_attention" && entry.errorCode === "TRANSCRIPTION_FAILED" && entry.rawText === null && <Button variant="outline" disabled={retrying} onClick={onRetry}>{retrying ? "Возобновляем…" : "Повторить расшифровку"}</Button>}
    {entry.timelineStatus && <p className="diary-muted" role="status">{{
      analyzing: "Брай проверяет даты в записи.",
      pending: `В таймлайн передано ${entry.timelineStatus.delivered ?? 0} из ${entry.timelineStatus.total ?? 0} событий.`,
      delivered: entry.timelineStatus.total ? `Событий в таймлайне: ${entry.timelineStatus.total}.` : "В записи нет подтверждённых событий с датой.",
      needs_attention: "Обработка событий приостановлена."
    }[entry.timelineStatus.state]}</p>}
    {onRetry && entry.timelineStatus?.state === "needs_attention" && <Button variant="outline" disabled={retrying} onClick={onRetry}>{retrying ? "Возобновляем…" : "Продолжить обработку"}</Button>}
    {entry.state === "ready" && (!entry.timelineStatus || entry.timelineStatus.state === "delivered") && entry.eventDate === null && <p className="diary-processing">В записи не удалось однозначно определить дату события.</p>}
    {entry.correctedText !== null && <div className="diary-text">{entry.correctedText}</div>}
    {entry.rawText !== null && <details className="diary-original"><summary>Исходная расшифровка</summary><div className="diary-text">{entry.rawText}</div></details>}
    {entry.dateEvidence && <details className="diary-original"><summary>Основание даты</summary><p>{entry.dateEvidence}</p></details>}
    {entry.source === "audio" && entry.audioArtifactId && <div className="diary-audio"><h2>Аудиозапись</h2><audio controls preload="none" src={"/api/diary/file?id=" + encodeURIComponent(entry.id) + "&account=" + encodeURIComponent(userId)}/></div>}
    <p className="diary-received">Добавлено {new Date(entry.createdAt).toLocaleString("ru-RU")}</p>
  </article>;
}
/** Новый аккаунт получает отдельный экземпляр экрана и прекращает прежние запросы. */
export default function DiaryScreen(props: Props) { return <DiaryAccount key={props.userId} {...props}/>; }

function DiaryAccount({userId, onUnauthorized}: Props) {
  const [entries, setEntries] = useState<DiarySummary[]>([]), [selected, setSelected] = useState<string | null>(null);
  const [entry, setEntry] = useState<DiaryEntry | null>(null), [loading, setLoading] = useState(true);
  const [reading, setReading] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false), [progress, setProgress] = useState<number | null>(null);
  const [uploadSize, setUploadSize] = useState<{loaded: number; total: number} | null>(null);
  const [hasMore, setHasMore] = useState(false), [paging, setPaging] = useState(false);
  const alive = useRef(true), lifetime = useRef<AbortController | null>(null), locked = useRef(false);
  const readEpoch = useRef(0), input = useRef<HTMLInputElement>(null), unauthorized = useRef(onUnauthorized);
  const attempts = useRef(new Map<string, UploadInput>()), latestEntry = useRef(entry);
  latestEntry.current = entry;
  if (lifetime.current === null) lifetime.current = new AbortController();
  unauthorized.current = onUnauthorized;
  useEffect(() => { const controller = new AbortController(); lifetime.current = controller; alive.current = true; return () => {alive.current = false; controller.abort(); readEpoch.current++;}; }, []);
  const api = useCallback(async (path: string, options: RequestInit = {}) => {
    const signal = lifetime.current!.signal;
    const response = await fetch("/api/diary" + path, {...options, cache: "no-store", signal,
      headers: {"x-brai-user": userId, ...options.headers}});
    if (response.status === 401) {unauthorized.current(); throw new Error("Войдите снова, чтобы открыть Дневник.");}
    if (!response.ok) {
      const value = await response.json().catch(() => ({}));
      if (response.status === 409 && value.code === "CONTENT_CONFLICT") {
        throw Object.assign(new Error("Сохранённый файл отличается. Выберите исходный файл."), {status: 400});
      }
      if (response.status === 413 && value.code === "OWNER_QUOTA_EXCEEDED") {
        throw Object.assign(new Error("Личное хранилище заполнено. Освободите место и продолжите загрузку."), {status:413});
      }
      throw Object.assign(new Error(response.status === 413 ? "Файл превышает допустимый размер." : value.code === "IDEMPOTENCY_CONFLICT" ? "Для этой попытки уже принят другой файл. Выберите исходный файл." : "Не удалось подтвердить действие. Обновите запись перед повтором."), {status: response.status});
    }
    const value = await response.json();
    if (signal.aborted) throw new DOMException("Request stopped", "AbortError");
    return value;
  }, [userId]);
  const refresh = useCallback(async () => {
    const data = await api("?offset=0");
    if (!alive.current) return;
    setEntries(data.entries); setHasMore(data.entries.length === 50);
  }, [api]);
  useEffect(() => {void refresh().catch(e => {if (alive.current && e.name !== "AbortError") setError(e.message);}).finally(() => {if (alive.current) setLoading(false);});}, [refresh]);
  const open = useCallback(async (id: string, quiet = false) => {
    const epoch = ++readEpoch.current;
    if (!quiet) {setSelected(id); setEntry(null); setReading(true); setError("");}
    try {
      const data = await api("/entry?id=" + encodeURIComponent(id));
      if (alive.current && epoch === readEpoch.current) setEntry(data.entry);
    } catch (e) {if (alive.current && epoch === readEpoch.current) setError((e as Error).message);}
    finally {if (alive.current && epoch === readEpoch.current) setReading(false);}
  }, [api]);
  // AIDEV-NOTE: Только чтение статуса; polling никогда не запускает повтор обработки.
  useEffect(() => {
    if (!entries.some(updating)) return;
    let timer: ReturnType<typeof setTimeout>, stopped = false;
    const poll = async () => {
      try {await refresh(); if (!stopped && selected && (!latestEntry.current || updating(latestEntry.current))) await open(selected, true);} catch { /* Сохранённый список остаётся доступным при обрыве. */ }
      if (!stopped && alive.current) timer = setTimeout(() => void poll(), 4000);
    };
    timer = setTimeout(() => void poll(), 4000); return () => {stopped = true; clearTimeout(timer);};
  }, [entries.some(updating), refresh, selected, open]);

  function uploadInput(file: File): UploadInput {
    const fingerprint = JSON.stringify([file.name, file.size, file.lastModified]);
    const key = "brai.diary.upload:" + userId + ":" + fingerprint;
    let prior = attempts.current.get(key);
    try {
      const stored = JSON.parse(localStorage.getItem(key) ?? "null");
      if (!prior && stored && typeof stored.requestId === "string" && /^[0-9a-f-]{36}$/i.test(stored.requestId)
        && stored.filename === file.name && typeof stored.mimeType === "string"
        && (stored.recordedAt === null || typeof stored.recordedAt === "string") && typeof stored.timezone === "string") prior = stored;
    } catch { /* Работа продолжается с ключом в памяти, если storage недоступен. */ }
    if (!prior) prior = {requestId: crypto.randomUUID(), filename: file.name, mimeType: mime(file), recordedAt: null, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"};
    attempts.current.set(key, prior);
    try {localStorage.setItem(key, JSON.stringify(prior));} catch { /* Отказ хранения не теряет текущий ключ. */ }
    return prior;
  }
  function mime(file: File): string {
    const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
    const known: Record<string, string> = {mp3: "audio/mpeg", m4a: "audio/mp4", mp4: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg", opus: "audio/opus", webm: "audio/webm", flac: "audio/flac", aac: "audio/aac"};
    return file.type.startsWith("audio/") ? file.type : known[extension] ?? "";
  }
  function prepare(metadata: UploadInput) {
    return api("/materials", {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify(metadata)});
  }
  async function put(id: string, file: File, metadata: UploadInput, preparedReady: boolean) {
    const signal = lifetime.current!.signal;
    let confirmed = preparedReady;
    await resumeUpload(file, {
      signal,
      read: () => api("/upload?entry=" + encodeURIComponent(id)) as Promise<UploadState>,
      async verifyWhole() {
        await api("/upload?entry=" + encodeURIComponent(id), {
          method: "PUT", headers: {"x-content-size": String(file.size)}, body: file,
        });
        confirmed = true;
      },
      progress: (loaded, total) => {if (alive.current) {setProgress(Math.round(loaded / total * 100)); setUploadSize({loaded, total});}},
      waiting: () => {if (alive.current) setNotice("Связь прервалась. Продолжим загрузку после восстановления соединения…");},
      send: (part, offset, chain) => new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        const stop = () => xhr.abort(), done = () => signal.removeEventListener("abort", stop);
        xhr.open("PATCH", "/api/diary/upload?entry=" + encodeURIComponent(id));
        xhr.setRequestHeader("x-brai-user", userId); xhr.setRequestHeader("x-content-size", String(file.size));
        xhr.setRequestHeader("upload-offset", String(offset)); xhr.setRequestHeader("upload-chain", chain); xhr.timeout = 30 * 60 * 1000;
        xhr.upload.onprogress = event => {if (alive.current && event.lengthComputable) {
          const loaded = Math.min(file.size, offset + event.loaded);
          setProgress(Math.round(loaded / file.size * 100)); setUploadSize({loaded, total: file.size});
        }};
        xhr.onload = () => {done(); if (xhr.status === 401) unauthorized.current();
          if (xhr.status >= 200 && xhr.status < 300) {
            if (offset + part.size === file.size) confirmed = true;
            if (alive.current) setNotice("Загружаем " + file.name);
            resolve();
          }
          else {
            let message = "Не удалось подтвердить часть файла.";
            if (xhr.status === 413) {
              try {
                if (JSON.parse(xhr.responseText)?.code === "OWNER_QUOTA_EXCEEDED") {
                  message = "Личное хранилище заполнено. Освободите место и продолжите загрузку.";
                }
              } catch { /* Прокси может вернуть обычный текст. */ }
            }
            reject(Object.assign(new Error(message), {status: xhr.status}));
          }
        };
        xhr.onerror = xhr.ontimeout = xhr.onabort = () => {done(); reject(new Error("Соединение прервалось."));};
        signal.addEventListener("abort", stop, {once: true});
        if (signal.aborted) {done(); reject(new DOMException("Остановлено", "AbortError")); return;}
        xhr.send(part);
      }),
    });
    if (!confirmed) {
      // После обрыва последнего PATCH чтение подтверждает байты, но запись Дневника могла отстать.
      const receipt = await prepare(metadata);
      if (!receipt.ready || receipt.entry.id !== id || !receipt.entry.audioArtifactId) {
        throw new Error("Не удалось подтвердить приём файла в Дневнике. Выберите его снова.");
      }
    }
  }
  async function retry() {
    if (locked.current || !entry) return;
    const id = entry.id, storageKey = "brai.diary.retry:" + userId + ":" + id + ":" + (entry.timelineStatus?.attemptId ?? entry.transcriptionRetry?.key ?? "initial");
    locked.current = true; setBusy(true); setError(""); setNotice("");
    try {
      let requestId: string | null = null;
      try {requestId = localStorage.getItem(storageKey);} catch { /* Ключ текущего действия сохранится до ответа. */ }
      if (!requestId || !/^[0-9a-f-]{36}$/i.test(requestId)) requestId = crypto.randomUUID();
      try {localStorage.setItem(storageKey, requestId);} catch { /* Сервер сверяет ключ и терминальный исход прежней попытки. */ }
      await api("/retry?id=" + encodeURIComponent(id), {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({requestId})});
      if (alive.current) setNotice("Обработка записи возобновлена.");
      await refresh(); await open(id, true);
    } catch (e) {if (alive.current) {setError((e as Error).message); await refresh().catch(() => {}); await open(id, true);}}
    finally {locked.current = false; if (alive.current) setBusy(false);}
  }
  async function upload(files: File[]) {
    if (locked.current || !files.length) return;
    locked.current = true; setBusy(true); setError(""); setNotice("");
    try {
      for (const file of files) {
        if (!file.size || file.size > 2147483648 || !mime(file)) throw new Error("Выберите непустую аудиозапись размером до 2 ГБ.");
        const metadata = uploadInput(file);
        setNotice("Загружаем " + file.name); setProgress(0); setUploadSize({loaded: 0, total: file.size});
        const prepared = await prepare(metadata);
        if (!alive.current) return;
        const id = prepared.entry.id as string;
        // Совпадение имени, размера и времени изменения не гарантирует совпадение байтов.
        await put(id, file, metadata, prepared.ready);
        if (!alive.current) return;
        setNotice("Файл принят. Можно закрыть страницу."); setProgress(null);
        await refresh(); await open(id);
      }
    } catch (e) {if (alive.current) {setNotice(""); setError((e as Error).message); void refresh().catch(() => {});}}
    finally {locked.current = false; if (alive.current) {setBusy(false); setProgress(null); setUploadSize(null);}}
  }
  const rail = <div className="diary-rail">
    <Button onClick={() => input.current?.click()} disabled={busy}><Upload size={16}/> Загрузить аудио</Button>
    {loading ? <p role="status">Открываем Дневник…</p> : !entries.length ? <p>Сохранённые записи появятся здесь.</p> : <nav aria-label="Записи Дневника">{entries.map(item => <button key={item.id} type="button" className={selected === item.id ? "selected" : ""} onClick={() => void open(item.id)} aria-current={selected === item.id ? "page" : undefined}><strong>{item.title}</strong><span>{diaryDate(item.eventDate)}</span><small>{stageName(item)}{item.audioProgress && item.state === "transcribing" ? " · " + Math.floor(item.audioProgress.transcribedFrames / item.audioProgress.totalFrames * 100) + "%" : ""}</small></button>)}</nav>}
    {hasMore && <Button variant="outline" disabled={paging} onClick={() => {setPaging(true); void api("?offset=" + entries.length).then(data => {if (alive.current) {setEntries(old => [...old, ...data.entries.filter((row: DiarySummary) => !old.some(x => x.id === row.id))]); setHasMore(data.entries.length === 50);}}).catch(e => {if (alive.current) setError(e.message);}).finally(() => {if (alive.current) setPaging(false);});}}>Ещё записи</Button>}
  </div>;
  return <WorkspaceFrame section="diary" userId={userId} title="Дневник" railTitle="Записи" rail={rail}>
    <input className="diary-file-input" ref={input} type="file" multiple accept="audio/*,.mp3,.m4a,.wav,.ogg,.opus,.webm,.flac,.aac" aria-label="Выбрать аудиодневники" disabled={busy} onChange={event => {const files = Array.from(event.target.files ?? []); event.target.value = ""; void upload(files);}}/>
    <div className="diary-screen">
      <div className="diary-toolbar"><p>Голосовые записи и тексты дневника</p><Button variant="outline" disabled={busy} onClick={() => {setError(""); void refresh().then(() => selected ? open(selected, true) : undefined).catch(e => {if (alive.current) setError(e.message);});}} aria-label="Обновить Дневник" title="Обновить список и состояние записей"><RefreshCw size={16}/></Button></div>
      {error && <p className="diary-message diary-error" role="alert">{error}</p>}
      {notice && <div className="diary-message" role="status"><p>{notice}</p>{progress !== null && <><progress value={progress} max={100}/><span>{progress}%</span>{uploadSize && <small>{uploadBytes(uploadSize.loaded)} из {uploadBytes(uploadSize.total)}</small>}<small>Не закрывайте страницу до окончания загрузки.</small></>}</div>}
      {reading && !entry ? <p role="status">Читаем запись…</p> : entry ? <DiaryRecord entry={entry} userId={userId} onRetry={() => void retry()} retrying={busy}/> : <div className="diary-empty"><BookOpen size={36} strokeWidth={1.3}/><h1>Сохрани свой день</h1><p>Загрузи аудиозапись. Мы расшифруем её,<br/>подготовим текст и определим дату событий.</p><Button onClick={() => input.current?.click()} disabled={busy}><Upload size={16}/> Загрузить аудио</Button></div>}
    </div>
  </WorkspaceFrame>;
}
