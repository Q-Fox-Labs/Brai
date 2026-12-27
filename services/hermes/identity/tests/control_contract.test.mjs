// ABOUTME: Сверяет машинные контракты identity control с реальными обработчиками.
// ABOUTME: Проверяет схемы, NATS subjects, ссылки и безопасные ошибки без внешних сервисов.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { Control, controlSubjects, respondControl, handlePrivateRpc } from '../control.mjs';

const root = new URL('../', import.meta.url);
const json = async path => JSON.parse(await readFile(new URL(path, root), 'utf8'));
const schema = await json('schemas/control.schema.json');
const storage = await json('schemas/storage.schema.json');
const auth = await json('../../auth/schemas/messages.schema.json');
const rpc = await json('control.openrpc.json');
const asyncapi = await readFile(new URL('asyncapi.yaml', root), 'utf8');
const ajv = new Ajv({ strict: false });
ajv.addSchema(auth); ajv.addSchema(schema); ajv.addSchema(storage);

test('AsyncAPI parses and declares exact subjects and valid references', () => {
  const api = yaml.load(asyncapi);
  assert.equal(api.asyncapi, '3.0.0');
  const actual = Object.values(api.channels).map(channel => channel.address).filter(Boolean).sort();
  assert.deepEqual(actual, Object.values(controlSubjects).sort());
  const visit = node => {
    if (!node || typeof node !== 'object') return;
    if (node.$ref) {
      const ref = node.$ref;
      let target;
      if (ref.startsWith('./schemas/control.schema.json#/definitions/')) target = schema.definitions[ref.split('/').at(-1)];
      else if (ref.startsWith('./schemas/storage.schema.json#/definitions/')) target = storage.definitions[ref.split('/').at(-1)];
      else if (ref.startsWith('#/')) target = ref.slice(2).split('/').reduce((value, key) => value?.[key], api);
      assert.notEqual(target, undefined, ref);
    }
    for (const value of Object.values(node)) visit(value);
  };
  visit(api);
  assert.equal(Object.keys(api.operations).length, Object.keys(controlSubjects).length);
});

test('admin schemas accept actual success and reject wrong fields', async () => {
  const headers = { cookie: 'a=b', origin: 'https://example.test' };
  const profile = { userId: 'u', profileId: 'p', status: 'active' };
  const control = new Control({ origin: headers.origin, cursorKey: 'x'.repeat(32),
    registry: async () => ({ version: 1, profiles: { '1001': profile } }),
    authCall: async op => op === 'session' ? { status: 200, body: { user: { role: 'admin', status: 'active' }, session: {} } } : { status: 200 },
    memoryRead: async () => ({ items: [{ id:'i',kind:'memory',text:'text',textTruncated:false,totalMemoryBytes:4,cubeId:'c',createdAt:null,profileId:'p' }], nextCursor: null }),
    chatRead: async ({ operation, source }) => operation.endsWith('list')
      ? { items:[{id:'c',title:'chat',updatedAt:'2026-01-01T00:00:00Z'}],nextCursor:null }
      : { messages:[{id:'1',role:'user',text:'text',createdAt:'2026-01-01T00:00:00Z',
        ...(source === 'telegram' ? {presentation:{mediaGroupId:'album',entities:[{type:'bold',offset:0,length:4}]}} : {})}],
        ...(source === 'telegram' ? {source} : {}), nextCursor:null } });
  const cases = [
    ['admin-memory-list', 'MemoryList', {headers,userId:'u'}],
    ['admin-chats-list', 'ChatsList', {headers,userId:'u'}],
    ['admin-chats-get', 'ChatsGet', {headers,userId:'u',chatId:'c'}],
    ['admin-chats-get', 'ChatsGet', {headers,userId:'u',chatId:'c',source:'telegram'}],
  ];
  for (const [operation, def, request] of cases) {
    const validateRequest = ajv.getSchema(schema.$id + '#/definitions/' + def + 'Request');
    const validateResponse = ajv.getSchema(schema.$id + '#/definitions/' + def + 'Response');
    assert.equal(validateRequest(request), true, JSON.stringify(validateRequest.errors));
    const reply = await control.invoke(operation, request);
    assert.equal(validateResponse(reply), true, JSON.stringify(validateResponse.errors));
    assert.equal(validateRequest({ ...request, ownerId:'spoof' }), false);
  }
});

test('service replies carry only permitted NATS errors', () => {
  const calls = [];
  const msg = { respond: data => calls.push(['ok', JSON.parse(data)]), respondError: (status, name) => calls.push([status, name]) };
  respondControl(msg, { status: 403, body: { error: 'FORBIDDEN' }, setCookies: [] });
  respondControl(msg, { status: 503, body: { error: 'SECRET_DETAIL' } });
  respondControl(msg, { status: 200, body: {}, setCookies: [] });
  assert.deepEqual(calls, [[403,'FORBIDDEN'], [503,'UNAVAILABLE'], ['ok',{status:200,body:{},setCookies:[]}]]);
});

test('OpenRPC inventory and references match private methods', async () => {
  assert.equal(rpc.openrpc, '1.3.2');
  assert.deepEqual(rpc.components.schemas.ActivePrincipal.properties.appliedGeneration,{type:'integer',minimum:0});
  assert.deepEqual(rpc.methods.map(item => item.name).sort(), [
    'identity.lifecycle-claim','identity.lifecycle-renew','identity.lifecycle-complete',
    'identity.get','identity.resolve','telegram.access','telegram.access-commit','telegram.accounts','telegram.avatar-photo','telegram.link','telegram.unlink','identity.link-redeem','identity.invite-redeem','identity.profile-ready','authorize','identity.revalidate','login.send','login.send-reply',
    'storage.delete','storage.files','storage.usage','permissions.bootstrap','tools.list','tools.call','voice.call','files.configuration','files.get','files.list','files.prepare','artifacts.publish','artifacts.fetch',
    'dialogues.topic-suggestion','updates.profile'
  ].sort());
  const visit = async (node, base, document) => {
    if (!node || typeof node !== 'object') return;
    if (node.$ref) {
      const [file, pointer] = node.$ref.split('#');
      const target = file ? await json(new URL(file, base).href) : document;
      const value = (pointer ?? '').split('/').slice(1).reduce((part, key) => part?.[key.replaceAll('~1','/').replaceAll('~0','~')], target);
      assert.notEqual(value, undefined, node.$ref);
    }
    for (const value of Object.values(node)) await visit(value, base, document);
  };
  await visit(rpc, new URL('control.openrpc.json', root), rpc);
  const method = rpc.methods.find(item => item.name === 'identity.resolve');
  assert.equal(method.result.schema.$ref, '../../auth/schemas/messages.schema.json#/definitions/TelegramResolveResponse');
  const reply = await handlePrivateRpc({ control:{}, authCall:async()=>({user:null}), registry:async()=>({}) }, {jsonrpc:'2.0',id:'r',method:'identity.resolve',params:{telegramId:'42'}});
  assert.deepEqual(reply.result, { user:null });
  const sent = [];
  const login = await handlePrivateRpc({ control:{sendLogin:async params => {sent.push(params); return {status:'sent'};}},
    authCall:async()=>({}), registry:async()=>({}) }, {jsonrpc:'2.0',id:'login',method:'login.send-reply',
    params:{uid:1001,telegramId:'42',privateChat:true,requestId:'r',threadId:7,messageId:'55'}});
  assert.deepEqual(login.result, {status:'sent'});
  assert.equal(sent[0].messageId, '55');
});

test('avatar photo port keeps personal bindings distinct and rechecks access after download', async () => {
  const profile = { userId:'u', profileId:'p', status:'active' };
  const own = { id:'u', profileId:'p', role:'user', generation:3, status:'active' };
  const foreign = { ...own, id:'other' };
  const users = new Map([['123', own], ['456', own], ['789', foreign]]);
  const received = [];
  let unlink = false;
  const runtime = {
    registry: async () => ({version:1,profiles:{'1001':profile}}),
    authCall: async (method, {telegramId}) => {
      assert.equal(method, 'telegram-resolve');
      return {user:users.get(telegramId)};
    },
    control: { avatarPhoto: async (id, offset) => {
      received.push([id,offset]);
      if (unlink) users.delete(id);
      return {nextOffset:null,jpeg:null};
    } },
  };
  const photo = telegramId => handlePrivateRpc(runtime, {jsonrpc:'2.0',id:'r',
    method:'telegram.avatar-photo',params:{uid:1001,telegramId,offset:0}});
  for (const telegramId of ['123','456']) assert.deepEqual((await photo(telegramId)).result, {nextOffset:null,jpeg:null});
  assert.ok((await photo('789')).error);
  assert.deepEqual(received, [['123',0],['456',0]]);
  unlink = true;
  assert.ok((await photo('456')).error);
  assert.deepEqual(received.at(-1), ['456',0]);
});

test('artifact descriptor response validates the single shared schema', async () => {
  const request = { headers: { cookie: 'a=b', origin: 'https://example.test' }, userId: 'u',
    artifactId: '9b8d327b-8c3e-47ca-89e1-fd8126757bd1' };
  const c = new Control({ origin: request.headers.origin, cursorKey: 'x'.repeat(32),
    registry: async () => ({ version: 1, profiles: { '1001': { userId: 'u', status: 'active' } } }),
    authCall: async op => op === 'session' ? { status: 200, body: { user: { role: 'admin', status: 'active' }, session: {} } } : { status: 200 },
    artifactsCall: async ({ id }) => ({ artifactId:id, filename:'file', mimeType:'text/plain', sizeBytes:67108864, sha256:'a'.repeat(64) }) });
  const req = ajv.getSchema(schema.$id + '#/definitions/ArtifactsDownloadRequest');
  const res = ajv.getSchema(schema.$id + '#/definitions/ArtifactsDownloadResponse');
  assert.equal(req(request), true, JSON.stringify(req.errors));
  const result = await c.invoke('admin-artifacts-download', request);
  assert.equal(res(result), true, JSON.stringify(res.errors));
  result.body.internalUrl = 'http://private/files/x';
  assert.equal(res(result), false);
});

test('reserved archive target is valid only in existing administrative request schemas', () => {
  for (const [name, extra] of [
    ['MemoryList', {}], ['MemoryGet', { memoryId: 'm' }],
    ['ChatsList', {}], ['ChatsGet', { chatId: 'c' }],
    ['ArtifactsList', {}], ['ArtifactsGet', { artifactId: 'a' }], ['ArtifactsDownload', { artifactId: 'a' }],
  ]) {
    const validate = ajv.getSchema(schema.$id + '#/definitions/' + name + 'Request');
    assert.equal(validate({ headers: { cookie: 'a=b', origin: 'https://example.test' }, userId: '__quarantine__', ...extra }), true,
      JSON.stringify(validate.errors));
    assert.equal(validate({ headers: { cookie: 'a=b', origin: 'https://example.test' }, userId: '__quarantine__', ...extra, home: '/etc' }), false);
  }
});

test('memory-get chunk validates shared schema and never exposes record inline', async () => {
  const headers = { cookie:'a=b', origin:'https://example.test' };
  const c = new Control({ origin:headers.origin, cursorKey:'x'.repeat(32),
    registry:async()=>({version:1,profiles:{'1001':{userId:'u',profileId:'p',memoryEpoch:'e',status:'active'}}}),
    authCall:async op=>op==='session'?{status:200,body:{user:{id:'admin',role:'admin',status:'active'},session:{}}}:{status:200},
    memoryRead:async()=>({id:'m',profileId:'p',memory:'sensitive'}) });
  const result = await c.invoke('admin-memory-get',{headers,userId:'u',memoryId:'m'});
  const validate = ajv.getSchema(schema.$id+'#/definitions/MemoryGetResponse');
  assert.equal(validate(result),true,JSON.stringify(validate.errors));
  assert.equal(Object.hasOwn(result.body,'memory'),false);
  assert.equal(result.body.userId,'u');
});

test('actual memory gateway list matches schema and rejects malformed preview metadata', () => {
  const program = `
import json
from services.hermes.identity.memory_gateway import Boundary
from services.hermes.identity.tests.test_memory_boundary_contract import FakeClient, PROFILE_A, row

record = row('long')
record['memory'] = 'Я' * 1100
FakeClient.rows_by_cube = {'main': [record]}
gateway = Boundary('/unused', 'http://127.0.0.1:1', authorize=lambda *_: True,
    cursor_key=b'synthetic-cursor-key-that-is-long-enough', admin_uid=0,
    registry_loader=lambda _: {21001: dict(PROFILE_A)}, clients=FakeClient)
print(json.dumps(gateway.admin(0, '/admin/list', {'userId':'user-a'}), ensure_ascii=False))
`;
  const child = spawnSync(process.env.PYTHON || 'python3', ['-B', '-c', program], {
    encoding: 'utf8', timeout: 10000, cwd: fileURLToPath(new URL('../../../', root)),
    env: { ...process.env, BRAI_MEMORY_GATEWAY_TMP: '/tmp' },
  });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
  const body = JSON.parse(child.stdout);
  const validate = ajv.getSchema(schema.$id + '#/definitions/MemoryListResponse');
  const envelope = { status: 200, body, setCookies: [] };
  assert.equal(validate(envelope), true, JSON.stringify(validate.errors));
  assert.equal(body.items[0].textTruncated, true);
  assert.equal(body.items[0].totalMemoryBytes, 2200);
  assert.ok(Buffer.byteLength(body.items[0].text) <= 2048);
  for (const mutate of [
    item => { delete item.textTruncated; },
    item => { delete item.totalMemoryBytes; },
    item => { item.textTruncated = 'true'; },
    item => { item.totalMemoryBytes = -1; },
    item => { item.totalMemoryBytes = 2.5; },
  ]) {
    const invalid = structuredClone(envelope);
    mutate(invalid.body.items[0]);
    assert.equal(validate(invalid), false);
  }
});

test('broker read-only FD metadata schema excludes filesystem and storage access', async () => {
  const broker = await json('broker.openrpc.json');
  const trusted = await json('../trusted.openrpc.json');
  const method = broker.methods.find(item => item.name === 'ingress.open-artifact');
  assert.equal(method.result.schema.$ref, '#/components/schemas/ArtifactReadResult');
  assert.deepEqual(method['x-transport'], {ancillary:'SCM_RIGHTS', descriptorCount:1, access:'O_RDONLY', singleRequestOnly:true});
  const definition = structuredClone(broker.components.schemas.ArtifactReadResult);
  definition.properties.artifactId = trusted.components.schemas.Uuid;
  const validator = new Ajv({strict:false});
  addFormats(validator);
  const validate = validator.compile(definition);
  const result = {artifactId:'6aad00bf-f419-4dda-a61c-7cab79c8c9b0',filename:'voice.ogg',
    mimeType:'audio/ogg',sizeBytes:42,sha256:'a'.repeat(64)};
  assert.equal(validate(result), true, JSON.stringify(validate.errors));
  for (const key of ['localPath','ownerId','internalUrl','credentials','fd']) {
    assert.equal(validate({...result,[key]:'private'}), false, key);
  }
  for (const sizeBytes of [-1,67108865,'42']) assert.equal(validate({...result,sizeBytes}), false);
  assert.equal(validate({...result,sha256:'invalid'}), false);
  assert.equal(validate({...result,artifactId:'invalid'}), false);
});

test('Local AI failure categories remain available through the private RPC contract', async () => {
  const source = await json('../../local-ai/schemas/messages.schema.json');
  const validate = ajv.compile(rpc.components.schemas.FailureDiagnostic);
  for (const code of source.definitions.ServiceErrorCode.enum) {
    const reply = await handlePrivateRpc({control:{invokeTool:async()=>{
      throw Object.assign(new Error('private payload'),{code});
    }}},{jsonrpc:'2.0',id:'stt',method:'tools.call',params:{uid:1001,name:'local_ai_invoke_transcribe',args:{}}});
    assert.equal(reply.error.data.reason,code);
    assert.ok(validate(reply.error.data),JSON.stringify(validate.errors));
  }
  assert.equal(validate({reason:'SECRET_VALUE',stage:'control'}),false);
  assert.equal(validate({reason:'INTERNAL',stage:'control',audio:'private'}),false);
});
