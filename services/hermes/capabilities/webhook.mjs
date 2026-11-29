// ABOUTME: Принимает подписанные сигналы Notion об изменениях справочной.
// ABOUTME: Объединяет сигналы во время сборки и читает последнюю версию у источника.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';

const events = new Set(['page.created', 'page.content_updated', 'page.properties_updated', 'page.deleted',
  'page.undeleted', 'page.moved', 'data_source.content_updated']);

/** Проверяет подпись исходных байтов и принимает события только заданной подписки. */
export function readNotionEvent(raw, signature, { verificationToken, workspaceId, subscriptionId }) {
  if (!verificationToken || !workspaceId || !subscriptionId || !Buffer.isBuffer(raw)
    || !/^sha256=[0-9a-f]{64}$/.test(signature ?? '')) throw new Error('NOTION_SIGNATURE_INVALID');
  const expected = createHmac('sha256', verificationToken).update(raw).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))) throw new Error('NOTION_SIGNATURE_INVALID');
  const event = JSON.parse(raw.toString('utf8'));
  if (event?.workspace_id !== workspaceId || event.subscription_id !== subscriptionId) throw new Error('NOTION_SCOPE_INVALID');
  return events.has(event.type) && typeof event.entity?.id === 'string' ? event.entity.id : null;
}

/** Собирает сигналы до начала следующего запуска и не выполняет сборки одновременно. */
export function createRefreshQueue(refresh, onError, delayMs = 0) {
  const pending = new Set();
  let active;
  function schedule(id) {
    pending.add(id);
    active ??= Promise.resolve().then(async () => {
      while (pending.size) {
        if (delayMs) await setTimeout(delayMs);
        const ids = new Set(pending);
        pending.clear();
        try { await refresh(ids); }
        catch (error) { onError(error); }
      }
    }).finally(() => { active = undefined; });
    return active;
  }
  return { schedule };
}
