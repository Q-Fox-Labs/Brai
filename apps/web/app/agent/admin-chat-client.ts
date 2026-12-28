// ABOUTME: Читает чаты разных профилей через существующие административные операции Web.
// ABOUTME: Сохраняет владельца в ключах и дочитывает пропущенные сообщения после разрыва связи.
export type ChatOwner = { id: string; name: string; profileId?: string | null; telegramId?: string | null };
export type TelegramProfile = { telegramId: string | null; name: string; username?: string | null; avatar?: string | null };
export type AdminChat = { id: string; title: string; updatedAt: string; owner: ChatOwner; participant?: TelegramProfile };
/** Имя именно аккаунта диалога, включая второй подключённый Telegram. */
export function chatParticipant(chat: AdminChat): string {
  const person = chat.participant;
  if (person?.name || person?.username) return [person.name, person.username ? "@" + person.username : ""].filter(Boolean).join(" · ");
  return person?.telegramId || chat.owner.name || chat.owner.telegramId || "Пользователь";
}
export type ChatAttachment = { artifactId: string; filename: string; mimeType: string; sizeBytes?: number };
export type TelegramEntity = { type: string; offset: number; length: number; url?: string; language?: string; userId?: string };
export type TelegramSummary =
  | { kind: "poll"; question: string; options: { text: string; votes: number }[]; total_voter_count: number; is_closed: boolean }
  | { kind: "contact"; first_name: string; last_name?: string; phone_number: string }
  | { kind: "location" | "venue"; latitude: number; longitude: number; title?: string; address?: string }
  | { kind: "dice"; emoji: string; value: number };
export type ChatMessage = {
  id: string; role: "user" | "assistant"; text: string; createdAt: string; authorName?: string; authorUsername?: string;
  attachments?: ChatAttachment[]; attachmentState?: string; messageType?: string; editedAt?: string | null; richMessage?: unknown; deleted?: boolean;
  presentation?: {
    entities?: TelegramEntity[]; mediaGroupId?: string; captionAboveMedia?: boolean; mediaSpoiler?: boolean;
    replyToId?: string; summary?: TelegramSummary; buttons?: { text: string; url?: string | null }[][];
  };
};
export type ChatPage = { source?: "telegram"; messages: ChatMessage[]; nextCursor: string | null; updatesCursor?: string };

/** Собирает уже загруженные сообщения одного чата по подтверждённому Telegram media_group_id. */
export function groupAdminMessages(messages: ChatMessage[]): ChatMessage[][] {
  const groups = new Map<string, ChatMessage[]>();
  const timeline: ChatMessage[][] = [];
  for (const message of messages) {
    if (message.deleted) continue;
    const groupId = message.presentation?.mediaGroupId;
    if (groupId) {
      const key = JSON.stringify([message.id.startsWith("-"), message.role, groupId]);
      const group = groups.get(key);
      if (group) group.push(message);
      else {
        const album = [message];
        groups.set(key, album);
        timeline.push(album);
      }
    } else if (message.text.length || message.richMessage || message.attachments?.length || message.attachmentState === "pending" || message.presentation?.summary) {
      timeline.push([message]);
    }
  }
  return timeline;
}

/** Отказ HTTP; 401/403 прекращают просмотр и удаляют уже показанные данные. */
export class AdminChatError extends Error {
  status: number;
  constructor(status: number) { super("Не удалось прочитать переписку."); this.status = status; }
}
/** Составной ключ не смешивает одинаковые ID чатов разных пользователей. */
export function adminChatKey(chat: AdminChat): string { return JSON.stringify([chat.owner.id, chat.id]); }
/** Связывает ошибку источника только с выбранным профилем. */
export function selectedChatUnavailable(chat: AdminChat | null, owners: ChatOwner[]): boolean { return !!chat && owners.some(owner => owner.id === chat.owner.id); }
/** Выполняет только чтение; сессия проверяется сервером на каждом запросе. */
export async function chatQuery<T>(operation: string, input: Record<string, string>, signal: AbortSignal): Promise<T> {
  const response = await fetch("/api/admin?" + new URLSearchParams({ operation, ...input }), { cache: "no-store", signal });
  if (!response.ok) throw new AdminChatError(response.status);
  const value = await response.json() as T;
  if (input.source === "telegram" && (value as { source?: string }).source !== "telegram") throw new AdminChatError(503);
  return value;
}
export const ADMIN_CHAT_PAGE_SIZE = 30;
export type AdminChatList = {
  chats: AdminChat[];
  unavailable: ChatOwner[];
  hasMore?: boolean;
  ownerIds?: Set<string>;
};

/** Сохраняет прежнюю параллельность чтений Hermes для каталога и списков чатов. */
export async function readAdminOwners<T>(owners: T[], signal: AbortSignal, read: (owner: T) => Promise<void>) {
  let nextOwner = 0;
  // AIDEV-NOTE: Ограничиваем число одновременно создаваемых снимков на стороне Hermes.
  await Promise.all(owners.slice(0, 3).map(async () => {
    while (!signal.aborted && nextOwner < owners.length) await read(owners[nextOwner++]);
  }));
}

/** При первом открытии показывает готовые страницы. Обновление заменяет список целиком. */
export async function loadAdminChats(previous: AdminChat[], signal: AbortSignal, count = ADMIN_CHAT_PAGE_SIZE,
  onPreview?: (chats: AdminChat[]) => void): Promise<AdminChatList> {
  const { users } = await chatQuery<{ users: ChatOwner[] }>("users-list", {}, signal);
  const owners = users.filter(user => user.profileId);
  // AIDEV-NOTE: Hermes Control связывает курсор с limit и принимает до 100 строк.
  const limit = String(Math.min(count, 100));
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const recent = (a: AdminChat, b: AdminChat) =>
    compare(b.updatedAt, a.updatedAt) || compare(a.owner.id, b.owner.id) || compare(a.id, b.id);
  let preview: AdminChat[] = [];
  let denied = false;
  const results = new Map<string, { chats: AdminChat[]; more: boolean; unavailable?: boolean }>();
  await readAdminOwners(owners, signal, async owner => {
    const items = new Map<string, AdminChat>();
    let unavailable = false, cursor: string | null = null;
    try {
      const visited = new Set<string>();
      do {
        const page: { items: Omit<AdminChat, "owner">[]; profiles?: TelegramProfile[]; nextCursor: string | null; metadataUnavailable?: boolean } = await chatQuery("admin-chats-list", {
          userId: owner.id, source: "telegram", limit, ...(cursor ? { cursor } : {}),
        }, signal);
        unavailable ||= page.metadataUnavailable === true;
        const added: AdminChat[] = [];
        for (const item of page.items) {
          if (items.has(item.id)) continue;
          const profile = page.profiles?.find(profile => profile.telegramId === item.participant?.telegramId);
          const chat = { ...item, owner, participant: profile ? { ...item.participant, ...profile, name: profile.name || item.participant?.name || "" } : item.participant };
          items.set(item.id, chat);
          added.push(chat);
        }
        cursor = page.nextCursor;
        if (cursor && visited.has(cursor)) throw new AdminChatError(503);
        if (cursor) visited.add(cursor);
        if (onPreview && !previous.length && added.length && !denied && !signal.aborted) {
          preview = preview.concat(added).sort(recent).slice(0, count);
          onPreview(preview);
        }
      } while (cursor && items.size < count);
    } catch (error) {
      if (error instanceof AdminChatError && [401, 403].includes(error.status)) denied = true;
      if (signal.aborted || denied) throw error;
      unavailable = true;
      cursor = null;
    }
    if (unavailable) {
      for (const chat of previous) {
        if (chat.owner.id !== owner.id) continue;
        const current = items.get(chat.id);
        if (!current) items.set(chat.id, { ...chat, owner });
        else if (!current.title && chat.title) items.set(chat.id, { ...current, title: chat.title });
      }
    }
    results.set(owner.id, { chats: [...items.values()], more: !!cursor, unavailable });
  });
  const chats = [...results.values()].flatMap(result => result.chats).sort(recent);
  return {
    chats: chats.slice(0, count),
    unavailable: owners.filter(owner => results.get(owner.id)?.unavailable),
    hasMore: chats.length > count || [...results.values()].some(result => result.more),
    ownerIds: new Set(owners.map(owner => owner.id)),
  };
}
/** Открывает свежую страницу либо продолжает к более ранним сообщениям того же чата. */
export async function readAdminChat(chat: AdminChat, signal: AbortSignal, cursor?: string): Promise<ChatPage> {
  let page: ChatPage;
  do {
    page = await chatQuery("admin-chats-get", { userId: chat.owner.id, chatId: chat.id, source: "telegram", order: "desc", ...(cursor ? { cursor } : {}) }, signal);
    cursor = page.nextCursor ?? undefined;
  } while (!page.messages.length && cursor);
  return page;
}
/** Дочитывает разрыв больше одной страницы, не перечитывая уже загруженную историю. */
export async function latestAdminChat(chat: AdminChat, lastId: string | undefined, signal: AbortSignal, updatesCursor?: string): Promise<ChatPage> {
  if (updatesCursor) {
    let cursor: string | null = updatesCursor, messages: ChatMessage[] = [], updated = updatesCursor;
    do {
      const page: ChatPage = await chatQuery("admin-chats-get", { userId: chat.owner.id, chatId: chat.id, source: "telegram", order: "desc", cursor }, signal);
      messages = mergeAdminMessages(messages, page.messages);
      updated = page.updatesCursor ?? updated; cursor = page.nextCursor;
    } while (cursor);
    const recent = await readAdminChat(chat, signal);
    return { messages: mergeAdminMessages(messages, recent.messages), nextCursor: recent.nextCursor, updatesCursor: updated };
  }
  let page = await readAdminChat(chat, signal);
  const messages = [...page.messages];
  while (lastId && page.nextCursor && (!page.messages.length || BigInt(page.messages[0].id) > BigInt(lastId))) {
    page = await readAdminChat(chat, signal, page.nextCursor);
    messages.unshift(...page.messages);
  }
  return { messages, nextCursor: page.nextCursor, updatesCursor: page.updatesCursor };
}
/** Обновляет существующие реплики, добавляет новые и сохраняет порядок источника. */
export function mergeAdminMessages(previous: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const messages = new Map(previous.map(message => [message.id, message]));
  for (const message of incoming) messages.set(message.id, message);
  return [...messages.values()].sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0);
}
