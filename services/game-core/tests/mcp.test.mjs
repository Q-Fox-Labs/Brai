// ABOUTME: Проверяет схемы GameCore и настоящий MCP HTTP initialize/list/call lifecycle.
// ABOUTME: HTTP использует синтетический backend в памяти, без БД и пользовательских данных.
import test from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { readFileSync } from 'node:fs';
import { validate } from '../dist/contracts.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startMcp, toolInputs, toolNames } from '../dist/mcp.js';
import { createLoadGate } from '../dist/load.js';
import { GameCoreFault } from '../dist/domain.js';
import { assemble } from '../dist/planning.js';
import { fixture as planningFixture } from './planning-fixture.mjs';

const elementId = '00000000-0000-4000-8000-000000000001';
const moveId = '00000000-0000-4000-8000-000000000002';
const canonicalBatch = {
  elements: [{ id: elementId, kind: 'task', title: 'Синтетическая проверка' }],
  moves: [{ id: moveId, element_id: elementId, kind: 'action', purpose: 'confirm', title: 'Подтвердить план', instructions: 'Рассмотреть план', result_schema: { type: 'object' } },
    { element_id: elementId, previous_move_id: moveId, kind: 'operation', purpose: 'work', title: 'Продолжить', instructions: 'Выполнить следующий шаг', result_schema: { type: 'object' } }],
};

test('MCP публикует полный набор инструментов GameCore', () => {
  assert.deepEqual(toolNames, [
    'game_core_structure_create',
    'game_core_element_create',
    'game_core_element_revise',
    'game_core_element_reclassify',
    'game_core_move_create',
    'game_core_move_link',
    'game_core_element_activate',
    'game_core_graph_get',
    'game_core_timeline_get',
    'game_core_moves_available',
    'game_core_move_claim',
    'game_core_move_complete',
    'game_core_move_fail',
    'game_core_planning_packet',
    'game_core_planning_bind',
    'game_core_planning_build',
    'game_core_planning_apply',
    'game_core_planning_expand_repeat',
    'game_core_result_review_skip',
  ]);
  for (const name of toolNames) {
    const schema = toolInputs[name];
    assert.equal(schema.type, 'object');
    assert.equal(schema.additionalProperties, false);
    assert.equal(Object.hasOwn(schema.properties ?? {}, 'user_id'), false);
  }
});

test('NATS и MCP одинаково отличают запуск от отмены с отзывом', () => {
  const doc = JSON.parse(readFileSync(new URL('../schemas/messages.schema.json', import.meta.url), 'utf8'));
  const api = readFileSync(new URL('../asyncapi.yaml', import.meta.url), 'utf8');
  const ajv = new Ajv({strict:false});
  addFormats(ajv);
  const check = route => {
    const ref = api.split('brai.game-core.v1.' + route + ':')[1].split('#/definitions/')[1].split("'")[0];
    return ajv.compile({definitions:doc.definitions, $ref:'#/definitions/' + ref});
  };
  const user_id='fixture', element_id=elementId, revision_id=moveId;
  const element=check('query.element'), graph=check('query.graph');
  assert.ok(element({user_id,element_id}));
  assert.ok(!element({user_id}));
  assert.ok(!element({user_id,element_id,depth:1}));
  assert.ok(graph({user_id,response_encoding:'gzip-base64'}));
  assert.ok(!graph({user_id,response_encoding:'other'}));
  const command=check('command.activate');
  const tool=ajv.compile(toolInputs.game_core_element_activate);
  const feedback={id:moveId,content:'Остановить эту задачу',source:{}};
  for(const [allowed,forms] of [
    [true,[{},{cancel:false,revision_id},{cancel:true},{cancel:true,revision_id,feedback},
      {cancel:true,revision_id:'urn:uuid:'+revision_id,feedback:{...feedback,id:'urn:uuid:'+moveId,content:'🦊'.repeat(16000)}}]],
    [false,[{cancel:1},{cancel:'true'},{cancel:null},{cancelled:true},{feedback,revision_id},
      {feedback,cancel:true},{feedback,revision_id,cancel:false},
      {feedback:{...feedback,content:'  '},revision_id,cancel:true},
      {feedback:{...feedback,content:'🦊'.repeat(16001)},revision_id,cancel:true},
      {feedback:{...feedback,source:null},revision_id,cancel:true}]]
  ]) {
    for (const form of forms) {
      const input={user_id,element_id,...form};
      assert.equal(tool({element_id,...form}),allowed);
      assert.equal(command(input),allowed);
      assert.equal(validate('activate',input),allowed);
    }
  }
});

test('MCP требует JSON Schema результата для элементов и ходов', () => {
  assert.deepEqual(toolInputs.game_core_element_create.required, ['kind', 'title']);
  assert.deepEqual(toolInputs.game_core_move_create.required, ['element_id', 'kind', 'title', 'instructions', 'result_schema']);
  assert.equal(toolInputs.game_core_move_complete.required.includes('result'), true);
});

test('structure_create exposes standalone nested schemas and rejects the actual malformed batch', () => {
  const schema = toolInputs.game_core_structure_create;
  assert.equal(schema.properties.elements.items, toolInputs.game_core_element_create);
  assert.equal(schema.properties.moves.items, toolInputs.game_core_move_create);
  const ajv = new Ajv({ strict: false, allErrors: true }); addFormats(ajv);
  const validate = ajv.compile(schema);
  const malformed = { elements: [{ title: 'Синтетическая проверка' }],
    moves: [{ title: 'Подтвердить', executor_kind: 'human', stage: 'planning', description: 'Рассмотреть план' }] };
  assert.equal(validate(malformed), false);
  assert.ok(validate.errors.some(error => error.instancePath === '/elements/0' && error.keyword === 'required' && error.params.missingProperty === 'kind'));
  assert.equal(validate(canonicalBatch), true, 'new UUIDs can be referenced by later records in the same batch');
  for (const [list, field, value] of [['elements', 'kind', 'unknown'], ['moves', 'element_id', 'placeholder'], ['elements', 'owner_id', 'forged'], ['elements', 'user_id', 'forged'], ['moves', 'owner_id', 'forged'], ['moves', 'user_id', 'forged'], ['moves', 'executor_kind', 'human'], ['moves', 'stage', 'planning'], ['moves', 'status', 'succeeded'], ['moves', 'description', 'wrong field']]) {
    const invalid = structuredClone(canonicalBatch); invalid[list][0][field] = value;
    assert.equal(validate(invalid), false, `${list}.${field} is not a valid create field/value`);
  }
});

test('HTTP MCP инициализирует сессию, перечисляет и вызывает owner-bound инструменты', { timeout: 10_000 }, async () => {
  const owner = 'mcp-test-owner', calls = [], creates = [];
  const graph = { elements: [{ id: '00000000-0000-4000-8000-000000000001', title: 'Synthetic task' }], moves: [], attempts: [], resources: [] };
  const handlers = {
    async planningBind() {
      const f=planningFixture();
      f.criteria.requirements[0].quote='Несуществующая цитата';
      return assemble({files:f.files,baseline:f.criteria});
    },
    async structureCreate(args, context) {
      creates.push({ args, actorId: context.actorId });
      return { elements: [{ id: elementId }], moves: [{ id: moveId }] };
    },
    async graphGet(args, context) {
      calls.push({ args, actorId: context.actorId });
      if (args.root_id) throw new GameCoreFault('NOT_FOUND');
      return structuredClone(graph);
    },
  };
  const config = { mcpHost: '127.0.0.1', mcpPort: 0, mcpOwnerId: owner, mcpAllowedHosts: [], mcpAllowedOrigins: [] };
  const gate = createLoadGate(), runtime = await startMcp(config, handlers, gate);
  const url = new URL(runtime.url);
  config.mcpAllowedHosts.push(url.host); config.mcpAllowedOrigins.push(url.origin);
  const client = new Client({ name: 'game-core-http-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(url);
  try {
    await client.connect(transport, { timeout: 1000 });
    assert.equal(client.getServerVersion().name, 'brai-game-core');
    assert.ok(transport.sessionId, 'initialize creates a reusable HTTP session');
    const listed = (await client.listTools()).tools;
    assert.deepEqual(listed.map(tool => tool.name), [...toolNames]);
    const advertised = listed.find(tool => tool.name === 'game_core_structure_create').inputSchema;
    assert.deepEqual(advertised.properties.elements.items, toolInputs.game_core_element_create);
    assert.deepEqual(advertised.properties.moves.items, toolInputs.game_core_move_create);
    const created = await client.callTool({ name: 'game_core_structure_create', arguments: canonicalBatch });
    assert.notEqual(created.isError, true);
    assert.deepEqual(creates, [{ args: { ...canonicalBatch, user_id: owner }, actorId: owner }]);

    const result = await client.callTool({ name: 'game_core_graph_get', arguments: { depth: 1, user_id: 'forged-owner' } });
    assert.notEqual(result.isError, true);
    assert.deepEqual(result.structuredContent, graph);
    assert.deepEqual(calls[0], { args: { depth: 1, user_id: owner }, actorId: owner });

    const failure = await client.callTool({ name: 'game_core_graph_get', arguments: { root_id: graph.elements[0].id } });
    assert.equal(failure.isError, true);
    assert.equal(failure.structuredContent, undefined);
    assert.deepEqual(JSON.parse(failure.content[0].text), { code: 'NOT_FOUND', message: 'NOT_FOUND', retryable: false });

    const rejected = await client.callTool({name:'game_core_planning_bind',arguments:{attempt_id:moveId,baseline:{}}});
    assert.equal(rejected.isError,true);
    assert.deepEqual(JSON.parse(rejected.content[0].text),{code:'INVALID_ARGUMENT',message:'INVALID_ARGUMENT',retryable:false,
      diagnostic:{phase:'bind',reason:'Нет основания требования'}});

    const sessionId = transport.sessionId;
    await transport.terminateSession();
    const staleCall = await fetch(url, { method: 'POST', headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-session-id': sessionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'stale', method: 'tools/call', params: { name: 'game_core_structure_create', arguments: canonicalBatch } }) });
    assert.equal(staleCall.status, 404, 'unknown session is rejected before dispatch instead of creating an uninitialized session');
    assert.equal(creates.length, 1, 'stale mutation was never dispatched');
    const closed = await fetch(url, { headers: { accept: 'text/event-stream', 'mcp-session-id': sessionId } });
    assert.equal(closed.status, 404, 'DELETE removes the initialized session');
    await closed.body?.cancel();
  } finally {
    await client.close(); gate.stopAccepting(); await gate.drain(); await runtime.close();
  }
  assert.equal(runtime.http.listening, false);
});
