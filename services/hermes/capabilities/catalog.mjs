// ABOUTME: Проверяет, собирает и читает локальный пакет справочной Brai.
// ABOUTME: Факты о доступе получает от доверенного вызывающего процесса.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const kinds = new Set(['component', 'capability', 'scenario', 'article', 'offer']);
const statuses = new Set(['current', 'retired', 'idea']);
const roles = new Set(['guest', 'user', 'admin', 'creator']);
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
};

function hash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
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

function recordMap(records) {
  if (!Array.isArray(records)) throw new Error('CATALOG_RECORDS_INVALID');
  const entries = new Map();
  for (const entry of records) {
    if (!entry || !nonempty(entry.id) || !idPattern.test(entry.id) || entries.has(entry.id)
      || !kinds.has(entry.kind) || !nonempty(entry.title) || !statuses.has(entry.status)
      || !list(entry.roles, role => roles.has(role)) || !list(entry.modes, mode => modes.has(mode))
      || !list(entry.channels, channel => channels.has(channel)) || !list(entry.tools, nonempty)
      || ![entry.requires, entry.optional, entry.related].every(value => list(value, id => typeof id === 'string'))
      || !entry.text || depths.some(depth => typeof entry.text[depth] !== 'string')
      || (entry.kind === 'capability' && depths.some(depth => !nonempty(entry.text[depth])))
      || (entry.kind !== 'component' && !nonempty(entry.text.brief))) {
      throw new Error('CATALOG_RECORD_INVALID');
    }
    entries.set(entry.id, entry);
  }
  for (const entry of entries.values()) {
    const validLink = id => linkKinds[entry.kind].has(entries.get(id)?.kind);
    if (![...entry.requires, ...entry.optional, ...entry.related].every(validLink)
      || entry.requires.some(id => entry.optional.includes(id))
      || (entry.kind === 'capability' && !entry.requires.length)
      || (entry.kind === 'scenario' && !entry.requires.length)) throw new Error('CATALOG_LINK_INVALID');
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
  const expected = fragments(catalog.records);
  const valid = expected.length === catalog.index.length && expected.every((item, offset) => {
    const indexed = catalog.index[offset];
    return indexed && ['id', 'depth', 'text', 'key'].every(field => indexed[field] === item[field])
      && vectorFor(catalog.model, indexed.vector);
  });
  if (!valid || catalog.revision !== hash([catalog.model, catalog.records, catalog.index])) {
    throw new Error('CATALOG_INDEX_INVALID');
  }
  return entries;
}

/** Индексирует новые фрагменты; прежние векторы годятся только для той же модели. */
export async function compileCatalog(records, { model, embed, previous }) {
  if (!validModel(model)) throw new Error('CATALOG_MODEL_INVALID');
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
  return { format: 1, model, records, index, revision: hash([model, records, index]) };
}

/** Ограничивает физическую копию для общего процесса Hermes публично доступными сведениями. */
export function publicCatalog(catalog) {
  const entries = validateCatalog(catalog);
  function visible(entry) {
    return entry.kind === 'component' || (entry.roles.includes('guest') && entry.modes.includes('personal')
      && entry.requires.every(id => visible(entries.get(id))));
  }
  const selected = catalog.records.filter(entry => entry.kind !== 'component' && visible(entry));
  const ids = new Set(selected.flatMap(entry => [entry.id, ...(entry.kind === 'capability' ? [...entry.requires, ...entry.optional] : [])]));
  const records = catalog.records.filter(entry => ids.has(entry.id)).map(entry => ({ ...entry,
    optional: entry.optional.filter(id => ids.has(id)), related: entry.related.filter(id => ids.has(id)) }))
    .filter(entry => entry.kind !== 'offer' || entry.related.length);
  const found = new Set(records.map(entry => entry.id));
  const index = catalog.index.filter(fragment => found.has(fragment.id));
  const scoped = { ...catalog, records, index, revision: hash([catalog.model, records, index]) };
  validateCatalog(scoped);
  return scoped;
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
  const entries = validateCatalog(catalog);
  const visibility = entry => modes.has(access.mode) && entry.modes.includes(access.mode)
    && (access.mode === 'welcome' ? entry.kind === 'article' && (!entry.roles.length || entry.roles.includes('guest'))
      : roles.has(access.role) && entry.roles.includes(access.role))
    && (!entry.channels.length || entry.channels.includes(access.channel));
  const available = entry => entry.status === 'current' && (entry.kind === 'component'
    ? access.components.has(entry.id)
    : visibility(entry) && entry.tools.every(name => access.tools.has(name))
      && entry.requires.every(id => available(entries.get(id))));
  const permitted = (entry, status) => entry && entry.status === status && visibility(entry)
    && (status !== 'current' || available(entry)) && (entry.kind !== 'offer' || offerActive(entry, access.now));
  const describe = entry => ({ id: entry.id, kind: entry.kind, title: entry.title, status: entry.status,
    summary: entry.text.brief, ...(entry.section ? { section: entry.section } : {}),
    ...(entry.kind === 'offer' ? { condition: entry.condition } : {}),
    ...((entry.kind === 'capability' || entry.kind === 'scenario') ? {
      options: entry.optional.filter(id => available(entries.get(id))),
    } : {}) });
  return {
    list({ status = 'current', kind, section } = {}) {
      return [...entries.values()].filter(entry => permitted(entry, status) && (!kind || entry.kind === kind)
        && (!section || entry.section === section)).map(describe);
    },
    read({ id, depth = 'brief', status = 'current' }) {
      const entry = entries.get(id);
      if (!depths.includes(depth) || !permitted(entry, status)) return null;
      return { ...describe(entry), text: entry.text[depth],
        requires: entry.requires.filter(id => available(entries.get(id))),
        related: entry.related.filter(id => permitted(entries.get(id), entries.get(id).status)),
      };
    },
    async search({ query, status = 'current', limit = 4 }) {
      if (!nonempty(query) || !Number.isSafeInteger(limit) || limit < 1) throw new Error('CATALOG_QUERY_INVALID');
      const tokens = words(query);
      if (!tokens.size) return { mode: 'text', entries: [] };
      const index = catalog.index.filter(item => permitted(entries.get(item.id), status));
      let vector;
      if (index.length && embed) {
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
  const date = now.slice(0, 10);
  const time = Date.parse(now);
  const afterStart = !entry.start || (entry.start.length === 10 ? entry.start <= date : Date.parse(entry.start) <= time);
  const beforeEnd = !entry.end || (entry.end.length === 10 ? date <= entry.end : time <= Date.parse(entry.end));
  return afterStart && beforeEnd;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]) && process.argv[2] === '--public') {
  try { process.stdout.write(JSON.stringify(publicCatalog(JSON.parse(await readFile(process.argv[3], 'utf8'))))); }
  catch { process.stderr.write('CATALOG_INDEX_INVALID\n'); process.exitCode = 1; }
}
