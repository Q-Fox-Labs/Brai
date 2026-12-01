// ABOUTME: Преобразует заполненные записи назначенных баз Notion в карточки Brai.
// ABOUTME: Уровень доступа и связи проверяются до включения записи в каталог.
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { audienceFor } from './catalog.mjs';

const sourceKinds = ['component', 'capability', 'scenario', 'article', 'offer'];
const roles = { Гость: 'guest', Пользователь: 'user', Администратор: 'admin', Создатель: 'creator' };
const levels = { Welcome: 'welcome', ...roles };
const modes = { Welcome: 'welcome', 'Личный Hermes': 'personal' };
const statuses = { Действует: 'current', Устарела: 'retired', Идея: 'idea' };
const depthNames = { Коротко: 'brief', Подробно: 'detail', 'Технические подробности': 'technical' };
const notionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const notionRequestInterval = Math.ceil(1000 / 3); // Средняя частота, которую разрешает Notion.

function headingTitle(markdownTitle) {
  return markdownTitle?.replace(/(?:\s+\{[^{}]+\})+$/u, '').trim();
}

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
    const heading = headingTitle(line.match(/^#{1,6}\s+(.+?)\s*$/u)?.[1]);
    if (heading && Object.hasOwn(depthNames, heading)) level = depthNames[heading];
    else if (level) text[level] += `${line}\n`;
  }
  for (const key of Object.keys(text)) text[key] = text[key].trim();
  return text;
}

function applyAudience(record, page) {
  if (record.kind === 'technical') {
    Object.assign(record, { minimumAccess: 'creator' }, audienceFor('creator'));
    return;
  }
  const selected = page.properties?.['Минимальный уровень доступа'];
  if (selected !== undefined) {
    const option = property(page, 'Минимальный уровень доступа', 'select').select;
    if (option === null) return false;
    if (!Object.hasOwn(levels, option?.name)) throw new Error('NOTION_OPTION_UNKNOWN');
    Object.assign(record, { minimumAccess: levels[option.name] }, audienceFor(levels[option.name]));
    return;
  }
  record.roles = choices(page, 'Роли', roles);
  record.modes = choices(page, 'Режимы', modes);
  if (!record.modes.length || (record.modes.includes('personal') && !record.roles.length)
    || (record.modes.includes('welcome') && record.kind !== 'article')) throw new Error('NOTION_AUDIENCE_INVALID');
}

/** Убирает старые технические секции из пользовательского текста. */
export function userMarkdown(markdown) {
  let technical;
  const lines = [];
  for (const line of markdown.split('\n')) {
    const indent = line.match(/^[\t ]*/u)[0].replaceAll('\t', '    ').length;
    const heading = line.trimStart().match(/^(#{1,6})\s+(.+?)\s*$/u);
    const level = heading?.[1].length;
    if (technical && line.trim() && (indent < technical.indent
      || (indent === technical.indent && level <= technical.level))) technical = undefined;
    if (heading && headingTitle(heading[2]) === 'Технические подробности') {
      technical ??= { indent, level };
    }
    if (!technical) lines.push(line);
  }
  return lines.join('\n').trim();
}

function recordText(markdown, record, page) {
  const clean = record.kind === 'technical' ? markdown : userMarkdown(markdown);
  const text = descriptions(clean, record.kind);
  const brief = page.properties?.['Коротко'] === undefined ? '' : rich(page, 'Коротко');
  if (record.kind === 'technical') return { ...text, brief: brief || text.brief, detail: clean || brief };
  if (record.kind === 'capability' && record.minimumAccess !== undefined) {
    return { brief: brief || text.brief || descriptions(clean, 'article').brief, detail: clean || brief, technical: '' };
  }
  return brief ? { ...text, brief } : text;
}

/** Возвращает экспорт из заданных data source ID с проверкой полного тела и связей. */
export async function exportCatalog(notion, sources, { cache = new Map(), changed = new Set(), onPage, retain = new Set() } = {}) {
  const rows = [];
  const kinds = sources.technical === undefined ? sourceKinds : [...sourceKinds, 'technical'];
  if (new Set(kinds.map(kind => sources[kind])).size !== kinds.length) throw new Error('NOTION_SOURCE_INVALID');
  for (const kind of kinds) {
    const id = sources[kind];
    if (!notionId.test(id ?? '')) throw new Error('NOTION_SOURCE_INVALID');
    for await (const page of notion.pages(id)) {
      if (page.archived || page.in_trash) continue;
      const id = rich(page, 'ID');
      const title = rich(page, 'Название', 'title');
      if (id && title) rows.push({ kind, page, id, title });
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
  for (const { id, kind, page, title } of rows) {
    let verify = false;
    let markdown;
    const record = { id, kind, title, status: 'current', roles: [], modes: [],
      channels: [], tools: [], requires: [], optional: [], related: [], text: { brief: '', detail: '', technical: '' } };
    if (kind !== 'component') {
      if (applyAudience(record, page) === false) continue;
      const saved = cache.get(page.id);
      const unchanged = saved && saved.edited === page.last_edited_time && !changed.has(page.id);
      verify = !unchanged || Object.values(page.properties).some(field => field.type === 'relation' && field.has_more);
      markdown = unchanged ? saved.markdown : await notion.markdown(page.id);
      record.text = recordText(publicText(markdown), record, page);
      if (!record.text.brief) continue;
    }
    if (kind === 'capability' || kind === 'scenario') {
      const status = property(page, 'Статус', 'select').select;
      if (status === null) continue;
      record.status = statuses[status?.name];
      if (!record.status) throw new Error('NOTION_STATUS_INVALID');
    }
    if (kind === 'capability') {
      record.requires = await links(page, 'Компонент-владелец', true);
      if (record.requires?.length !== 1) continue;
      record.optional = await links(page, 'Дополнительные компоненты');
    }
    if (kind === 'scenario') {
      record.requires = await links(page, 'Обязательные возможности', true);
      if (!record.requires?.length) continue;
      record.optional = await links(page, 'Дополнительные возможности');
    }
    if (kind === 'technical') {
      record.related = await links(page, 'Возможности', true);
      if (!record.related?.length) continue;
    }
    if (kind === 'article' || kind === 'offer') {
      record.related = [...await links(page, 'Возможности'), ...await links(page, 'Сценарии')];
    }
    if (kind === 'article') record.section = property(page, 'Раздел', 'select').select?.name ?? '';
    if (kind === 'offer') {
      record.related.push(...await links(page, 'Условия в справке'));
      record.condition = rich(page, 'Уместно когда');
      if (!record.condition) continue;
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
  const capabilities = new Map(records.filter(row => row.kind === 'capability').map(row => [row.id, row.status]));
  const withRequirements = records.filter(row => (row.kind !== 'scenario' || row.requires.every(id => capabilities.has(id)))
    && (row.kind !== 'technical' || row.related.every(id => capabilities.has(id))));
  const includedComponents = new Set(withRequirements.filter(row => row.kind === 'capability')
    .flatMap(row => [...row.requires, ...row.optional]));
  const included = new Set(withRequirements.filter(row => row.kind !== 'component' || includedComponents.has(row.id)).map(row => row.id));
  const technicalByCapability = new Map();
  for (const row of withRequirements.filter(row => row.kind === 'technical')) {
    const linkedStatuses = new Set(row.related.map(id => capabilities.get(id)));
    row.status = ['current', 'idea', 'retired'].find(status => linkedStatuses.has(status));
    for (const id of row.related) {
      const documents = technicalByCapability.get(id) ?? [];
      documents.push(row.id);
      technicalByCapability.set(id, documents);
    }
  }
  const eligible = withRequirements.filter(row => included.has(row.id)).map(row => ({ ...row,
    related: [...row.related.filter(id => included.has(id)), ...(technicalByCapability.get(row.id) ?? [])],
    optional: row.optional.filter(id => included.has(id)) }))
    .filter(row => row.kind !== 'offer' || row.related.length);
  const pages = new Map(rows.filter(row => row.kind !== 'component').map(row => [row.id, row.page]));
  for (const row of eligible) {
    const page = pages.get(row.id);
    if (page) onPage?.({ id: page.id, edited: page.last_edited_time, indexedAt: page.properties['В поиске с']?.date?.start });
  }
  for (const id of cache.keys()) if (!pageIds.has(id) && !retain.has(id)) cache.delete(id);
  return eligible;
}

/** Читает отдельный справочник действий и сверяет редакции страниц, если загружал их тела. */
export async function exportActions(notion, source, { cache = new Map(), changed = new Set() } = {}) {
  if (!notionId.test(source ?? '')) throw new Error('NOTION_SOURCE_INVALID');
  async function readPages() {
    const rows = new Map();
    const ids = new Set();
    for await (const page of notion.pages(source)) {
      if (page.archived || page.in_trash) continue;
      const id = property(page, 'ID', 'number').number;
      const section = property(page, 'Раздел', 'select').select?.name;
      const title = rich(page, 'Действие', 'title');
      if (id === null || !section || !title) continue;
      if (!Number.isSafeInteger(id) || id <= 0 || ids.has(id) || !notionId.test(page.id ?? '') || rows.has(page.id)) {
        throw new Error('NOTION_ACTION_ID_INVALID');
      }
      ids.add(id);
      rows.set(page.id, { id, title, section, edited: page.last_edited_time });
    }
    return rows;
  }
  const rows = await readPages();
  const updates = new Map();
  const entries = [];
  for (const [pageId, { id, title, section, edited }] of rows) {
    const saved = cache.get(pageId);
    const unchanged = saved && saved.edited === edited && !changed.has(pageId);
    const markdown = unchanged ? saved.markdown : await notion.markdown(pageId);
    if (!unchanged) updates.set(pageId, { edited, markdown });
    const clean = publicText(userMarkdown(markdown));
    const firstLine = clean.split('\n', 1)[0];
    const detail = headingTitle(firstLine.match(/^#{1,6}\s+(.+)$/u)?.[1]) === title
      ? clean.slice(firstLine.length).trimStart() : clean;
    entries.push({ id, title, section, detail });
  }
  if (updates.size && !isDeepStrictEqual(rows, await readPages())) throw new Error('NOTION_PAGE_CHANGED');
  for (const [id, saved] of updates) cache.set(id, saved);
  return { entries: entries.sort((left, right) => left.id - right.id), pageIds: new Set(rows.keys()) };
}

/** Подключает адресные чтения Notion. Параметры доступа передаёт оператор. */
export function notionClient(token, send, wait = sleep) {
  if (typeof token !== 'string' || !token) throw new Error('NOTION_TOKEN_REQUIRED');
  let nextRequest = 0;
  const transmit = send ?? (async (target, options) => {
    const now = performance.now();
    const slot = Math.max(now, nextRequest);
    nextRequest = slot + notionRequestInterval;
    if (slot > now) await wait(slot - now);
    return fetch(target, options);
  });
  async function request(path, options = {}) {
    const target = `https://api.notion.com/v1/${path}`;
    const input = { ...options, redirect: 'error',
      headers: { Authorization: `Bearer ${token}`, 'Notion-Version': '2026-03-11', 'Content-Type': 'application/json' } };
    let response = await transmit(target, input);
    while ([429, 529].includes(response.status)) {
      const retryAfter = response.headers.get('retry-after');
      const delay = retryAfter !== null && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : NaN;
      if (!Number.isSafeInteger(delay) || delay > 2147483647) break;
      const error = await response.clone().json().catch(() => ({}));
      if (error?.additional_data?.rate_limit_reason === 'public_api_request_blocked') break;
      await response.body?.cancel();
      await wait(delay);
      response = await transmit(target, input);
    }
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
    pages(id) {
      return paginate(start_cursor => request(`data_sources/${id}/query`, {
        method: 'POST', body: JSON.stringify({ start_cursor }),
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
      if (current.last_edited_time !== page.edited || current.in_trash || current.archived
        || current.properties?.['В поиске с']?.type !== 'date') return;
      await request(`pages/${page.id}`, { method: 'PATCH',
        body: JSON.stringify({ properties: { 'В поиске с': { date: { start: date } } } }) });
    },
  };
}
