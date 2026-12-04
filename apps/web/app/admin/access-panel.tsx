// ABOUTME: Показывает доступ выбранного пользователя и явно подтверждает изменение роли.
import { useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { ArrowUpRight } from "lucide-react";
import { Button } from "@/components/ui/button";

export type Role = "creator" | "admin" | "user" | "guest";
export type Operation = { id: string; requestId: string; kind: "prepare" | "stop"; state: "pending" | "running" | "succeeded" | "failed" | "cancelled" };
export type User = { id: string; name: string; role: Role; status: "active" | "blocked" | "provisioning"; telegramId: string | null; telegramIds?: string[]; profileId: string | null; lifecycle?: Operation | null };

export const ROLE_NAMES: Record<Role, string> = { creator: "Создатель", admin: "Администратор", user: "Пользователь", guest: "Гость" };
export const inProgress = (operation?: Operation | null) => operation?.state === "pending" || operation?.state === "running";
export const userName = (user: User) => user.name?.trim() || "Пользователь";
export const telegramContacts = (user: User) => user.telegramIds ?? (user.telegramId ? [user.telegramId] : []);

export function AccessStatus({ user }: { user: User }) {
 const operation = user.lifecycle;
 const progress = inProgress(operation) || user.status === "provisioning";
 const failed = operation?.state === "failed";
 const tone = failed ? "failed" : progress ? "pending" : user.status === "blocked" ? "blocked" : "active";
 const messages = {
  failed: operation?.kind === "stop" ? "Не удалось завершить отзыв" : "Ошибка подготовки",
  pending: operation?.kind === "stop" ? "Доступ закрывается" : "Доступ готовится",
  active: "Активен", blocked: "Отозван",
 };
 return <span className="admin-state" data-tone={tone}>{messages[tone]}</span>;
}

export function AccessPanel({ user, actorRole, busy, onData, onRole, onRestore, onRevoke, onSessions }: {
 user: User; actorRole: "creator" | "admin"; busy: boolean; onData: () => void; onRole: (role: Role) => void;
 onRestore: () => void; onRevoke: () => void; onSessions: () => void;
}) {
 const [role, setRole] = useState(user.role);
 const contacts = telegramContacts(user);
 const mayEdit = actorRole === "creator" || user.role !== "creator";
 const preparingFailed = user.lifecycle?.kind === "prepare" && user.lifecycle.state === "failed";
 const stoppingFailed = user.lifecycle?.kind === "stop" && user.lifecycle.state === "failed";
 const waiting = inProgress(user.lifecycle);
 return <article className="admin-access">
  <header><h2>{userName(user)}</h2><AccessStatus user={user} /></header>
  <dl className="admin-account-facts">
   <div><dt>Telegram ID</dt><dd>{contacts.length ? contacts.join(", ") : "Telegram не подключён"}</dd></div>
   <div><dt>Текущая роль</dt><dd>{ROLE_NAMES[user.role]}</dd></div>
  </dl>
  <Button variant="outline" onClick={onData}>Открыть данные <ArrowUpRight aria-hidden="true" /></Button>
  {mayEdit && <section className="admin-access-actions" aria-label="Действия с доступом">
   <form onSubmit={event => { event.preventDefault(); if (role !== user.role) onRole(role); }}>
    <label htmlFor="admin-role">Новая роль</label>
    <div className="admin-form-line">
     <select id="admin-role" value={role} disabled={busy || waiting} onChange={event => setRole(event.target.value as Role)}>
      {(Object.keys(ROLE_NAMES) as Role[]).filter(key => actorRole === "creator" || key !== "creator").map(key =>
       <option key={key} value={key}>{ROLE_NAMES[key]}</option>)}
     </select>
     <Button type="submit" disabled={busy || waiting || role === user.role}>Сохранить роль</Button>
    </div>
   </form>
   {(user.status === "blocked" || preparingFailed) && <Button variant="outline" disabled={busy || waiting} onClick={onRestore}>
    {preparingFailed ? "Повторить подготовку" : "Восстановить доступ"}
   </Button>}
   <Button variant="outline" disabled={busy} onClick={onSessions}>Завершить сессии</Button>
   {(user.status !== "blocked" || stoppingFailed) && <Button variant="outline" className="admin-danger-text" disabled={busy} onClick={onRevoke}>
    {stoppingFailed ? "Повторить отзыв" : "Отозвать доступ"}
   </Button>}
  </section>}
  <details className="admin-account-info"><summary>Сведения об аккаунте</summary>
   <dl className="admin-account-facts">
    <div><dt>ID аккаунта</dt><dd>{user.id}</dd></div>
    <div><dt>Профиль</dt><dd>{user.profileId ?? "Ещё не создан"}</dd></div>
   </dl>
  </details>
 </article>;
}

export function ConfirmAdminAction({ title, description, label, busy, onClose, onConfirm }: {
 title: string; description: string; label: string; busy: boolean; onClose: () => void; onConfirm: () => void;
}) {
 return <Dialog.Root open onOpenChange={open => { if (!open && !busy) onClose(); }}>
  <Dialog.Portal>
   <Dialog.Overlay className="admin-dialog-overlay" />
   <Dialog.Content className="admin-dialog">
    <Dialog.Title>{title}</Dialog.Title><Dialog.Description>{description}</Dialog.Description>
    <footer>
     <Button variant="outline" disabled={busy} onClick={onClose}>Отмена</Button>
     <Button variant="destructive" disabled={busy} onClick={onConfirm}>{label}</Button>
    </footer>
   </Dialog.Content>
  </Dialog.Portal>
 </Dialog.Root>;
}
