// ABOUTME: Проверяет локальную сборку, обновление, поиск и права справочной.
// ABOUTME: Модели и сеть подставляются через порты без работы с личными данными.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildCatalog } from './build.mjs';
import { audienceFor, catalogText, compileCatalog, createCatalog, publicCatalog, welcomeCatalog, validateCatalog } from './catalog.mjs';
import { exportActions, exportCatalog, notionClient } from './notion.mjs';
import { activatePublished, publishOCI } from './publisher.mjs';
import { callCapability } from './tooling.mjs';
import { createRefreshQueue, readNotionEvent } from './webhook.mjs';

const model = { modelId: 'test', revision: 'v1', profileId: 'test', dimensions: 2 };
const article = (id, kind, title, options = {}) => ({ id, kind, title, status: 'current', roles: ['user'],
  modes: ['personal'], channels: [], tools: [], requires: [], optional: [], related: [],
  text: { brief: title, detail: '', technical: '' }, ...options });
const records = [article('audio', 'component', 'Аудио'), article('audio.transcribe', 'capability', 'Распознать речь', {
  requires: ['audio'], related: ['audio'], tools: ['transcribe'], text: { brief: 'Текст из звука', detail: 'Обычное вложение.\n\nКонтейнер M4A допустим для длинной записи.',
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

test('planning actions are compact and stay separate from verified capabilities', async () => {
  const previous = await compileCatalog(records, { model, embed });
  const actions = [{ id: 987, title: 'Синхронизировать копии', section: 'Данные', detail: 'Нужны обе версии.' }];
  const pack = await compileCatalog(records, { model, previous, actions,
    embed: () => assert.fail('actions do not require vectors') });
  assert.notEqual(pack.revision, previous.revision);
  assert.deepEqual(pack.index, previous.index);
  assert.throws(() => validateCatalog({ ...pack, actions: [{ ...actions[0], detail: 'Подмена' }] }), /CATALOG_INDEX_INVALID/);
  const call = (name, args, access = personal, data = pack) => callCapability({ name, args, access, read: () => data });
  assert.equal((await call('capabilities_list', { kind: 'action' })).index, '[Данные]\n987 Синхронизировать копии');
  assert.equal((await call('capabilities_list', { kind: 'action' }, personal, previous)).index, '');
  assert.equal((await call('capabilities_list', { kind: 'action' }, { ...personal, mode: 'welcome' })).index, '[Данные]\n987 Синхронизировать копии');
  assert.deepEqual((await call('capabilities_read', { id: '987' })).entry, actions[0]);
  assert.deepEqual((await call('capabilities_read', { id: '987' }, { ...personal, role: undefined })).entry, actions[0]);
  assert.deepEqual((await call('capabilities_read', { id: '987' }, personal, publicCatalog(pack))).entry, actions[0]);
  assert.deepEqual(welcomeCatalog(pack).actions, actions);
  assert.deepEqual((await call('capabilities_search', { query: 'Синхронизировать' })).entries, []);
});

test('Notion action export keeps titles with empty bodies and verifies edited details before caching', async () => {
  const source = '00000000-0000-0000-0000-000000000001';
  const field = (type, value) => ({ type, [type]: value });
  const page = { id: '00000000-0000-0000-0000-000000000002', last_edited_time: 'initial', properties: {
    ID: field('number', 987), Действие: field('title', [{ plain_text: 'Синхронизировать копии' }]),
    Раздел: field('select', { name: 'Данные' }),
  } };
  let latest = page;
  let body = '# Синхронизировать копии';
  let reads = 0;
  let duringRead;
  const notion = { async *pages(id) { assert.equal(id, source); yield latest; },
    async markdown() { reads++; duringRead?.(); return body; } };
  const cache = new Map();
  const first = await exportActions(notion, source, { cache });
  assert.deepEqual(first.entries, [{ id: 987, title: 'Синхронизировать копии', section: 'Данные', detail: '' }]);
  assert.deepEqual(await exportActions(notion, source, { cache }), first);
  assert.equal(reads, 1);
  latest = { ...page, last_edited_time: 'new' };
  body = 'Результат и исключения. https://files.invalid/x?X-Amz-Signature=test';
  duringRead = () => { latest = { ...page, last_edited_time: 'conflicting update' }; };
  await assert.rejects(exportActions(notion, source, { cache }), /NOTION_PAGE_CHANGED/);
  assert.equal(cache.get(page.id).edited, 'initial');
  duringRead = undefined;
  assert.equal((await exportActions(notion, source, { cache })).entries[0].detail, 'Результат и исключения. [временная ссылка]');
});

test('all profiles can read descriptions even when they cannot run the scenario', async () => {
  const pack = await compileCatalog(records, { model, embed });
  const complete = createCatalog(pack, personal);
  assert.equal(complete.read({ id: 'meeting' }).available, true);
  for (const change of [{ tools: new Set() }, { components: new Set() }, { role: 'guest' }, { mode: 'welcome', role: undefined }]) {
    const reader = createCatalog(pack, { ...personal, ...change });
    assert.equal(reader.read({ id: 'audio.transcribe' }).available, false);
    assert.equal(reader.read({ id: 'meeting' }).available, false);
    assert.deepEqual(reader.read({ id: 'meeting' }).requires, ['audio.transcribe']);
    assert.equal(reader.read({ id: 'admin' }).title, 'Администрирование');
    assert.equal(reader.read({ id: 'future' }).status, 'idea');
    assert.equal(reader.read({ id: 'future' }).available, false);
    assert.deepEqual(reader.list().map(row => row.id), complete.list().map(row => row.id));
    assert.equal((await reader.search({ query: 'M4A' })).entries[0].available, false);
  }
  const options = { name: 'capabilities_read', read: () => pack, access: personal };
  await assert.rejects(callCapability({ ...options, args: { id: 'admin', role: 'admin' } }), /INVALID_ARGUMENT/);
});

test('minimum access affects execution only, including for technical references', async () => {
  const make = (id, kind, title, minimumAccess, facts = {}) => article(id, kind, title, {
    minimumAccess, ...audienceFor(minimumAccess), ...facts,
  });
  const entries = [
    make('public', 'article', 'Публичная статья', 'welcome'),
    make('guest', 'article', 'Личная гостевая статья', 'guest'),
    make('user', 'article', 'Пользовательская инструкция', 'user'),
    make('admin.note', 'article', 'Административная инструкция', 'admin'),
    make('owner.note', 'article', 'Настройка владельца', 'creator'),
    article('audio', 'component', 'Аудио'),
    make('audio.transcribe', 'capability', 'Распознавание', 'guest', {
      requires: ['audio'], related: ['audio.private'], text: { brief: 'Расшифровать', detail: 'Шаги.', technical: '' },
    }),
    make('audio.private', 'technical', 'Протокол аудио', 'creator', {
      related: ['audio.transcribe'],
      text: { brief: 'Протокол', detail: 'Схема.\n\nM4A-marker только здесь.', technical: '' },
    }),
  ];
  const pack = await compileCatalog(entries, { model, embed });
  const access = (role, mode = 'personal') => createCatalog(pack, { ...personal, mode, role }, async () => [0, 1]);
  const all = access('creator').list().map(row => row.id);
  for (const role of [undefined, 'guest', 'user', 'admin','creator']) {
    const reader = access(role, role ? 'personal' : 'welcome');
    assert.deepEqual(reader.list().map(row => row.id), all);
    assert.equal(reader.read({ id: 'audio.private' }).minimumAccess, undefined);
    assert.equal(reader.read({ id: 'audio.transcribe' }).minimumAccess, 'guest');
    assert.equal(reader.read({ id: 'audio.transcribe' }).available, Boolean(role));
    assert.deepEqual(reader.read({ id: 'audio.transcribe' }).related, ['audio.private']);
    assert.ok((await reader.search({ query: 'M4A-marker' })).entries.some(row => row.id === 'audio.private'));
  }
  const list = await callCapability({name:'capabilities_list',args:{kind:'capability'},read:()=>pack,
    access:{...personal,mode:'welcome',role:undefined}});
  assert.equal(list.entries[0].minimumAccess, 'guest');
  assert.equal(list.entries[0].available, false);
  const creator = access('creator');
  const result = await creator.search({ query: 'Поддерживаемые контейнеры' });
  assert.equal(result.entries[0].id, 'audio.private');
  assert.match(result.entries[0].excerpt, /M4A-marker/);
  assert.deepEqual(creator.read({ id: 'audio.transcribe' }).related, ['audio.private']);
  assert.equal(creator.read({ id: 'audio.private' }).text, 'Схема.\n\nM4A-marker только здесь.');
  assert.equal(creator.read({ id: 'audio.private', depth: 'technical' }).text, 'Схема.\n\nM4A-marker только здесь.');
  assert.match(JSON.stringify(publicCatalog(pack)), /M4A-marker/);
  assert.match(JSON.stringify(welcomeCatalog(pack)), /M4A-marker/);
  const invalid = entries.map(row => row.kind === 'technical' ? { ...row, roles: ['admin', 'creator'] } : row);
  await assert.rejects(compileCatalog(invalid, { model, embed }), /CATALOG_RECORD_INVALID/);
});

test('Notion rate limits retry the same request after the provider delay', async () => {
  const attempts = [];
  const waited = [];
  const notion = notionClient('test', async (url, input) => {
    attempts.push({ url, input });
    return attempts.length === 1
      ? Response.json({}, { status: 429, headers: { 'Retry-After': '2' } })
      : Response.json({ id: 'page' });
  }, delay => waited.push(delay));
  assert.deepEqual(await notion.page('page'), { id: 'page' });
  assert.deepEqual(attempts[1], attempts[0]);
  assert.deepEqual(waited, [2000]);
  const blocked = notionClient('test', async () => Response.json({
    additional_data: { rate_limit_reason: 'public_api_request_blocked' },
  }, { status: 429, headers: { 'Retry-After': '2' } }), () => assert.fail('do not retry an explicit denial'));
  await assert.rejects(blocked.page('page'), /NOTION_HTTP_429/);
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

test('Notion exports complete records without publication flags and rereads changed pages', async () => {
  const source = '00000000-0000-0000-0000-00000000000';
  const sources = Object.fromEntries(['component', 'capability', 'scenario', 'article', 'offer']
    .map((kind, index) => [kind, source + index]));
  const property = (type, value) => ({ type, [type]: value });
  const plain = text => [{ plain_text: text }];
  const id = (name, value) => ({ Название: property('title', plain(name)), ID: property('rich_text', plain(value)) });
  const owner = { id: 'component-page', properties: id('Аудио', 'audio') };
  const published = { id: 'capability-page', last_edited_time: 'first', properties: {
    ...id('Распознать речь', 'audio.transcribe'), Роли: property('multi_select', [{ name: 'Пользователь' }]),
    Режимы: property('multi_select', [{ name: 'Личный Hermes' }]), Статус: property('select', { name: 'Действует' }),
    'Компонент-владелец': property('relation', [{ id: owner.id }]), 'Дополнительные компоненты': property('relation', []),
  } };
  const draft = { id: 'new-page', properties: { ...published.properties, ID: property('rich_text', []) } };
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
  latest = { ...published, in_trash: true };
  await assert.rejects(exportCatalog(notion, sources, { cache, changed: new Set([published.id]) }), /NOTION_PAGE_CHANGED/);
  capability = latest;
  assert.deepEqual(await exportCatalog(notion, sources, { cache }), []);

  sources.technical = source + '5';
  const currentMarkdown = 'Перед началом подготовьте файл.\n\n## Подробно\n\nПришлите запись.'
    + '\n- Вложенная инструкция\n\t## Технические подробности {color="blue"}\n\tЗакрытый блок.\n\n\tЗакрытая строка.'
    + '\n\t## Подсказка\n\tПовторите при необходимости.'
    + '\n## Технические подробности {toggle="true"}\n\tЗакрытый маршрут.\n### Закрытый заголовок\nЗакрытая деталь.'
    + '\n## Проверка\nПроверь итог в чате.';
  const { Роли, Режимы, ...properties } = published.properties;
  capability = { ...published, properties: { ...properties,
    'Минимальный уровень доступа': property('select', { name: 'Администратор' }),
    Коротко: property('rich_text', plain('Распознать запись.')),
  } };
  const privateDoc = { id: 'document-page', properties: {
    ...id('Маршрут', 'audio.private'), Публикация: property('status', { name: 'Черновик' }),
    'В поставку': property('checkbox', false), Коротко: property('rich_text', plain('Порядок вызова.')),
    Возможности: property('relation', [{ id: capability.id }]),
  } };
  const upgraded = { async *pages(id) {
    if (id === sources.component) yield owner;
    if (id === sources.capability) yield capability;
    if (id === sources.technical) yield privateDoc;
  }, page(id) { return id === capability.id ? capability : privateDoc; },
  markdown(id) { return id === capability.id ? currentMarkdown : 'Проверка закрытого вызова.'; } };
  const migrated = await exportCatalog(upgraded, sources);
  assert.deepEqual(migrated.map(row => row.id), ['audio', 'audio.transcribe', 'audio.private']);
  assert.deepEqual(migrated[1].roles, ['admin', 'creator']);
  assert.equal(migrated[1].text.brief, 'Распознать запись.');
  assert.match(migrated[1].text.detail, /^Перед началом/);
  assert.match(migrated[1].text.detail, /Проверь итог/);
  assert.match(migrated[1].text.detail, /Повторите при необходимости/);
  assert.match(migrated[1].text.detail, /Закрытый блок/);
  assert.deepEqual(migrated[1].related, ['audio.private']);
  assert.deepEqual(migrated[2].roles, []);
  assert.deepEqual(migrated[2].related, ['audio.transcribe']);
  assert.deepEqual(migrated[1].channels, []);
  assert.deepEqual(migrated[1].tools, []);
  capability.properties.Статус = property('select', { name: 'Идея' });
  const idea = await compileCatalog(await exportCatalog(upgraded, sources), { model, embed });
  const creator = createCatalog(idea, { ...personal, role: 'creator' });
  assert.equal(creator.read({ id: 'audio.private' }).status, 'idea');
  assert.equal(creator.read({ id: 'audio.private', status: 'idea' }).text, 'Проверка закрытого вызова.');
  capability.properties['Минимальный уровень доступа'] = property('select', null);
  const unmarked = await exportCatalog(upgraded, sources);
  assert.equal(unmarked.length, 3);
  const reader = createCatalog(await compileCatalog(unmarked, {model,embed}), personal);
  assert.equal(reader.read({id:'audio.transcribe'}).minimumAccess, null);
  assert.equal(reader.read({id:'audio.transcribe'}).available, false);
});

test('Notion reads an unfiltered source and tolerates a missing indexing date', async () => {
  const calls = [];
  const notion = notionClient('token', async (url, init) => {
    calls.push({ path: new URL(url).pathname, method: init.method, body: init.body });
    if (url.endsWith('/query')) return Response.json({ results: [], has_more: false });
    return Response.json({ id: 'article', last_edited_time: 'first', properties: {} });
  });
  for await (const page of notion.pages('source')) assert.fail(`unexpected page ${page.id}`);
  await notion.markIndexed({ id: 'article', edited: 'first' }, '2026-11-30');
  assert.deepEqual(calls, [
    { path: '/v1/data_sources/source/query', method: 'POST', body: '{}' },
    { path: '/v1/pages/article', method: undefined, body: undefined },
  ]);
});

test('candidate is activated only after a registry receipt and the same version is reused', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'brai-catalog-publish-'));
  try {
    const config = { output: join(directory, 'candidate.json'), receiptPath: join(directory, 'receipt.json'),
      repository: 'ghcr.io/example/catalog' };
    const publishable = records.map(entry => ({ ...entry, text: { ...entry.text, technical: '' } }));
    const first = await buildCatalog({ output: config.output, model, readRecords: () => publishable, embed });
    const publish = async () => `${config.repository}@sha256:${'1'.repeat(64)}`;
    let active;
    const install = async pack => { active = pack.revision; };
    await activatePublished(config, publish, install);
    const next = publishable.filter(entry => entry.id !== 'about');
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
    await buildCatalog({ output: config.output, model, readRecords: () => records, embed });
    await assert.rejects(activatePublished(config, () => assert.fail('legacy technical text reached OCI publisher'), install),
      /CATALOG_PRIVATE_PUBLICATION_UNAVAILABLE/);
    const creatorDoc = article('audio.private', 'technical', 'Технический запуск', {
      ...audienceFor('creator'), minimumAccess: 'creator', related: ['audio.transcribe'],
      text: { brief: 'Протокол', detail: 'Документ для создателя.', technical: '' },
    });
    const privateCatalog = await buildCatalog({ output: config.output, model, readRecords: () => [...publishable, creatorDoc], embed });
    await assert.rejects(activatePublished(config, () => assert.fail('private bytes reached OCI publisher'), install),
      /CATALOG_PRIVATE_PUBLICATION_UNAVAILABLE/);
    await assert.rejects(publishOCI(await readFile(config.output), privateCatalog.revision, config.repository, directory),
      /CATALOG_PRIVATE_PUBLICATION_UNAVAILABLE/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('full publication rejects extra credentials or temporary signed links in old packages', async () => {
  const pack = await compileCatalog(records, { model, embed });
  assert.throws(() => publicCatalog({...pack, credential:'fixture'}), /CATALOG_UNEXPECTED_FIELD/);
  const prior = await compileCatalog(records, {model, embed, actions:[
    {id:1, title:'Таблица',section:'Файлы',detail:'https://files.invalid/table?X-Amz-Signature=fixture'}]});
  assert.throws(() => publicCatalog(prior), /CATALOG_REBUILD_REQUIRED/);
});

test('channel, role, status and expiry affect use but never prevent reading', async () => {
  const rows = records.map(row=>row.id==='audio.transcribe'
    ? {...row,minimumAccess:'admin',...audienceFor('admin'),channels:['web']} : row);
  const offer = article('sale','offer','Условия', {condition:'Архив', end:'2026-11-01'});
  const pack = await compileCatalog([...rows,offer],{model,embed});
  for(const [role,channel,ok] of [['user','web',false],['admin','telegram',false],['admin','web',true],['creator','web',true]]){
    const lookup=createCatalog(pack,{...personal,role,channel});
    const card=lookup.read({id:'audio.transcribe'});
    assert.equal(card.minimumAccess,'admin');
    assert.equal(card.available,ok);
    assert.equal(lookup.read({id:'sale'}).active,false);
    assert.equal((await lookup.search({query:'Условия'})).entries[0].active,false);
  }
});

test('legacy signed URLs never reach any reader, even across paragraphs or inside Markdown', async () => {
  const url='https://files.invalid/report(1).pdf?X-Amz-Signature=fake'+'x'.repeat(2000);
  assert.equal(catalogText('[документ]('+url+')'), '[документ]([временная ссылка])');
  const markdownUrl = String.raw`https://files.invalid/report\(1\).pdf?X-Amz-Signature=fake`;
  assert.equal(catalogText('[документ]('+markdownUrl+')'), '[документ]([временная ссылка])');
  const legacy = article('notice','article','Образец', {roles:['creator'],
    text:{brief:'Сведения '+markdownUrl,detail:'Подробности '+url,technical:''}});
  const pack=await compileCatalog([legacy],{model,embed,actions:[{id:1,title:'Получить',section:'Файлы',detail:url}]});
  assert.throws(()=> publicCatalog(pack),/CATALOG_REBUILD_REQUIRED/);
  const call=(name,args)=>callCapability({name,args,access:{...personal,role:'guest'},read:()=>pack});
  const single = await compileCatalog([{...legacy,text:{brief:markdownUrl,detail:'Описание',technical:''}}],{model,embed});
  assert.throws(()=>publicCatalog(single),/CATALOG_REBUILD_REQUIRED/);
  const result=await call('capabilities_read',{id:'notice',depth:'detail'});
  assert.match(result.entry.text,/Подробности/);
  const search=await call('capabilities_search',{query:'Подробности'});
  assert.equal(search.entries.length,1);
  for (const data of [result,search,await call('capabilities_read',{id:'1'}),welcomeCatalog(pack)]) {
    assert.doesNotMatch(JSON.stringify(data),/Signature|fake|xxxx/);
  }
});
