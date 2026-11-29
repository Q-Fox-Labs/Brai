// ABOUTME: Преобразует опубликованные записи назначенных баз Notion в карточки Brai.
// ABOUTME: Выгрузка раскрывает только связные записи с явным допуском к поставке.
import { isDeepStrictEqual } from 'node:util';

const sourceKinds = ['component', 'capability', 'scenario', 'article', 'offer'];
const roles = { Гость: 'guest', Пользователь: 'user', Администратор: 'admin', Создатель: 'creator' };
const modes = { Welcome: 'welcome', 'Личный Hermes': 'personal' };
const channels = { Telegram: 'telegram', Веб: 'web' };
const statuses = { Действует: 'current', Устарела: 'retired', Идея: 'idea' };
const depthNames = { Коротко: 'brief', Подробно: 'detail', 'Технические подробности': 'technical' };
const notionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function property(page, name, type) {
  const value = page.properties?.[name];
  if (value?.type !== type || !(type in value)) throw new Error('NOTION_PROPERTY_INVALID');
  return value;
}

function rich(page, name, type = 'rich_text') {
  return property(page, name, type)[type].map(part => part.plain_text).join('').trim();
}

function choices(page, name, values) {
  return property(page, name, 'multi_select').multi_select.map(option => {
    if (!Object.hasOwn(values, option.name)) throw new Error('NOTION_OPTION_UNKNOWN');
    return values[option.name];
  });
}

function publicText(markdown) {
  // AIDEV-NOTE: При выгрузке навигацию между закрытыми страницами заменяют связи по ID.
  return markdown.replace(/<mention\b[^>]*>([^<]*)<\/mention>/gu, '$1')
    .replace(/<mention\b[^>]*\/?>/gu, '')
    .replace(/\[([^\]]+)\]\(https:\/\/(?:[^./]+\.)*notion\.(?:so|com)\/[^)]+\)/giu, '$1')
    .replace(/https:\/\/(?:[^./]+\.)*notion\.(?:so|com)\/[^\s)>]+/giu, '').trim();
}

function descriptions(markdown, kind) {
  const text = { brief: '', detail: '', technical: '' };
  if (kind !== 'capability') {
    const heading = markdown.replace(/^\s*#{1,6}[^\n]*\n/u, '').trim();
    text.brief = heading.split(/\n\s*\n/u, 1)[0];
    text.detail = markdown;
    return text;
  }
  let level;
  for (const line of markdown.split('\n')) {
    const heading = line.match(/^#{1,6}\s+(.+?)\s*$/u)?.[1];
    if (heading && Object.hasOwn(depthNames, heading)) level = depthNames[heading];
    else if (level) text[level] += `${line}\n`;
  }
  for (const key of Object.keys(text)) text[key] = text[key].trim();
  return text;
}

/** Возвращает экспорт из заданных data source ID с проверкой полного тела и связей. */
export async function exportCatalog(notion, sources, { cache = new Map(), changed = new Set(), onPage } = {}) {
  const rows = [];
  for (const kind of sourceKinds) {
    const id = sources[kind];
    if (!notionId.test(id ?? '')) throw new Error('NOTION_SOURCE_INVALID');
    for await (const page of notion.pages(id, kind !== 'component')) {
      if (page.archived || page.in_trash) continue;
      if (kind !== 'component' && (property(page, 'Публикация', 'status').status?.name !== 'Опубликовано'
        || property(page, 'В поставку', 'checkbox').checkbox !== true)) continue;
      rows.push({ kind, page, id: rich(page, 'ID') });
    }
  }
  const pageIds = new Map(rows.map(row => [row.page.id, row.id]));
  async function links(page, name, required = false) {
    const field = property(page, name, 'relation');
    const values = field.has_more ? await notion.relations(page.id, field.id) : field.relation;
    const ids = values.map(item => pageIds.get(item.id));
    return required && ids.some(id => id === undefined) ? null : ids.filter(id => id !== undefined);
  }
  const records = [];
  for (const { id, kind, page } of rows) {
    let verify = false;
    let markdown;
    const record = { id, kind, title: rich(page, 'Название', 'title'), status: 'current', roles: [], modes: [],
      channels: [], tools: [], requires: [], optional: [], related: [], text: { brief: '', detail: '', technical: '' } };
    if (kind !== 'component') {
      record.roles = choices(page, 'Роли', roles);
      record.modes = choices(page, 'Режимы', modes);
      if (!record.modes.length || (record.modes.includes('personal') && !record.roles.length)
        || (record.modes.includes('welcome') && kind !== 'article')) throw new Error('NOTION_AUDIENCE_INVALID');
      const saved = cache.get(page.id);
      const unchanged = saved && saved.edited === page.last_edited_time && !changed.has(page.id);
      verify = !unchanged || Object.values(page.properties).some(field => field.type === 'relation' && field.has_more);
      markdown = unchanged ? saved.markdown : await notion.markdown(page.id);
      record.text = descriptions(publicText(markdown), kind);
    }
    if (kind === 'capability' || kind === 'scenario') {
      record.status = statuses[property(page, 'Статус', 'select').select?.name];
      if (!record.status) throw new Error('NOTION_STATUS_INVALID');
    }
    if (kind === 'capability') {
      record.channels = choices(page, 'Каналы', channels);
      record.tools = rich(page, 'Требуемые инструменты').split(/[,\s]+/u).filter(Boolean);
      record.requires = await links(page, 'Компонент-владелец', true);
      if (!record.requires) continue;
      if (record.requires.length !== 1) throw new Error('NOTION_OWNER_INVALID');
      record.optional = await links(page, 'Дополнительные компоненты');
    }
    if (kind === 'scenario') {
      record.requires = await links(page, 'Обязательные возможности', true);
      if (!record.requires?.length) continue;
      record.optional = await links(page, 'Дополнительные возможности');
    }
    if (kind === 'article' || kind === 'offer') {
      record.related = [...await links(page, 'Возможности'), ...await links(page, 'Сценарии')];
    }
    if (kind === 'article') record.section = property(page, 'Раздел', 'select').select?.name ?? '';
    if (kind === 'offer') {
      record.related.push(...await links(page, 'Условия в справке'));
      record.condition = rich(page, 'Уместно когда');
      if (!record.condition) throw new Error('NOTION_OFFER_INVALID');
      const period = property(page, 'Период действия', 'date').date;
      if (period?.start) record.start = period.start;
      if (period?.end) record.end = period.end;
    }
    if (verify) {
      const current = await notion.page(page.id);
      if (current.id !== page.id || current.in_trash || current.archived || current.last_edited_time !== page.last_edited_time
        || !isDeepStrictEqual(current.properties, page.properties)) throw new Error('NOTION_PAGE_CHANGED');
    }
    if (markdown !== undefined) cache.set(page.id, { edited: page.last_edited_time, markdown });
    records.push(record);
  }
  const capabilities = new Set(records.filter(row => row.kind === 'capability').map(row => row.id));
  const withRequirements = records.filter(row => row.kind !== 'scenario' || row.requires.every(id => capabilities.has(id)));
  const includedComponents = new Set(withRequirements.filter(row => row.kind === 'capability')
    .flatMap(row => [...row.requires, ...row.optional]));
  const included = new Set(withRequirements.filter(row => row.kind !== 'component' || includedComponents.has(row.id)).map(row => row.id));
  const eligible = withRequirements.filter(row => included.has(row.id)).map(row => ({ ...row,
    optional: row.optional.filter(id => included.has(id)), related: row.related.filter(id => included.has(id)) }))
    .filter(row => row.kind !== 'offer' || row.related.length);
  const pages = new Map(rows.filter(row => row.kind !== 'component').map(row => [row.id, row.page]));
  for (const row of eligible) {
    const page = pages.get(row.id);
    if (page) onPage?.({ id: page.id, edited: page.last_edited_time, indexedAt: page.properties['В поиске с']?.date?.start });
  }
  for (const id of cache.keys()) if (!pageIds.has(id)) cache.delete(id);
  return eligible;
}

/** Подключает адресные чтения Notion. Параметры доступа передаёт оператор. */
export function notionClient(token, send = fetch) {
  if (typeof token !== 'string' || !token) throw new Error('NOTION_TOKEN_REQUIRED');
  async function request(path, options = {}) {
    const response = await send(`https://api.notion.com/v1/${path}`, { ...options, redirect: 'error',
      headers: { Authorization: `Bearer ${token}`, 'Notion-Version': '2026-03-11', 'Content-Type': 'application/json' } });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`NOTION_HTTP_${response.status}`);
    }
    return response.json();
  }
  async function *paginate(read) {
    let cursor;
    const seen = new Set();
    do {
      const batch = await read(cursor);
      if (!Array.isArray(batch.results)) throw new Error('NOTION_LIST_INVALID');
      yield* batch.results;
      if (!batch.has_more) return;
      cursor = batch.next_cursor;
      if (!cursor || seen.has(cursor)) throw new Error('NOTION_CURSOR_INVALID');
      seen.add(cursor);
    } while (cursor);
  }
  return {
    page: id => request(`pages/${id}`),
    pages(id, publicationOnly) {
      const filter = publicationOnly ? { and: [
        { property: 'Публикация', status: { equals: 'Опубликовано' } },
        { property: 'В поставку', checkbox: { equals: true } },
      ] } : undefined;
      return paginate(start_cursor => request(`data_sources/${id}/query`, {
        method: 'POST', body: JSON.stringify({ filter, start_cursor }),
      }));
    },
    async relations(id, field) {
      const result = [];
      for await (const item of paginate(cursor => request(`pages/${id}/properties/${encodeURIComponent(decodeURIComponent(field))}`
        + (cursor ? `?start_cursor=${encodeURIComponent(cursor)}` : '')))) result.push(item.relation);
      return result;
    },
    async markdown(id) {
      const result = await request(`pages/${id}/markdown`);
      if (typeof result.markdown !== 'string' || result.truncated || result.unknown_block_ids?.length) {
        throw new Error('NOTION_PAGE_INCOMPLETE');
      }
      return result.markdown;
    },
    async markIndexed(page, date) {
      if (page.indexedAt === date) return;
      const current = await request(`pages/${page.id}`);
      if (current.last_edited_time !== page.edited || current.in_trash || current.archived) return;
      await request(`pages/${page.id}`, { method: 'PATCH',
        body: JSON.stringify({ properties: { 'В поиске с': { date: { start: date } } } }) });
    },
  };
}
