"use client";
// ABOUTME: Показывает администраторам DEV все переписки с агентом в привычной оболочке.
// ABOUTME: Опрос читает Hermes через административный API и не отправляет сообщения пользователям.
import { useEffect, useId, useRef, useState } from "react";
import WorkspaceFrame from "../shell/workspace-frame";
import TelegramEntities, { telegramHref } from "./telegram-entities";
import TelegramRichMessage from "./telegram-rich";
import { ADMIN_CHAT_PAGE_SIZE, AdminChatError, chatParticipant, adminChatKey, groupAdminMessages, latestAdminChat, loadAdminChats, mergeAdminMessages, readAdminChat, selectedChatUnavailable, type AdminChat, type ChatMessage, type ChatAttachment, type ChatOwner, type TelegramSummary } from "./admin-chat-client";
import "./telegram-observer.css";

type History = { key: string; messages: ChatMessage[]; cursor: string | null; updatesCursor?: string };
const emptyHistory = (key = ""): History => ({ key, messages: [], cursor: null });
function time(value: string) {
  return Number.isNaN(Date.parse(value)) ? "" : new Intl.DateTimeFormat("ru", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(value));
}
function participantName(chat: AdminChat) {
  return chat.participant?.name || chat.participant?.telegramId || chat.owner.name || chat.owner.telegramId || "Пользователь";
}

function topicTitle(chat: AdminChat) {
  if (chat.title) return chat.title;
  const thread = /^\["-?\d+","([1-9]\d*)"\]$/.exec(chat.id)?.[1];
  return thread && thread !== "1" ? `Тема №${thread}` : "Общий чат";
}
/** Миниатюра хранится у Brai; браузер не обращается к Telegram. */
function ParticipantAvatar({ chat }: { chat: AdminChat }) {
  const avatar = chat.participant?.avatar;
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [avatar]);
  return <span className="tg-avatar" aria-hidden="true">{avatar && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(avatar) && !failed
    ? <img src={avatar} alt="" width={40} height={40} loading="lazy" onError={() => setFailed(true)} />
    : Array.from(chat.participant?.name || chat.participant?.username || chat.owner.name || "П")[0]}</span>;
}

function fileSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} Б`;
  const unit = bytes < 1024 ** 2 ? 1 : bytes < 1024 ** 3 ? 2 : 3;
  return `${new Intl.NumberFormat("ru", { maximumFractionDigits: 1 }).format(bytes / 1024 ** unit)} ${["", "КБ", "МБ", "ГБ"][unit]}`;
}

/** Показывает оригинал медиа и отдельную ссылку на скачивание через проверку доступа. */
function MessageAttachment({ file, owner, message }: { file: ChatAttachment; owner: string; message: ChatMessage }) {
  const [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const download = "/api/admin?" + new URLSearchParams({ operation: "admin-artifacts-download", userId: owner, artifactId: file.artifactId });
  const preview = download + "&preview=1";
  const mime = file.mimeType.toLowerCase().split(";", 1)[0].trim();
  const image = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"].includes(mime);
  const audio = ["audio/ogg", "audio/opus", "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/webm", "audio/wav", "audio/x-wav", "audio/flac"].includes(mime);
  const video = ["video/mp4", "video/webm", "video/ogg"].includes(mime);
  const inline = (image || video) && ["photo", "video", "video_note", "animation", "sticker"].includes(message.messageType ?? "");
  const hidden = !revealed && message.presentation?.mediaSpoiler && (image || video);
  const type = image ? "Изображение" : audio ? "Аудиозапись" : video ? "Видео" : (/\.([a-z0-9]{1,8})$/i.exec(file.filename)?.[1].toUpperCase() || "Файл");
  return <figure className="tg-attachment" data-media={inline ? message.messageType : undefined}>
    {hidden && <button className="tg-media-spoiler" type="button" onClick={() => setRevealed(true)}>Показать вложение</button>}
    {!hidden && !failed && image && <a className="tg-media-preview" href={preview} target="_blank" rel="noopener noreferrer" aria-label={`Открыть изображение ${file.filename}`}><img key={attempt} src={preview} alt={file.filename} loading="lazy" onError={() => setFailed(true)} /></a>}
    {!failed && audio && <audio key={attempt} controls preload="metadata" src={preview} aria-label={`Аудиозапись ${file.filename}`} onError={() => setFailed(true)} />}
    {!hidden && !failed && video && <video key={attempt} controls playsInline preload="metadata" src={preview} aria-label={`Видео ${file.filename}`} onError={() => setFailed(true)} />}
    {failed && <div className="tg-media-error" role="status">Не удалось открыть медиа. Можно скачать файл или <button type="button" onClick={() => { setFailed(false); setAttempt(value => value + 1); }}>повторить</button>.</div>}
    {inline && !failed ? !hidden && <a className="tg-media-download" href={download} download={file.filename} aria-label={`Скачать ${file.filename}`}>↓</a> : <figcaption><a className="tg-file-card" href={download} download={file.filename} aria-label={`Скачать ${file.filename}`}>
      <span className="tg-file-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8Z" /><path d="M14 3v5h5M8 13h8M8 17h5" /></svg></span>
      <span className="tg-file-copy"><strong>{file.filename}</strong><span>{[type, fileSize(file.sizeBytes)].filter(Boolean).join(" · ")}</span></span>
      <span className="tg-file-download" aria-hidden="true"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="M12 3v12m-5-5 5 5 5-5M5 16v4h14v-4" /></svg><span>Скачать</span></span>
    </a></figcaption>}
  </figure>;
}

function MessageSummary({ summary }: { summary: TelegramSummary }) {
  if (summary.kind === "poll") return <div className="tg-poll">
    <strong>{summary.question}</strong>
    {summary.options.map((option, index) => <div key={index}><span>{option.text}</span><span>{option.votes}</span></div>)}
    <small>Голосов: {summary.total_voter_count}{summary.is_closed && " · завершён"}</small>
  </div>;
  if (summary.kind === "contact") return <div className="tg-contact">
    <strong>{[summary.first_name, summary.last_name].filter(Boolean).join(" ")}</strong>
    <span>{summary.phone_number}</span>
  </div>;
  if (summary.kind === "dice") return <p className="tg-dice">{summary.emoji} <span>{summary.value}</span></p>;
  const coordinates = [summary.latitude, summary.longitude];
  return <div className="tg-text">
    <strong>{summary.title || "Местоположение"}</strong>
    {summary.address && <div>{summary.address}</div>}
    {coordinates.every(Number.isFinite) && <div><a href={`https://www.openstreetmap.org/?mlat=${summary.latitude}&mlon=${summary.longitude}#map=16/${summary.latitude}/${summary.longitude}`} target="_blank" rel="noopener noreferrer">Открыть на карте</a></div>}
  </div>;
}

/** Сохраняет подписи отдельных элементов и положение общей подписи относительно альбома. */
export function AdminMessageBody({ message, owner, album = [message], anchorPrefix = "" }: { message: ChatMessage; owner: string; album?: ChatMessage[]; anchorPrefix?: string }) {
  const captions = album.filter(item => item.text || item.richMessage);
  const media = album.filter(item => item.attachments?.length || item.attachmentState === "pending");
  const grid = !!message.presentation?.mediaGroupId && media.length > 1
    && media.every(item => item.messageType === "photo" || item.messageType === "video");
  const caption = (item: ChatMessage) => <div className="tg-text" key={item.id}>
    {item.richMessage
      ? <TelegramRichMessage value={item.richMessage} messageId={anchorPrefix + item.id} fallback={item.text} />
      : <TelegramEntities text={item.text} entities={item.presentation?.entities} />}
  </div>;
  return <>
    {message.presentation?.summary && <MessageSummary summary={message.presentation.summary} />}
    {(media.length ? captions.filter(item => item.richMessage || item.presentation?.captionAboveMedia) : captions).map(caption)}
    {media.length > 0 && <div className={grid ? "tg-attachments tg-album" : "tg-attachments"}>{media.flatMap(item =>
      item.attachments?.length
        ? item.attachments.map(file => <MessageAttachment key={item.id + ":" + file.artifactId} file={file} owner={owner} message={item} />)
        : [<p className="tg-muted tg-media-missing" role="status" key={item.id}>Вложение пока недоступно.</p>],
    )}</div>}
    {media.length > 0 && captions.filter(item => !item.richMessage && !item.presentation?.captionAboveMedia).map(caption)}
    {album.flatMap(item => (item.presentation?.buttons ?? []).map((row, index) => <div className="tg-buttons" key={item.id + ":" + index}>{row.map((button, column) => {
      const href = telegramHref(button.url ?? undefined);
      return href ? <a key={column} href={href} target="_blank" rel="noopener noreferrer">{button.text}</a> : <span key={column}>{button.text}</span>;
    })}</div>))}
  </>;
}

/** Сохраняет историю и прокрутку; скрытый раздел не опрашивает сервер, потеря прав очищает экран. */
export default function AdminChats({ userId, active, onUnauthorized, source, embedded }: {
  userId: string; active: boolean; onUnauthorized: () => void; embedded?: boolean;
  source?: { list: (previous: AdminChat[], signal: AbortSignal) => ReturnType<typeof loadAdminChats>;
    latest: typeof latestAdminChat };
}) {
  const [chats, setChats] = useState<AdminChat[]>([]), [selected, setSelected] = useState<AdminChat | null>(null);
  const [unavailable, setUnavailable] = useState<ChatOwner[]>([]);
  const [history, setHistory] = useState<History>(emptyHistory);
  const [listError, setListError] = useState(""), [messageError, setMessageError] = useState(""), [denied, setDenied] = useState(false);
  const [listSize, setListSize] = useState(ADMIN_CHAT_PAGE_SIZE);
  const [loadedListSize, setLoadedListSize] = useState(0), [hasMoreChats, setHasMoreChats] = useState(false);
  const [listReady, setListReady] = useState(false), [listAttempt, setListAttempt] = useState(0);
  const [loading, setLoading] = useState(false), [connected, setConnected] = useState(false), [newCount, setNewCount] = useState(0);
  const [visible, setVisible] = useState(true);
  const anchorPrefix = useId() + "-";
  const chatsRef = useRef(chats), historyRef = useRef(history), scroll = useRef<HTMLDivElement>(null), follow = useRef(true);
  const olderRequest = useRef<AbortController | null>(null), olderBusy = useRef(false), deniedRef = useRef(false);
  const unauthorized = useRef(onUnauthorized); unauthorized.current = onUnauthorized;
  chatsRef.current = chats;
  const selectedKey = selected ? adminChatKey(selected) : "";
  const shown = history.key === selectedKey ? history : emptyHistory(selectedKey);
  const running = active && visible && !denied;
  const saveHistory = (value: History) => { historyRef.current = value; setHistory(value); };
  const reject = (error: unknown) => {
    if (!(error instanceof AdminChatError) || ![401, 403].includes(error.status)) return false;
    deniedRef.current = true; setDenied(true); setListReady(false); setChats([]); setUnavailable([]); saveHistory(emptyHistory()); setSelected(null);
    if (error.status === 401) unauthorized.current();
    return true;
  };
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== "hidden");
    update(); document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  useEffect(() => {
    if (!running) return;
    const controller = new AbortController(); let timer: ReturnType<typeof setTimeout>;
    const accept = (value: Awaited<ReturnType<typeof loadAdminChats>>) => {
      if (controller.signal.aborted || deniedRef.current) return;
      setChats(value.chats);
      setUnavailable(value.unavailable); setListError("");
      setLoadedListSize(listSize); setHasMoreChats(value.hasMore ?? false); setListReady(true);
      setSelected(current => {
        if (current) {
          const updated = value.chats.find(chat => adminChatKey(chat) === adminChatKey(current));
          if (updated) return updated;
          if (value.ownerIds?.has(current.owner.id) && (value.hasMore || selectedChatUnavailable(current, value.unavailable))) return current;
        }
        return value.chats[0] || null;
      });
    };
    const refresh = async () => {
      try {
        accept(await (source?.list(chatsRef.current, controller.signal) ?? loadAdminChats(chatsRef.current, controller.signal, listSize, rows => {
          if (controller.signal.aborted || deniedRef.current) return;
          // Открывать чат автоматически можно только после общей сортировки всех профилей.
          setChats(rows);
          setListReady(true);
          setListError("");
        })));
      } catch (error) {
        if (!controller.signal.aborted) {
          if (reject(error)) controller.abort();
          else setListError("Не удалось обновить список чатов. Повторяем подключение.");
        }
      }
      finally { if (!controller.signal.aborted && !deniedRef.current) timer = setTimeout(() => { void refresh(); }, 10000); }
    };
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [running, listAttempt, listSize]);

  useEffect(() => {
    olderRequest.current?.abort(); olderBusy.current = false;
    saveHistory(emptyHistory(selectedKey)); setNewCount(0); setMessageError(""); setConnected(false); follow.current = true;
  }, [selectedKey]);
  useEffect(() => {
    if (!running || !selected) return;
    const chat = selected, controller = new AbortController(); let timer: ReturnType<typeof setTimeout>;
    setLoading(!historyRef.current.messages.length);
    const refresh = async () => {
      try {
        const previous = historyRef.current;
        const page = await (source?.latest ?? latestAdminChat)(chat, previous.messages.at(-1)?.id, controller.signal, previous.updatesCursor);
        if (controller.signal.aborted || deniedRef.current) return;
        const current = historyRef.current;
        if (!follow.current) {
          const existing = new Set(current.messages.map(message => message.id));
          const additions = groupAdminMessages(mergeAdminMessages(current.messages, page.messages))
            .filter(group => group.every(message => !existing.has(message.id))).length;
          if (additions) setNewCount(count => count + additions);
        }
        saveHistory({ key: selectedKey, messages: mergeAdminMessages(current.messages, page.messages), cursor: current.messages.length ? current.cursor : page.nextCursor, updatesCursor: page.updatesCursor ?? current.updatesCursor });
        setMessageError(""); setConnected(true);
      } catch (error) {
        if (!controller.signal.aborted) { setConnected(false); if (!reject(error)) setMessageError("Не удалось обновить переписку. Повторяем подключение."); }
      } finally { if (!controller.signal.aborted && !deniedRef.current) { setLoading(false); timer = setTimeout(() => { void refresh(); }, 3000); } }
    };
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); olderRequest.current?.abort(); olderBusy.current = false; };
  }, [running, selectedKey]);
  useEffect(() => { if (follow.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; }, [history]);
  const older = async () => {
    if (!selected || !shown.cursor || olderBusy.current) return;
    const controller = new AbortController(); olderRequest.current = controller; olderBusy.current = true; setLoading(true);
    const container = scroll.current, height = container?.scrollHeight ?? 0;
    try {
      const page = await readAdminChat(selected, controller.signal, shown.cursor);
      if (controller.signal.aborted || deniedRef.current) return;
      follow.current = false;
      const current = historyRef.current;
      // Пока читалась старая страница, опрос мог уже получить правку или удаление.
      saveHistory({ key: selectedKey, messages: mergeAdminMessages(page.messages, current.messages), cursor: page.nextCursor, updatesCursor: current.updatesCursor });
      setMessageError("");
      requestAnimationFrame(() => { if (container && !controller.signal.aborted) container.scrollTop += container.scrollHeight - height; });
    } catch (error) { if (!controller.signal.aborted && !reject(error)) setMessageError("Не удалось загрузить более ранние сообщения. Попробуйте ещё раз."); }
    finally { if (!controller.signal.aborted) { olderBusy.current = false; setLoading(false); } }
  };
  const offline = !!messageError || !!listError || selectedChatUnavailable(selected, unavailable);
  const ready = selected ? connected : listReady;
  const status = offline ? "Нет связи" : ready ? "В эфире" : "Подключение";
  const groups = groupAdminMessages(shown.messages);
  const replyTargets = new Map(groups.flatMap(group => group.map(message => [message.id, { message, anchor: group[0].id }] as const)));
  const moreChats = () => {
    if (running && hasMoreChats && loadedListSize === listSize) {
      setListSize(size => size === loadedListSize ? size + ADMIN_CHAT_PAGE_SIZE : size);
    }
  };
  const rail = <aside className="tg-sidebar" aria-label="Список чатов">
    <div className="tg-chat-list" onScroll={event => {
      const list = event.currentTarget;
      if (list.scrollHeight - list.scrollTop - list.clientHeight <= 1) moreChats();
    }}>{chats.map(chat => <button type="button" className="tg-chat" data-frame-close-rail data-selected={selectedKey === adminChatKey(chat)} key={adminChatKey(chat)} onClick={() => setSelected(chat)}>
      <ParticipantAvatar chat={chat} />
      {embedded ? <span className="tg-chat-copy"><strong>{chat.title || chatParticipant(chat)}</strong><span>{[chat.participant?.username ? "@" + chat.participant.username : "", time(chat.updatedAt)].filter(Boolean).join(" · ")}</span></span>
        : <span className="tg-chat-copy tg-admin-chat-copy">
          <strong title={topicTitle(chat)}>{topicTitle(chat)}</strong>
          <span className="tg-admin-chat-meta">
            <span className="tg-admin-chat-name" title={participantName(chat)}>{participantName(chat)}</span>
            <time dateTime={chat.updatedAt}>{time(chat.updatedAt)}</time>
          </span>
        </span>}
    </button>)}
    {hasMoreChats && !denied && <button type="button" className="tg-older tg-more-chats" disabled={loadedListSize !== listSize} onClick={moreChats}>
      {loadedListSize === listSize ? "Показать ещё чаты" : "Загружаем чаты…"}
    </button>}
    {unavailable.map(owner => <p className="tg-error" role="status" key={owner.id}>{owner.name || owner.telegramId || owner.id}: источник чатов недоступен. Повторяем подключение.</p>)}{listError && <p className="tg-error" role="status">{listError}</p>}{!chats.length && !denied && (!listReady || listError) && <p className="tg-empty-list" role="status">{!listError && "Загружаем чаты… "}<button type="button" onClick={() => setListAttempt(attempt => attempt + 1)}>Повторить подключение</button></p>}{!chats.length && listReady && !unavailable.length && !listError && !denied && <p className="tg-empty-list">Чаты появятся здесь после первого сообщения.</p>}</div>
  </aside>;
  const conversation = <section className="tg-main" aria-label="Переписка">
      {(messageError || denied || selectedChatUnavailable(selected, unavailable)) && <p className="tg-error" role="status">{denied ? "Сервер отклонил доступ к чатам. Обновите страницу; если ошибка повторится, проверьте доступ к разделу." : messageError || "Источник чатов выбранного профиля недоступен. Повторяем подключение."}</p>}
      <div ref={scroll} className="tg-conversation" onScroll={event => { const el = event.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100; if (follow.current) setNewCount(0); }}>
        {!selected ? <div className="tg-empty"><h2>Выберите чат</h2><p>Здесь появятся переписки с агентом.</p></div> : <div className="tg-timeline">
          {shown.cursor && <button type="button" className="tg-older" disabled={loading} onClick={() => { void older(); }}>Показать более ранние</button>}
          {loading && !shown.messages.length && <p className="tg-muted" role="status">Загружаем сообщения…</p>}
          {!loading && connected && !messageError && !shown.messages.length && <p className="tg-muted" role="status">Точная копия прежней переписки отсутствует. Новые сообщения появятся здесь автоматически. Ранее сохранённые файлы доступны в <a href="/admin">Админке</a>.</p>}
          {groups.map(album => {
            const message = album[0];
            const reply = album.find(item => item.presentation?.replyToId)?.presentation?.replyToId;
            const target = reply ? replyTargets.get(reply) : undefined;
            return <article id={anchorPrefix + message.id} className="tg-message" data-direction={message.role === "user" ? "in" : "out"} key={message.id}>
              <div className="tg-message-meta"><strong>{message.role === "assistant" ? "Brai" : [message.authorName, message.authorUsername ? "@" + message.authorUsername : ""].filter(Boolean).join(" · ") || chatParticipant(selected)}</strong><time>{time(message.createdAt)}</time>{album.some(item => item.editedAt) && <span>изменено</span>}</div>
              {target ? <a className="tg-reply" href={"#" + encodeURIComponent(anchorPrefix + target.anchor)}>
                <strong>{target.message.role === "assistant" ? "Brai" : target.message.authorName || chatParticipant(selected)}</strong>
                <span>{target.message.richMessage ? "Статья" : target.message.presentation?.entities?.some(entity => entity.type === "spoiler")
                  ? "Сообщение со скрытым текстом" : target.message.text || "Вложение"}</span>
              </a> : reply && <p className="tg-reply">Ответ на сообщение</p>}
              <AdminMessageBody message={message} owner={selected.owner.id} album={album} anchorPrefix={anchorPrefix} />
            </article>;
          })}
        </div>}
      </div>
      {newCount > 0 && <button type="button" className="tg-new" onClick={() => { follow.current = true; setNewCount(0); if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight; }}>Новые сообщения: {newCount} ↓</button>}
    </section>;
  if (embedded) return <div className="welcome-chat-view">{rail}{conversation}</div>;
  return <WorkspaceFrame section="agent" userId={userId} title={selected ? participantName(selected) : "Агент"} titleDetail={selected?.participant?.username ? "@" + selected.participant.username : undefined} railTitle="Чаты" railStatus={<span className="tg-live" data-state={offline ? "offline" : ready ? "live" : "loading"} role="status" title={status}><i aria-hidden="true" /><span>{status}</span></span>} rail={rail}>{conversation}</WorkspaceFrame>;
}
