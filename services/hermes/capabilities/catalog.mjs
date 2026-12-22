// ABOUTME: Проверяет, собирает и читает локальный пакет справочной Brai.
// ABOUTME: Факты о доступе получает от доверенного вызывающего процесса.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const kinds = new Set(['component', 'capability', 'scenario', 'article', 'offer', 'technical']);
const statuses = new Set(['current', 'retired', 'idea']);
const roles = new Set(['guest', 'user', 'admin', 'creator']);
const accessLevels = ['welcome', ...roles];
const modes = new Set(['welcome', 'personal']);
const channels = new Set(['telegram', 'web']);
const depths = ['brief', 'detail', 'technical'];
const idPattern = /^[a-z][a-z0-9._-]*$/;
const linkKinds = {
  component: new Set(),
  capability: new Set(['component']),
  scenario: new Set(['capability']),
  article: new Set(['capability', 'scenario']),
  offer: new Set(['capability', 'scenario', 'article']),
  technical: new Set(['capability']),
};

function hash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function catalogRevision(model, records, index, actions) {
  return hash(actions === undefined ? [model, records, index] : [model, records, index, actions]);
}

function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateActions(actions) {
  if (actions === undefined) return;
  if (!Array.isArray(actions)) throw new Error('CATALOG_ACTIONS_INVALID');
  let previous = 0;
  for (const action of actions) {
    if (!action || !Number.isSafeInteger(action.id) || action.id <= previous
      || ![action.title, action.section].every(value => nonempty(value) && !/[\r\n\u2028\u2029]/u.test(value))
      || typeof action.detail !== 'string') throw new Error('CATALOG_ACTIONS_INVALID');
    previous = action.id;
  }
}

function list(value, test) {
  return Array.isArray(value) && new Set(value).size === value.length && value.every(test);
}

function validModel(model) {
  return model && [model.modelId, model.revision, model.profileId].every(nonempty)
    && Number.isSafeInteger(model.dimensions) && model.dimensions > 0;
}

function vectorFor(model, value) {
  return Array.isArray(value) && value.length === model.dimensions && value.every(Number.isFinite)
    && value.some(number => number !== 0);
}

/** Разворачивает указанный редактором порог в совместимые поля доступа пакета. */
export function audienceFor(minimumAccess) {
  const level = accessLevels.indexOf(minimumAccess);
  if (level < 0) throw new Error('CATALOG_AUDIENCE_INVALID');
  return {
    roles: accessLevels.slice(Math.max(1, level)),
    modes: level === 0 ? ['welcome', 'personal'] : ['personal'],
  };
}

function audienceMatches(entry) {
  if (entry.minimumAccess === undefined) return true;
  if (entry.kind === 'component' || !accessLevels.includes(entry.minimumAccess)) return false;
  const audience = audienceFor(entry.minimumAccess);
  return entry.roles.length === audience.roles.length && audience.roles.every(role => entry.roles.includes(role))
    && entry.modes.length === audience.modes.length && audience.modes.every(mode => entry.modes.includes(mode));
}

function recordMap(records) {
  if (!Array.isArray(records)) throw new Error('CATALOG_RECORDS_INVALID');
  const entries = new Map();
  for (const entry of records) {
    if (!entry || !nonempty(entry.id) || !idPattern.test(entry.id) || entries.has(entry.id)
      || !kinds.has(entry.kind) || !nonempty(entry.title) || !statuses.has(entry.status)
      || !list(entry.roles, role => roles.has(role)) || !list(entry.modes, mode => modes.has(mode))
      || !audienceMatches(entry)
      || !list(entry.channels, channel => channels.has(channel)) || !list(entry.tools, nonempty)
      || ![entry.requires, entry.optional, entry.related].every(value => list(value, id => typeof id === 'string'))
      || !entry.text || depths.some(depth => typeof entry.text[depth] !== 'string')
      || (['capability', 'technical'].includes(entry.kind) && !nonempty(entry.text.detail))
      || (entry.kind !== 'component' && !nonempty(entry.text.brief))) {
      throw new Error('CATALOG_RECORD_INVALID');
    }
    entries.set(entry.id, entry);
  }
  for (const entry of entries.values()) {
    const validLink = id => linkKinds[entry.kind].has(entries.get(id)?.kind);
    const validRelated = id => validLink(id) || (entry.kind === 'capability' && entries.get(id)?.kind === 'technical');
    if (![...entry.requires, ...entry.optional].every(validLink) || !entry.related.every(validRelated)
      || entry.requires.some(id => entry.optional.includes(id))
      || (entry.kind === 'capability' && !entry.requires.length)
      || (entry.kind === 'scenario' && !entry.requires.length)
      || (entry.kind === 'technical' && (!entry.related.length || entry.requires.length || entry.optional.length))) {
      throw new Error('CATALOG_LINK_INVALID');
    }
  }
  return entries;
}

function splitParagraph(text) {
  const chunks = [];
  while (text.length > 1600) {
    const space = text.lastIndexOf(' ', 1600);
    const end = space > 1200 ? space : 1600;
    chunks.push(text.slice(0, end).trim());
    text = text.slice(end - 100);
  }
  if (text.trim()) chunks.push(text.trim());
  return chunks;
}

function fragments(records) {
  return records.flatMap(entry => entry.kind === 'component' ? [] : depths.flatMap(depth =>
    (depth === 'brief' && entry.kind === 'offer' ? [entry.text[depth], entry.condition] : entry.text[depth].split(/\n\s*\n/u))
      .filter(nonempty).flatMap(text => splitParagraph(text.trim()))
      .map(text => ({ id: entry.id, depth, text, key: hash([entry.title, depth, text]) }))));
}

/** Проверяет целостность пары текстов и индекса до смены активного пакета. */
export function validateCatalog(catalog) {
  if (!catalog || catalog.format !== 1 || !validModel(catalog.model) || !Array.isArray(catalog.index)) {
    throw new Error('CATALOG_FORMAT_INVALID');
  }
  const entries = recordMap(catalog.records);
  validateActions(catalog.actions);
  const expected = fragments(catalog.records);
  const valid = expected.length === catalog.index.length && expected.every((item, offset) => {
    const indexed = catalog.index[offset];
    return indexed && ['id', 'depth', 'text', 'key'].every(field => indexed[field] === item[field])
      && vectorFor(catalog.model, indexed.vector);
  });
  if (!valid || catalog.revision !== catalogRevision(catalog.model, catalog.records, catalog.index, catalog.actions)) {
    throw new Error('CATALOG_INDEX_INVALID');
  }
  return entries;
}

/** Индексирует новые фрагменты; прежние векторы годятся только для той же модели. */
export async function compileCatalog(records, { model, embed, previous, actions }) {
  if (!validModel(model)) throw new Error('CATALOG_MODEL_INVALID');
  validateActions(actions);
  const entries = recordMap(records);
  records = [...records].sort((left, right) => left.id.localeCompare(right.id));
  const vectors = new Map();
  if (previous) {
    validateCatalog(previous);
    if (['modelId', 'revision', 'profileId', 'dimensions'].every(field => previous.model[field] === model[field])) {
      for (const item of previous.index) vectors.set(item.key, item.vector);
    }
  }
  const index = [];
  for (const fragment of fragments(records)) {
    const text = `${entries.get(fragment.id).title}\n${fragment.text}`;
    const vector = vectors.get(fragment.key) ?? await embed(text, 'document');
    if (!vectorFor(model, vector)) throw new Error('CATALOG_VECTOR_INVALID');
    vectors.set(fragment.key, vector);
    index.push({ ...fragment, vector });
  }
  return { format: 1, model, records, index, ...(actions === undefined ? {} : { actions }),
    revision: catalogRevision(model, records, index, actions) };
}

// Ссылка на файл из Notion может включать временную подпись и сеансовый токен.
const signedUrl = /https?:\/\/[^\s<>"]*[?&](?:x-amz-|x-goog-|signature=|access_token=)[^\s<>"]*/giu;

/** Удаляет временные учётные данные до индексации, включая повторную сборку из кеша. */
export function catalogText(value) {
  return value.replace(signedUrl, url => '[временная ссылка]' + (url.endsWith(')') ? ')' : ''));
}

/** Общая копия содержит всю опубликованную справку. Старые подписанные ссылки требуют пересборки. */
export function publicCatalog(catalog) {
  validateCatalog(catalog);
  // Хеш формата 1 не охватывает дополнительные поля корневого объекта.
  const checkFields = (row, allowed) => {
    if (Object.keys(row).some(key => !allowed.includes(key))) throw new Error('CATALOG_UNEXPECTED_FIELD');
  };
  checkFields(catalog, ['format', 'model', 'records', 'actions', 'revision', 'index']);
  checkFields(catalog.model, ['modelId', 'revision', 'profileId', 'dimensions']);
  for (const row of catalog.records) {
    checkFields(row, ['id', 'kind', 'title', 'status', 'roles', 'modes', 'channels', 'tools', 'requires',
      'optional', 'related', 'text', 'minimumAccess', 'section', 'condition', 'start', 'end']);
    checkFields(row.text, depths);
  }
  for (const action of catalog.actions ?? []) checkFields(action, ['id', 'section', 'title', 'detail']);
  for (const item of catalog.index) checkFields(item, ['id', 'depth', 'text', 'key', 'vector']);
  const serialized = JSON.stringify(catalog);
  if (catalogText(serialized) !== serialized) throw new Error('CATALOG_REBUILD_REQUIRED');
  return catalog;
}

// Старые пакеты содержат временные ссылки. Чистим до разбиения, иначе конец
// длинной подписи может остаться в отдельном фрагменте без начала URL.
function safeRows(rows) {
  const raw = JSON.stringify(rows);
  const safe = catalogText(raw);
  if (safe === raw) return rows;
  return JSON.parse(raw, (_, value) => typeof value === 'string' ? catalogText(value) : value);
}

const executable = entry => ['capability', 'scenario'].includes(entry.kind);

function executionLevel(entry) {
  if (entry.minimumAccess) return entry.minimumAccess;
  if (entry.modes.includes('welcome')) return 'welcome';
  return accessLevels.find(role => entry.roles.includes(role)) ?? null;
}

/** Отдаёт Welcome справочные поля без векторов и конфигурации установки. */
export function welcomeCatalog(catalog) {
  const articles = safeRows(catalog.records).map(entry => ({
    id: entry.id, kind: entry.kind, status: entry.status, title: entry.title,
    brief: entry.text.brief || entry.title,
    detail: [entry.text.detail, entry.text.technical].filter(Boolean).join('\n\n'),
    ...(executable(entry) ? { minimumAccess: executionLevel(entry), requires: entry.requires,
      optional: entry.optional, channels: entry.channels, tools: entry.tools } : {}),
    related: entry.related,
    ...(entry.kind === 'offer' ? { condition: entry.condition, start: entry.start, end: entry.end } : {}),
  }));
  const actions = safeRows(catalog.actions ?? []).map(({id, section, title, detail}) => ({id, section, title, detail}));
  return {revision: catalog.revision, articles, actions};
}

const commonWords = new Set(('а без в во да для до за и из или их к ко как кто ли на над не но о об от по под при с со у через что ' +
  'это я ты мы вы он она оно они его ее мой твой мне вас меня хочу могу нужно надо такое такой ' +
  'a an and are as at be by can do for from how i in is it me my of on or the to was what who with you your').split(' '));

function words(value) {
  const terms = value.normalize('NFKC').toLowerCase().replaceAll('ё', 'е').match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(terms.filter(term => !commonWords.has(term)));
}

function lexicalMatch(term, terms) {
  if (terms.has(term)) return 1;
  if (!/^[а-я]{4,}$/u.test(term)) return 0;
  const prefix = term.slice(0, Math.max(4, term.length - 3));
  return [...terms].some(other => other.startsWith(prefix)) ? 0.65 : 0;
}

function similarity(left, right) {
  let dot = 0;
  let leftLength = 0;
  let rightLength = 0;
  for (let i = 0; i < left.length; i++) {
    dot += left[i] * right[i];
    leftLength += left[i] ** 2;
    rightLength += right[i] ** 2;
  }
  return dot / Math.sqrt(leftLength * rightLength);
}

/** Создаёт читателя пакета. Контекст доступа передаёт сервер, параметры поиска задаёт агент. */
export function createCatalog(catalog, access, embed) {
  const verified = validateCatalog(catalog);
  const records = safeRows(catalog.records);
  const entries = records === catalog.records ? verified : recordMap(records);
  const searchable = records === catalog.records ? catalog.index : fragments(records);
  const actions = safeRows(catalog.actions ?? []);
  // Уровень ограничивает только выполнение. Справочник не выдаёт полномочий.
  const available = entry => entry.status === 'current' && (entry.kind === 'component'
    ? access.components.has(entry.id)
    : executable(entry) && entry.modes.includes(access.mode)
      && (access.mode === 'welcome' || entry.roles.includes(access.role))
      && (!entry.channels.length || entry.channels.includes(access.channel))
      && entry.tools.every(name => access.tools.has(name))
      && entry.requires.every(id => available(entries.get(id))));
  const describe = entry => ({ id: entry.id, kind: entry.kind, title: entry.title, status: entry.status,
    summary: entry.text.brief, ...(entry.section ? { section: entry.section } : {}),
    ...(entry.kind === 'offer' ? { condition: entry.condition, active: offerActive(entry, access.now),
      start: entry.start, end: entry.end } : {}),
    ...(executable(entry) ? { minimumAccess: executionLevel(entry), available: available(entry),
      channels: entry.channels, tools: entry.tools, options: entry.optional } : {}) });
  return {
    actionIndex(section) {
      const groups = new Map();
      for (const { id, title, section: group } of actions) {
        if (section && group !== section) continue;
        const lines = groups.get(group) ?? [];
        lines.push(`${id} ${title}`);
        groups.set(group, lines);
      }
      return [...groups].map(([group, lines]) => `[${group}]\n${lines.join('\n')}`).join('\n\n');
    },
    readAction(id, depth) {
      const action = actions.find(row => String(row.id) === id);
      return action ? { ...action, detail: depth === 'brief' ? '' : action.detail } : null;
    },
    list({ status = 'current', kind, section } = {}) {
      return [...entries.values()].filter(entry => entry.status === status && (!kind || entry.kind === kind)
        && (!section || entry.section === section)).map(describe);
    },
    read({ id, depth, status }) {
      const entry = entries.get(id);
      const requested = entry?.kind === 'technical' && (depth === undefined || depth === 'technical') ? 'detail' : depth ?? 'brief';
      if (!entry || !depths.includes(requested) || (status && entry.status !== status)) return null;
      return { ...describe(entry), text: entry.text[requested],
        requires: entry.requires, related: entry.related,
      };
    },
    async search({ query, status = 'current', limit = 4 }) {
      if (!nonempty(query) || !Number.isSafeInteger(limit) || limit < 1) throw new Error('CATALOG_QUERY_INVALID');
      const tokens = words(query);
      if (!tokens.size) return { mode: 'text', entries: [] };
      const index = searchable.filter(item => entries.get(item.id).status === status);
      let vector;
      if (index.length && embed && searchable === catalog.index) {
        try { vector = await embed(query, 'query'); }
        catch { /* Полнотекстовая выдача сохраняется при отказе Local AI. */ }
      }
      const semantic = vectorFor(catalog.model, vector);
      const ranked = index.map(item => {
        const label = words(entries.get(item.id).title);
        const content = words(item.text);
        const textScore = [...tokens].reduce((score, word) => score + 2 * lexicalMatch(word, label)
          + lexicalMatch(word, content), 0) / tokens.size;
        const meaning = semantic ? Math.max(0, similarity(vector, item.vector)) : 0;
        return { item, score: textScore + meaning };
      }).filter(item => item.score > 0).sort((left, right) => right.score - left.score);
      const found = new Map();
      for (const { item } of ranked) if (!found.has(item.id)) {
        found.set(item.id, { ...describe(entries.get(item.id)), depth: item.depth, excerpt: item.text });
        if (found.size === limit) break;
      }
      return { mode: semantic ? 'hybrid' : 'text', entries: [...found.values()] };
    },
  };
}

function offerActive(entry, now) {
  now ??= new Date().toISOString();
  const date = now.slice(0, 10);
  const time = Date.parse(now);
  const afterStart = !entry.start || (entry.start.length === 10 ? entry.start <= date : Date.parse(entry.start) <= time);
  const beforeEnd = !entry.end || (entry.end.length === 10 ? date <= entry.end : time <= Date.parse(entry.end));
  return afterStart && beforeEnd;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]) && process.argv[2] === '--public') {
  try {
    const catalog = publicCatalog(JSON.parse(await readFile(process.argv[3], 'utf8')));
    process.stdout.write(JSON.stringify(process.argv[4] === '--with-welcome'
      ? {catalog, welcome: welcomeCatalog(catalog)} : catalog));
  }
  catch { process.stderr.write('CATALOG_INDEX_INVALID\n'); process.exitCode = 1; }
}
