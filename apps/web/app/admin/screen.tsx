"use client";
// ABOUTME: Организует админку вокруг выбора человека, его данных и выдачи доступа.
// ABOUTME: Обновляет список пользователей при открытии разделов, в которых выбирают аккаунт.
import WelcomeSection from "./welcome";
import { useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { ArrowUpRight, ChevronRight, Search, UserPlus, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AdminStorage, formatStorage } from "./storage";
import { readAdminOwners } from "../agent/admin-chat-client";
import WorkspaceLink from "../shell/workspace-link";
import WorkspaceFrame from "../shell/workspace-frame";
import { AccessPanel, AccessStatus, AccountAvatar, ConfirmAdminAction, inProgress, ROLE_NAMES, telegramContacts, userName, type Operation, type Role, type TelegramProfile, type User } from "./access-panel";
import { AdminDataBrowser } from "./data-browser";
import { ARCHIVE_TARGET } from "./archive-target";
import { InviteCommand } from "./invite-command";
import "./styles.css";

type Section = "users" | "data" | "invites" | "welcome";
type AccessOperation = "users-add" | "users-revoke" | "status-set" | "role-set";
type AccessInput = { telegramId?: string; userId?: string; status?: "active"; role?: Role };
type RequestRecord = AccessInput & { requestId: string; operation: AccessOperation };
type AccessResult = { user?: User; operation?: Operation | null };
type Invite = { role: "user" | "guest"; id: string; expiresAt: string; revokedAt: string | null; consumedAt: string | null; code?: string };
type Notice = { message: string; error?: boolean };
const REQUESTS_KEY = "brai-admin-access-requests";
const sections: Record<Section, string> = { users: "Пользователи", data: "Данные", invites: "Приглашения", welcome: "Welcome" };
const filters = { available: "С доступом", revoked: "Отозван", all: "Все" } as const;
const dateTime = new Intl.DateTimeFormat("ru", { dateStyle: "medium", timeStyle: "short" });

const definiteErrors: Record<string, string> = {
 LAST_ADMIN: "Нельзя понизить последнего администратора или отозвать его доступ.",
 CONTACT_REQUIRED: "Нельзя назначить администратора без связанного Telegram-аккаунта.",
 FORBIDDEN: "У вашей роли нет доступа к этому действию.",
 ROLE_CONFLICT: "Для этого Telegram-аккаунта уже назначена другая роль.",
 NOT_FOUND: "Запись больше недоступна. Обновите список.",
 INVALID_ROLE: "Выберите доступную роль.",
 REQUEST_CONFLICT: "Этот запрос уже использован. Обновите список и проверьте доступ.",
};
class AdminError extends Error {
 constructor(readonly code: string, write: boolean) {
  super(definiteErrors[code] ?? (write ? "Результат изменения пока неизвестен." : "Не удалось загрузить данные."));
 }
}

async function call<T = unknown>(operation: string, input: Record<string, string> = {}, write = false, signal?: AbortSignal): Promise<T> {
 const response = await fetch(write ? "/api/admin" : `/api/admin?${new URLSearchParams({ operation, ...input })}`,
  write ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ operation, ...input }) }
    : { cache: "no-store", signal });
 const body = await response.json();
 if (!response.ok) throw new AdminError(body.code ?? body.error, write);
 return body as T;
}
const message = (failure: unknown) => failure instanceof Error ? failure.message : "Не удалось выполнить действие.";
const profileKey = (user: User) => JSON.stringify([user.id, user.profileId, [...telegramContacts(user)].sort()]);
function accessNotice(operation?: Operation | null): Notice {
 if (operation?.state === "failed") return { message: "Операция завершилась с ошибкой. Состояние показано в карточке.", error: true };
 if (operation?.state === "cancelled") return { message: "Запрос отменён. Проверьте текущее состояние доступа.", error: true };
 return { message: inProgress(operation) ? "Запрос принят. Состояние доступа обновится после обработки." : "Изменение принято." };
}

const inviteStatus = (invite: Invite) => invite.revokedAt ? "Отозвано" : invite.consumedAt ? "Использовано" : Date.parse(invite.expiresAt) <= Date.now() ? "Истекло" : "Действует";

type StorageUsage = { usedBytes: number; limitBytes: number | null };
function useStorageUsage(users: User[]) {
 const [usage, setUsage] = useState<Record<string, StorageUsage | null>>({});
 useEffect(() => {
  const controller = new AbortController();
  setUsage({});
  void readAdminOwners(users, controller.signal, async user => {
   let value: StorageUsage | null = null;
   try {
    value = await call<StorageUsage>("admin-storage-usage", { userId: user.id }, false, controller.signal);
   } catch { /* Список пользователей доступен и при ошибке чтения одного счётчика. */ }
   if (!controller.signal.aborted) setUsage(previous => ({ ...previous, [user.id]: value }));
  });
  return () => controller.abort();
 }, [users]);
 return usage;
}

function UserDirectory({ users, usage, actorId, selected, loading, onSelect, onAdd, onReload, onRetry, requests = [], busy = false, issue, onRefreshNames }: {
 users: User[]; usage: Record<string, StorageUsage | null>; actorId: string; selected: string | null; loading: boolean; onSelect: (id: string) => void; onAdd?: () => void;
 onReload: () => void; onRetry?: (record: RequestRecord) => void; requests?: RequestRecord[]; busy?: boolean; issue: string; onRefreshNames?: () => void;
}) {
 const [query, setQuery] = useState("");
 const [filter, setFilter] = useState<keyof typeof filters>(onAdd ? "available" : "all");
 const term = query.trim().toLocaleLowerCase("ru").replace(/^@/, "");
 const candidates = users.filter(user => filter === "all" || (user.status === "blocked") === (filter === "revoked"));
 const items = candidates.filter(user => {
  const identity = [userName(user), ...telegramContacts(user), ...(user.profiles ?? []).flatMap(item => [item.name, item.username])];
  return !term || identity.some(value => value?.toLocaleLowerCase("ru").includes(term));
 });
 const namesLoading = onRefreshNames && candidates.some(user => user.profiles === undefined);
 const profileUnavailable = onRefreshNames && candidates.some(user => user.profiles && telegramContacts(user).some(id =>
  !user.profiles?.some(item => item.telegramId === id && (item.name || item.username))));


 return <section className="admin-section">
  <header className="admin-section-heading">
   <h1>Пользователи</h1>
   {onAdd && <Button onClick={onAdd} disabled={busy}><UserPlus aria-hidden="true" />Выдать доступ</Button>}
  </header>
  <div className="admin-directory-tools">
   <label className="admin-search"><Search aria-hidden="true" /><input type="search" value={query} onChange={event => setQuery(event.target.value)} aria-label="Поиск пользователей" placeholder={onRefreshNames ? "Имя, @ник или Telegram ID" : "Имя"} /></label>
   <div className="admin-filters" role="group" aria-label="Доступ">
    {(Object.keys(filters) as (keyof typeof filters)[]).map(key =>
     <button key={key} type="button" aria-pressed={key === filter} onClick={() => setFilter(key)}>{filters[key]}</button>)}
   </div>
  </div>
  {issue && <div className="admin-feedback"><p role="alert">{issue}</p><Button variant="outline" onClick={onReload}>Обновить список</Button></div>}
  {onRetry && requests.map(record => <div className="admin-feedback" key={record.requestId}>
   <p role="status">Результат изменения ещё проверяется{record.telegramId ? ` для Telegram ID ${record.telegramId}` :
    users.find(user => user.id === record.userId) ? ` для ${userName(users.find(user => user.id === record.userId)!)}` : ""}.</p>
   <Button variant="outline" disabled={busy} onClick={() => onRetry(record)}>Проверить и повторить</Button>
  </div>)}
  {loading ? <p className="admin-muted" role="status">Загружаем пользователей…</p> : items.length ? <>
   <div className="admin-directory" aria-label="Пользователи">
    <div className="admin-directory-heading" aria-hidden="true"><span>Аккаунт</span><span>Роль</span><span>Занято места</span><span>Доступ</span><span /></div>
    <ul>{items.map(user => {
     const profiles = user.profiles ?? [];
     const labels = profiles.map(profile => [profile.name && profile.name !== userName(user) && profile.name,
      profile.username && `@${profile.username}` !== userName(user) && `@${profile.username}`].filter(Boolean).join(" ")).filter(Boolean);
     const contacts = telegramContacts(user);
     const unavailable = contacts.filter(id => !profiles.some(profile => profile.telegramId === id && (profile.name || profile.username)));
     const secondary = !contacts.length ? "Telegram не подключён" : user.profiles === undefined ? "Загружаем имя Telegram…" :
      unavailable.length ? `Имя недоступно · Telegram ID ${unavailable.join(", ")}` : "";
     const subtitle = [...new Set(labels), secondary].filter(Boolean).join(" · ");
     const storage = usage[user.id];
     return <li key={user.id}><button type="button" className="admin-directory-row" aria-current={user.id === selected ? "true" : undefined} onClick={() => onSelect(user.id)}>
      <span className="admin-identity"><AccountAvatar user={user} /><span>
       <strong>{userName(user)}{user.id === actorId && <small className="admin-self">Вы</small>}</strong>
       {onRefreshNames && subtitle && <span className="admin-contact">{subtitle}</span>}
      </span></span>
      <span className="admin-role">{ROLE_NAMES[user.role]}</span><span className="admin-storage-count">
       {storage ? <>{formatStorage(storage.usedBytes)} <small>{storage.limitBytes === null ? "· без лимита" : "из " + formatStorage(storage.limitBytes)}</small></> : storage === null ? "Недоступно" : "Загрузка…"}
      </span><AccessStatus user={user} /><ChevronRight className="admin-row-arrow" aria-hidden="true" />
     </button></li>;
    })}</ul>
   </div>
   {profileUnavailable && <Button variant="ghost" onClick={onRefreshNames}>Обновить имена Telegram</Button>}
  </> : term && namesLoading ? <p className="admin-muted" role="status">Проверяем имена и ники Telegram…</p> : !issue && <div className="admin-empty-panel">
   <Users aria-hidden="true" /><h2>{term ? "Никого не нашли" : filter === "revoked" ? "Отозванных аккаунтов нет" : "Пользователей пока нет"}</h2>
   {term ? <div className="admin-form-line">
    <Button variant="outline" onClick={() => setQuery("")}>Очистить поиск</Button>
    {profileUnavailable && <Button variant="ghost" onClick={onRefreshNames}>Обновить имена Telegram</Button>}
   </div> :
    filter === "revoked" ? <Button variant="outline" onClick={() => setFilter("all")}>Все пользователи</Button> : null}
  </div>}
 </section>;
}

export function AdminStorageOverview({ userId }: { userId: string }) {
 const [users, setUsers] = useState<User[]>([]);
 const [selected, setSelected] = useState<string | null>(null);
 const [loading, setLoading] = useState(true);
 const [issue, setIssue] = useState("");
 const [retry, setRetry] = useState(0);
 const usage = useStorageUsage(users);
 useEffect(() => {
  const request = new AbortController();
  setLoading(true);
  void call<{users: User[]}>("users-list", {}, false, request.signal).then(result => {
   if (request.signal.aborted) return;
   setUsers(result.users);
   setIssue("");
  }).catch(error => {
   if (!request.signal.aborted) setIssue(message(error));
  }).finally(() => {
   if (!request.signal.aborted) setLoading(false);
  });
  return () => request.abort();
 }, [userId, retry]);
 const active = users.find(user => user.id === selected);
 return <WorkspaceFrame section="admin" title="Хранилище" userId={userId}
  openRightSignal={active?.id ?? null} rightTabOnOpen="storage" onRightClose={() => setSelected(null)}
  tabs={active ? [{ id: "storage", label: userName(active), content: <AdminStorage key={active.id} userId={active.id} read={call} /> }] : []}>
  <main className="admin-screen"><UserDirectory users={users} usage={usage} actorId={userId} selected={selected}
   loading={loading} issue={issue} onReload={() => setRetry(value => value + 1)} onSelect={setSelected} /></main>
 </WorkspaceFrame>;
}

export default function AdminScreen({ userId, actorRole }: { userId: string; actorRole: "creator" | "admin" }) {
 const [section, setSection] = useState<Section>("users");
 const [users, setUsers] = useState<User[]>([]);
 const [directoryReady, setDirectoryReady] = useState(false);
 const usage = useStorageUsage(users);
 const [usersError, setUsersError] = useState("");
 const usersSequence = useRef(0);
 const [profiles, setProfiles] = useState<Record<string, TelegramProfile[]>>({});
 const [profileReload, setProfileReload] = useState(0);
 const [accessId, setAccessId] = useState<string | null>(null);
 const [panelSignal, setPanelSignal] = useState(0);
 const [dataId, setDataId] = useState("");
 const [requests, setRequests] = useState<RequestRecord[]>([]);
 const requestsRef = useRef<RequestRecord[]>([]);
 const [busy, setBusy] = useState(false);
 const writing = useRef(false);
 const [notice, setNotice] = useState<Notice | null>(null);
 const [addOpen, setAddOpen] = useState(false);
 const [telegramId, setTelegramId] = useState("");
 const [newRole, setNewRole] = useState<"user" | "guest">("user");
 const [confirm, setConfirm] = useState<{ user: User; operation: "sessions-revoke" | "users-revoke" } | null>(null);
 const [invites, setInvites] = useState<Invite[] | null>(null);
 const invitesSequence = useRef(0);
 const [inviteError, setInviteError] = useState("");
 const [inviteRole, setInviteRole] = useState<"user" | "guest">("user");
 const [newInvite, setNewInvite] = useState<Invite | null>(null);

 function saveRequests(next: RequestRecord[]) {
  requestsRef.current = next; setRequests(next);
  try { sessionStorage.setItem(REQUESTS_KEY, JSON.stringify(next)); } catch { /* Проверка доступна в открытой админке. */ }
 }
 function awaiting(requestId: string) {
  return requestsRef.current.some(item => item.requestId === requestId);
 }
 function settleRequest(requestId: string) {
  saveRequests(requestsRef.current.filter(item => item.requestId !== requestId));
 }
 async function loadUsers() {
  const current = ++usersSequence.current;
  try {
   const result = await call<{ users: (User | (Omit<User, "role"> & { role: "welcome" }))[] }>("users-list");
   if (current === usersSequence.current) {
    setUsers(result.users.filter((user): user is User => user.role !== "welcome" && user.id !== ARCHIVE_TARGET));
    setUsersError("");
   }
  } catch (failure) { if (current === usersSequence.current) setUsersError(message(failure)); }
  finally { if (current === usersSequence.current) setDirectoryReady(true); }
 }
 async function loadInvites() {
  const current = ++invitesSequence.current;
  try {
   const result = await call<{ invites: Invite[] }>("invite-list");
   if (current === invitesSequence.current) {
    setInvites(result.invites); setInviteError("");
    setNewInvite(previous => previous && result.invites.some(item => item.id === previous.id && inviteStatus(item) === "Действует") ? previous : null);
   }
  } catch (failure) { if (current === invitesSequence.current) setInviteError(message(failure)); }
 }

 useEffect(() => {
  try {
   const saved = JSON.parse(sessionStorage.getItem(REQUESTS_KEY) || "[]");
   if (Array.isArray(saved)) { requestsRef.current = saved; setRequests(saved); }
  } catch { /* Хранилище может быть недоступно. */ }
  void loadUsers();
  return () => { usersSequence.current++; invitesSequence.current++; };
 }, [userId]);
 useEffect(() => { if (section === "invites") void loadInvites(); }, [section]);

 const profileTargets = JSON.stringify(users.filter(user => user.profileId && telegramContacts(user).length).map(user => [user.id, profileKey(user), telegramContacts(user)]));
 useEffect(() => {
  const controller = new AbortController();
  const targets = JSON.parse(profileTargets) as [string, string, string[]][];
  setProfiles(previous => Object.fromEntries(targets.filter(([, key]) => Object.hasOwn(previous, key)).map(([, key]) => [key, previous[key]])));
  void readAdminOwners(targets, controller.signal, async ([id, key, contacts]) => {
   let matches: TelegramProfile[] = [];
   try {
    const { profiles: available } = await call<{ profiles: TelegramProfile[] }>("user-telegram-profiles", { userId: id }, false, controller.signal);
    matches = available.filter(profile => contacts.includes(profile.telegramId));
   } catch { /* Сбой подписи Telegram не закрывает каталог. */ }
   if (!controller.signal.aborted) setProfiles(previous => ({ ...previous, [key]: matches }));
  });
  return () => controller.abort();
 }, [profileTargets, profileReload, userId]);

 async function reconcile(records: RequestRecord[]) {
  for (const record of records) {
   try {
    const result = await call<AccessResult>("users-operation-get", { requestId: record.requestId });
    if (result.operation && !inProgress(result.operation) && awaiting(record.requestId)) {
     settleRequest(record.requestId); setNotice(accessNotice(result.operation));
    }
   } catch { /* Сохраняем исходный запрос до следующей проверки. */ }
  }
  await loadUsers();
  setRequests([...requestsRef.current]);
 }
 useEffect(() => {
  const ids = new Set(requests.map(item => item.requestId));
  const active = users.flatMap(user => inProgress(user.lifecycle) && user.lifecycle && !ids.has(user.lifecycle.requestId)
   ? [{ requestId: user.lifecycle.requestId, operation: user.lifecycle.kind === "prepare" ? "users-add" : "users-revoke" } as RequestRecord] : []);
  if (!requests.length && !active.length) return;
  const timer = window.setTimeout(() => { void reconcile([...requests, ...active]); }, 2000);
  return () => window.clearTimeout(timer);
 }, [requests, users]);

 async function write(action: () => Promise<void>) {
  if (writing.current) return;
  writing.current = true; setBusy(true); setNotice(null);
  try { await action(); }
  catch (failure) { setNotice({ message: message(failure), error: true }); }
  finally { writing.current = false; setBusy(false); }
 }

 async function send(record: RequestRecord) {
  const { operation, ...input } = record;
  if (!awaiting(record.requestId)) return;
  let result: AccessResult;
  try { result = await call<AccessResult>(operation, input, true); }
  catch (failure) {
   if (!awaiting(record.requestId)) {
    if (operation === "users-add") { setAddOpen(false); setTelegramId(""); }
    return;
   }
   if (failure instanceof AdminError && Object.hasOwn(definiteErrors, failure.code)) {
    settleRequest(record.requestId); setNotice({ message: failure.message, error: true }); return;
   }
   if (operation === "users-add") setAddOpen(false);
   setNotice({ message: "Результат запроса пока неизвестен. Статус можно проверить в списке пользователей.", error: true });
   await reconcile([record]);
   return;
  }
  if (operation === "users-add") { setAddOpen(false); setTelegramId(""); }
  if (!awaiting(record.requestId)) return;
  if (!inProgress(result.operation)) settleRequest(record.requestId);
  setNotice(accessNotice(result.operation));
  await loadUsers();
 }

 async function retryRequest(record: RequestRecord) {
  if (!awaiting(record.requestId)) return;
  await write(async () => {
   let status: AccessResult;
   try { status = await call<AccessResult>("users-operation-get", { requestId: record.requestId }); }
   catch (failure) {
    if (awaiting(record.requestId)) setNotice({ message: message(failure), error: true });
    return;
   }
   if (!awaiting(record.requestId)) return;
   if (status.operation) {
    if (!inProgress(status.operation)) settleRequest(record.requestId);
    setNotice(accessNotice(status.operation)); await loadUsers(); return;
   }
   await send(record);
  });
 }

 async function access(operation: AccessOperation, input: AccessInput) {
  setNotice(null);
  if (operation === "users-add" && !/^[1-9][0-9]{0,19}$/.test(input.telegramId ?? "")) {
   setNotice({ message: "Введите Telegram ID из 1–20 цифр, начиная с 1–9.", error: true }); return;
  }
  if (requestsRef.current.some(record => input.telegramId ? record.telegramId === input.telegramId : record.userId === input.userId)) {
   setNotice({ message: "Сначала дождитесь результата предыдущего запроса для этого аккаунта.", error: true }); return;
  }
  await write(async () => {
   const record = { requestId: crypto.randomUUID(), operation, ...input };
   saveRequests([...requestsRef.current, record]);
   await send(record);
  });
 }

 function openSection(next: Section) {
  setNotice(null); setAccessId(null); setSection(next);
  if (next === "users" || next === "data") void loadUsers();
 }

 const directory = users.map(user => ({
  ...user, profiles: profiles[profileKey(user)] ?? (user.profileId && telegramContacts(user).length ? undefined : []),
 })).sort((a, b) => Number(b.id === userId) - Number(a.id === userId) ||
  Number(userName(a) === "Аккаунт без имени") - Number(userName(b) === "Аккаунт без имени") ||
  userName(a).localeCompare(userName(b), "ru"));
 const active = directory.find(user => user.id === accessId);
 const dataUser = directory.find(user => user.id === dataId);
 const dataName = dataId === ARCHIVE_TARGET ? "Архив до разделения" : dataUser && userName(dataUser);
 const confirmIdentity = confirm && [
  userName(confirm.user),
  confirm.user.profiles?.find(item => item.username)?.username
   ? `@${confirm.user.profiles.find(item => item.username)!.username}` : null,
  telegramContacts(confirm.user).length ? `Telegram ID ${telegramContacts(confirm.user).join(", ")}` : `ID аккаунта ${confirm.user.id}`,
 ].filter(Boolean).join(" · ");
 const feedback = notice && <p className="admin-notice" role={notice.error ? "alert" : "status"}>{notice.message}</p>;

 return <WorkspaceFrame section="admin" title="Админка" userId={userId}
  openRightSignal={active ? `${active.id}:${panelSignal}` : null} rightTabOnOpen="access"
  onRightClose={() => { setAccessId(null); setNotice(null); }} rightCloseLabel="Закрыть карточку"
  tabs={active ? [{ id: "access", label: "Доступ", content: <>
   {feedback}
   <AccessPanel key={active.id + active.role} user={active} actorRole={actorRole} busy={busy}
    onData={() => { setDataId(active.id); openSection("data"); }}
    onRole={role => void access("role-set", { userId: active.id, role })}
    onRestore={() => void access("status-set", { userId: active.id, status: "active" })}
    onRevoke={() => setConfirm({ operation: "users-revoke", user: active })}
    onSessions={() => setConfirm({ operation: "sessions-revoke", user: active })} />
  </> }, { id: "storage", label: "Файлы", content: <AdminStorage key={active.id} userId={active.id} read={call} /> }] : []}>
  <main className="admin-screen">
   <nav className="admin-section-nav" aria-label="Разделы админки">
    {(Object.keys(sections) as Section[]).map(key => <button key={key} type="button" aria-current={section === key ? "page" : undefined} onClick={() => openSection(key)}>{sections[key]}</button>)}
    <WorkspaceLink href="/admin/bug-hunt">Bug Hunt <ArrowUpRight aria-hidden="true" /></WorkspaceLink>
   </nav>
   {!active && !addOpen && feedback}
   {section === "users" && <UserDirectory usage={usage} users={directory} actorId={userId} selected={accessId} loading={!directoryReady}
    onSelect={id => { setNotice(null); setAccessId(id); setPanelSignal(value => value + 1); }}
    onAdd={() => { setNotice(null); setAccessId(null); setAddOpen(true); }}
    onReload={() => void loadUsers()} onRetry={record => void retryRequest(record)} requests={requests} busy={busy} issue={usersError}
    onRefreshNames={() => { setProfiles({}); setProfileReload(value => value + 1); }} />}
   {section === "welcome" && <WelcomeSection userId={userId} />}
   {section === "data" && <section className="admin-section">
    <header className="admin-section-heading"><h1>Данные</h1></header>
    <label className="admin-source-picker">Источник<select value={dataId} onChange={event => setDataId(event.target.value)}>
     <option value="">Выберите пользователя или архив</option>
     {directory.map(user => <option key={user.id} value={user.id}>{userName(user)}{user.id === userId ? " (вы)" :
      user.profiles?.find(profile => profile.username)?.username ? ` · @${user.profiles.find(profile => profile.username)!.username}` :
      telegramContacts(user)[0] ? ` · Telegram ID ${telegramContacts(user)[0]}` : ""}</option>)}
     <option value={ARCHIVE_TARGET}>Архив до разделения</option>
    </select></label>
    {usersError && <div className="admin-feedback"><p role="alert">{usersError}</p><Button variant="outline" onClick={() => void loadUsers()}>Обновить список</Button></div>}
    {dataName && <AdminDataBrowser key={dataId} userId={dataId} name={dataName} request={call} />}
   </section>}
   {section === "invites" && <section className="admin-section">
    <header className="admin-section-heading"><h1>Приглашения</h1></header>
    <form className="admin-invite-form" onSubmit={event => {
     event.preventDefault();
     void write(async () => {
      const { invite } = await call<{ invite: Invite }>("invite-create", { role: inviteRole }, true);
      setNewInvite(invite); await loadInvites();
     });
    }}>
     <label htmlFor="admin-invite-role">Роль приглашённого</label>
     <div className="admin-form-line">
      <select id="admin-invite-role" value={inviteRole} disabled={busy} onChange={event => setInviteRole(event.target.value as "user" | "guest")}>
       <option value="user">Пользователь</option><option value="guest">Гость</option>
      </select>
      <Button type="submit" disabled={busy}>Создать приглашение</Button>
     </div>
    </form>
    {newInvite?.code && <InviteCommand key={newInvite.code} code={newInvite.code} />}
    {inviteError && <div className="admin-feedback"><p role="alert">{inviteError}</p><Button variant="outline" onClick={() => void loadInvites()}>Обновить приглашения</Button></div>}
    {invites?.length ? <div className="admin-invites">
     <div className="admin-invite-heading" aria-hidden="true"><span>Роль</span><span>Действует до</span><span>Состояние</span><span /></div>
     <ul>{invites.map(invite => {
      const status = inviteStatus(invite);
      return <li key={invite.id}><strong>{ROLE_NAMES[invite.role]}</strong>
       <time dateTime={invite.expiresAt}>{Number.isFinite(Date.parse(invite.expiresAt)) ? dateTime.format(new Date(invite.expiresAt)) : "Срок неизвестен"}</time>
       <span className="admin-state" data-tone={status === "Действует" ? "active" : "blocked"}>{status}</span>
       {status === "Действует" && <Button variant="ghost" disabled={busy} onClick={() => void write(async () => {
        await call("invite-revoke", { inviteId: invite.id }, true);
        setNewInvite(previous => previous?.id === invite.id ? null : previous);
        await loadInvites();
       })}>Отозвать</Button>}
      </li>;
     })}</ul>
    </div> : !inviteError && (invites ?
     <p className="admin-muted">Приглашений пока нет.</p> : <p className="admin-muted" role="status">Загружаем приглашения…</p>)}
   </section>}
  </main>
  <Dialog.Root open={addOpen} onOpenChange={open => { if (!busy) { setNotice(null); setAddOpen(open); } }}>
   <Dialog.Portal>
    <Dialog.Overlay className="admin-dialog-overlay" />
    <Dialog.Content className="admin-dialog">
     <Dialog.Title>Выдать доступ</Dialog.Title>
     <Dialog.Description>Укажите числовой ID Telegram-аккаунта и роль человека.</Dialog.Description>
     <form onSubmit={event => { event.preventDefault(); void access("users-add", { telegramId: telegramId.trim(), role: newRole }); }}>
      <label htmlFor="telegram-id">Telegram ID</label>
      <input id="telegram-id" inputMode="numeric" value={telegramId} onChange={event => setTelegramId(event.target.value)} maxLength={20} autoComplete="off" required />
      <label htmlFor="admin-new-role">Роль</label>
      <select id="admin-new-role" value={newRole} onChange={event => setNewRole(event.target.value as "user" | "guest")}>
       <option value="user">Пользователь</option><option value="guest">Гость</option>
      </select>
      {feedback}
      <footer>
       <Dialog.Close asChild><Button variant="outline" type="button" disabled={busy}>Отмена</Button></Dialog.Close>
       <Button type="submit" disabled={busy}>{busy ? "Отправляем…" : "Выдать доступ"}</Button>
      </footer>
     </form>
    </Dialog.Content>
   </Dialog.Portal>
  </Dialog.Root>
  {confirm && <ConfirmAdminAction
   title={confirm.operation === "users-revoke" ? "Отозвать доступ" : "Завершить сессии"}
   description={confirm.operation === "users-revoke" ? `Бот и сайт станут недоступны для «${confirmIdentity}». Переписка, память и файлы сохранятся.`
    : `«${confirmIdentity}» выйдет из всех веб-сессий. При следующем входе понадобится код.`}
   label={confirm.operation === "users-revoke" ? "Отозвать доступ" : "Завершить сессии"}
   busy={busy} onClose={() => setConfirm(null)} onConfirm={() => {
    const { operation, user } = confirm; setConfirm(null);
    if (operation === "users-revoke") void access(operation, { userId: user.id });
    else void write(async () => {
     await call(operation, { userId: user.id }, true); setNotice({ message: "Сессии завершены." });
    });
   }} />}
 </WorkspaceFrame>;
}
