// ABOUTME: Проверяет локальную сборку, обновление, поиск и права справочной.
// ABOUTME: Модели и сеть подставляются через порты без работы с личными данными.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildCatalog } from './build.mjs';
import { compileCatalog, createCatalog, publicCatalog, validateCatalog } from './catalog.mjs';
import { exportCatalog } from './notion.mjs';
import { activatePublished } from './publisher.mjs';
import { callCapability } from './tooling.mjs';
import { createRefreshQueue, readNotionEvent } from './webhook.mjs';

const model = { modelId: 'test', revision: 'v1', profileId: 'test', dimensions: 2 };
const article = (id, kind, title, options = {}) => ({ id, kind, title, status: 'current', roles: ['user'],
  modes: ['personal'], channels: [], tools: [], requires: [], optional: [], related: [],
  text: { brief: title, detail: '', technical: '' }, ...options });
const records = [article('audio', 'component', 'Аудио'), article('audio.transcribe', 'capability', 'Распознать речь', {
  requires: ['audio'], tools: ['transcribe'], text: { brief: 'Текст из звука', detail: 'Обычное вложение.\n\nКонтейнер M4A допустим для длинной записи.',
    technical: 'Маршрут выбирает обработчик аудио.' },
}), article('admin', 'article', 'Администрирование', { roles: ['admin'] }),
article('meeting', 'scenario', 'Итоги встречи', { requires: ['audio.transcribe'] }),
article('about', 'article', 'О Brai', { roles: ['guest', 'user'], modes: ['personal', 'welcome'] }),
article('future', 'scenario', 'Перспективный сценарий', { status: 'idea', requires: ['audio.transcribe'] })];
const embed = async text => text.includes('M4A') ? [0, 1] : [1, 0];
const personal = { role: 'user', mode: 'personal', channel: 'telegram', now: '2026-11-29T00:00:00Z',
  components: new Set(['audio']), tools: new Set(['transcribe']) };

test('semantic result points to the matching detail and supports text fallback', async () => {
  const pack = await compileCatalog(records, { model, embed });
  const lookup = createCatalog(pack, personal, async () => [0, 1]);
  const found = await lookup.search({ query: 'Полуторачасовая голосовуха' });
  assert.equal(found.mode, 'hybrid');
  assert.equal(found.entries[0].depth, 'detail');
  assert.match(found.entries[0].excerpt, /M4A/);
  const fallback = createCatalog(pack, personal, async () => { throw new Error('test offline'); });
  const text = await fallback.search({ query: 'M4A' });
  assert.equal(text.mode, 'text');
  assert.deepEqual(text.entries.map(hit => hit.id), ['audio.transcribe']);
});

test('permissions are enforced for search, listing, reading and scenario dependencies', async () => {
  const pack = await compileCatalog(records, { model, embed });
  const unavailable = createCatalog(pack, { ...personal, tools: new Set() });
  assert.equal(unavailable.read({ id: 'audio.transcribe' }), null);
  assert.equal(unavailable.read({ id: 'meeting' }), null);
  assert.equal(unavailable.read({ id: 'admin' }), null);
  assert.equal(unavailable.read({ id: 'future' }), null);
  assert.equal(unavailable.read({ id: 'future', status: 'idea' }).status, 'idea');
  const welcome = createCatalog(pack, { ...personal, role: undefined, mode: 'welcome' });
  assert.deepEqual(welcome.list().map(entry => entry.id), ['about']);
  const standalone = publicCatalog(pack);
  assert.deepEqual(standalone.records.map(entry => entry.id), ['about']);
  assert.deepEqual(standalone.index.map(entry => entry.id), ['about']);
  const options = { name: 'capabilities_read', read: () => pack, access: personal };
  await assert.rejects(callCapability({ ...options, args: { id: 'admin', role: 'admin' } }), /INVALID_ARGUMENT/);
  assert.equal((await callCapability({ ...options, args: { id: 'admin' } })).entry, null);
});

test('a failed refresh preserves the file, a content update only recomputes its vectors', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'brai-catalog-test-'));
  try {
    const output = join(directory, 'catalog.json');
    const initial = await buildCatalog({ output, model, readRecords: () => records, embed });
    const same = await buildCatalog({ output, model, readRecords: () => records, embed: () => assert.fail('no vectors needed') });
    assert.deepEqual(same, { revision: initial.revision, changed: false });
    const revised = records.map(row => row.id === 'about' ? { ...row, text: { ...row.text, brief: 'Новый текст' } } : row);
    await assert.rejects(buildCatalog({ output, model, readRecords: () => revised, embed: () => { throw new Error('offline'); } }), /offline/);
    assert.equal(JSON.parse(await readFile(output, 'utf8')).revision, initial.revision);
    const calculated = [];
    const updated = await buildCatalog({ output, model, readRecords: () => revised, embed: text => { calculated.push(text); return embed(text); } });
    assert.equal(calculated.length, 1);
    assert.notEqual(updated.revision, initial.revision);
    const pack = JSON.parse(await readFile(output, 'utf8'));
    pack.index[0].vector[0] = 2;
    assert.throws(() => validateCatalog(pack), /CATALOG_INDEX_INVALID/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('webhook uses raw signed bytes and coalesces the same pending page', async () => {
  const config = { verificationToken: 'test-key', workspaceId: 'test-workspace', subscriptionId: 'test-subscription' };
  const raw = Buffer.from('{"workspace_id":"test-workspace","subscription_id":"test-subscription","entity":{"id":"page"},"type":"page.content_updated"}');
  const signature = 'sha256=' + createHmac('sha256', config.verificationToken).update(raw).digest('hex');
  assert.equal(readNotionEvent(raw, signature, config), 'page');
  assert.throws(() => readNotionEvent(Buffer.concat([raw, Buffer.from(' ')]), signature, config), /NOTION_SIGNATURE_INVALID/);
  assert.throws(() => readNotionEvent(raw, signature, { ...config, workspaceId: 'other' }), /NOTION_SCOPE_INVALID/);
  const batches = [];
  const queue = createRefreshQueue(ids => { batches.push([...ids]); }, assert.fail);
  await Promise.all([queue.schedule('page'), queue.schedule('page'), queue.schedule('other')]);
  assert.deepEqual(batches, [['page', 'other']]);
});

test('Notion export omits drafts, resolves relation IDs and rereads changed pages', async () => {
  const source = '00000000-0000-0000-0000-00000000000';
  const sources = Object.fromEntries(['component', 'capability', 'scenario', 'article', 'offer']
    .map((kind, index) => [kind, source + index]));
  const property = (type, value) => ({ type, [type]: value });
  const plain = text => [{ plain_text: text }];
  const id = (name, value) => ({ Название: property('title', plain(name)), ID: property('rich_text', plain(value)) });
  const owner = { id: 'component-page', properties: id('Аудио', 'audio') };
  const published = { id: 'capability-page', last_edited_time: 'first', properties: {
    ...id('Распознать речь', 'audio.transcribe'), Публикация: property('status', { name: 'Опубликовано' }),
    'В поставку': property('checkbox', true), Роли: property('multi_select', [{ name: 'Пользователь' }]),
    Режимы: property('multi_select', [{ name: 'Личный Hermes' }]), Статус: property('select', { name: 'Действует' }),
    Каналы: property('multi_select', []), 'Требуемые инструменты': property('rich_text', plain('transcribe')),
    'Компонент-владелец': property('relation', [{ id: owner.id }]), 'Дополнительные компоненты': property('relation', []),
  } };
  const draft = { id: 'draft', properties: { ...published.properties, Публикация: property('status', { name: 'Черновик' }) } };
  let reads = 0;
  let capability = published;
  let latest = published;
  const scenario = { id: 'scenario-page', properties: { ...published.properties, ...id('Итоги встречи', 'meeting'),
    'Обязательные возможности': property('relation', [{ id: published.id }]),
    'Дополнительные возможности': property('relation', []),
  } };
  const notion = { async *pages(id) {
    if (id === sources.component) yield owner;
    if (id === sources.capability) yield* [capability, draft];
    if (id === sources.scenario) yield scenario;
  }, page(id) {
    return id === scenario.id ? scenario : latest;
  }, markdown(page) {
    if (page === scenario.id) return 'Сделать краткие итоги встречи.';
    assert.equal(page, published.id);
    reads++;
    return '## Коротко\nТекст из аудио.\n## Подробно\n[Внутренняя ссылка](https://app.notion.com/p/page)\n## Технические подробности\nДоступен M4A.';
  } };
  const cache = new Map();
  const first = await exportCatalog(notion, sources, { cache });
  assert.deepEqual(first.map(entry => entry.id), ['audio', 'audio.transcribe', 'meeting']);
  assert.equal(first[1].text.detail, 'Внутренняя ссылка');
  assert.deepEqual(first[1].requires, ['audio']);
  await exportCatalog(notion, sources, { cache });
  assert.equal(reads, 1);
  await exportCatalog(notion, sources, { cache, changed: new Set([published.id]) });
  assert.equal(reads, 2);
  latest = { ...published, properties: { ...published.properties, Публикация: draft.properties.Публикация } };
  await assert.rejects(exportCatalog(notion, sources, { cache, changed: new Set([published.id]) }), /NOTION_PAGE_CHANGED/);
  capability = latest;
  assert.deepEqual(await exportCatalog(notion, sources, { cache }), []);
});

test('candidate is activated only after a registry receipt and the same version is reused', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'brai-catalog-publish-'));
  try {
    const config = { output: join(directory, 'candidate.json'), receiptPath: join(directory, 'receipt.json'),
      repository: 'ghcr.io/example/catalog' };
    const first = await buildCatalog({ output: config.output, model, readRecords: () => records, embed });
    const publish = async () => `${config.repository}@sha256:${'1'.repeat(64)}`;
    let active;
    const install = async pack => { active = pack.revision; };
    await activatePublished(config, publish, install);
    const next = records.filter(entry => entry.id !== 'about');
    await buildCatalog({ output: config.output, model, readRecords: () => next, embed });
    await assert.rejects(activatePublished(config, async () => { throw new Error('offline'); }, install), /offline/);
    await assert.rejects(activatePublished(config, publish, async () => { throw new Error('unconfirmed'); }), /unconfirmed/);
    assert.equal(active, first.revision);
    assert.equal(JSON.parse(await readFile(config.receiptPath, 'utf8')).revision, first.revision);
    const receipt = await activatePublished(config, publish, install);
    assert.equal(receipt.revision, active);
    assert.equal((await activatePublished(config, () => assert.fail('already published'), install)).changed, false);
    const nextTarget = { ...config, installation: { target: 'fixture', scope: 'dev' } };
    assert.equal((await activatePublished(nextTarget, () => assert.fail('already published'), install)).changed, true);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
