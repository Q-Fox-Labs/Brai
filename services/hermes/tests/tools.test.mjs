// ABOUTME: Проверяет owner boundary, подтверждения Telegram и реальные MCP/RPC транспорты Hermes.
// ABOUTME: Не требует учётных данных, работающего брокера или пользовательских файлов.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { compileInput, natsTools } from '../catalog.mjs';
import { validateConfig } from '../config.mjs';
import { createBraiTools, connectMcpEndpoint, connectPorts, startBraiTools, unwrap, fault } from '../runtime.mjs';
import { createHumanActions } from '../human-actions.mjs';
import { createTrustedDispatcher, serveTrusted } from '../trusted.mjs';
import { serveTools } from '../tools.mjs';
import { synthesizeFile } from '../voice.mjs';
import { startNode } from './cli-process.mjs';

const owner = 'trusted-owner';
const ids = Array.from({ length: 8 }, (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`);
const schema = properties => ({ type: 'object', additionalProperties: false, properties });
const tools = {
  gameCore: [
    { name: 'game_core_graph_get', inputSchema: schema({}) },
    { name: 'game_core_move_claim', inputSchema: { ...schema({ move_id: { type: 'string' }, idempotency_key: { type: 'string' }, executor_kind: { enum: ['agent', 'human', 'system'] }, executor_id: { type: 'string' }, input_resource_ids: { type: 'array' } }), required: ['move_id', 'idempotency_key', 'executor_kind', 'input_resource_ids'] } },
    { name: 'game_core_move_complete', inputSchema: schema({ attempt_id: { type: 'string' }, result: { type: 'object' } }) },
    { name: 'game_core_move_fail', inputSchema: schema({ attempt_id: { type: 'string' }, error_code: { type: 'string' } }) },
    { name: 'game_core_element_reclassify', description: 'reclassify', inputSchema: schema({ element_id: { type: 'string' }, expected_revision_id: { type: 'string' }, target_kind: { enum: ['task', 'goal', 'quest'] }, idempotency_key: { type: 'string' }, reason: { type: 'string' } }) },
    { name: 'game_core_planning_expand_repeat', description: 'expand', inputSchema: schema({ move_id: { type: 'string' }, revision_id: { type: 'string' }, resource_id: { type: 'string' }, items: { type: 'array' }, idempotency_key: { type: 'string' } }) },
  ],
  publisher: [{ name: 'publish_file', inputSchema: schema({ path: { type: 'string' }, requestId: { type: 'string' } }) }, { name: 'fetch_file', inputSchema: schema({ artifactId: { type: 'string' } }) }],
  history: [{ name: 'history_search', inputSchema: schema({}) }, { name: 'history_append', inputSchema: schema({}) }, { name: 'history_categories_list', inputSchema: schema({}) }],
  transcription: [{ name: 'transcription_request_submit', inputSchema: schema({ requestId: { type: 'string' }, artifactId: { type: 'string' } }) }],
};
function fixture(overrides = {}) {
  const calls = [], graph = { elements: [{ id: ids[0], revision: ids[1] }], moves: [{ id: ids[2], kind: 'action', targetId: ids[0], attemptId: ids[3], executor: 'human', status: 'claimed', title: 'Подтвердить', input: [] }], attempts: [{ id: ids[3], moveId: ids[2], status: 'running' }], revisions: [{ owner_id: owner }] };
  const ports = {
    list: async endpoint => tools[endpoint],
    mcp: async (endpoint, name, args) => { calls.push({ endpoint, name, args }); if (name === 'game_core_graph_get') return graph; return { artifactId: ids[4], localPath: `/results/${ids[4]}/report.txt` }; },
    request: async (subject, payload) => { calls.push({ subject, payload }); return { userId: owner }; },
    publish: async (subject, payload) => { calls.push({ subject, payload }); },
    close: async () => {}, ...overrides,
  };
  return { calls, graph, ports };
}
const config = { ownerId: owner, nats: { servers: ['nats://internal:4222'] }, gameCore: { url: 'http://game-core:8080/mcp', ownerId: owner }, history: { url: 'http://history:8080/mcp' }, transcription: { url: 'http://transcription:8080/mcp', token: 'private' }, publisher: { configPath: '/private/publisher.json' } };

test('доверенный owner обязателен; адреса и bearer не принимают URL credentials', () => {
  assert.equal(validateConfig(config, owner), config);
  for (const value of [{ ...config, ownerId: 'other' }, { ...config, gameCore: { ...config.gameCore, ownerId: 'other' } }, { ...config, transcription: { url: 'http://user:secret@host/mcp' } }]) assert.throws(() => validateConfig(value, owner), /INVALID_HERMES_CONFIG/);
});

test('Timer v2 сохраняет owner, исходные commandId и timestamps; PubAck не считается исполнением', async () => {
  const { ports, calls } = fixture(), runtime = await createBraiTools(config, ports);
  const args = { commandId: ids[0], timerId: ids[1], startedAt: '2026-10-19T12:00:00.000Z' };
  assert.deepEqual(await runtime.call('timer_start', args), { commandId: ids[0], status: 'stored', outcome: 'unknown', nextTool: 'timer_command_get' });
  assert.deepEqual(calls[0], { subject: 'brai.timer.v2.command.start', payload: { ...args, userId: owner } });
  await assert.rejects(runtime.call('timer_start', { ...args, userId: 'other' }), /INVALID_ARGUMENT/);
  await assert.rejects(runtime.call('timer_start', { ...args, startedAt: '2026-10-19T12:00:00Z' }), /INVALID_ARGUMENT/);
  await assert.rejects(runtime.call('nats_request', { subject: 'anything' }), /INVALID_ARGUMENT/);
});

test('потеря PubAck или LocalAI ответа даёт неизвестный исход без повтора', async () => {
  let publishes = 0, requests = 0;
  const { ports } = fixture({ publish: async () => { publishes++; throw fault('TIMEOUT'); }, request: async () => { requests++; throw fault('TIMEOUT'); } });
  const runtime = await createBraiTools(config, ports);
  await assert.rejects(runtime.call('timer_start', { commandId: ids[0], expectedVersion: 0 }), error => error.code === 'OUTCOME_UNKNOWN' && error.requestId === ids[0]);
  await assert.rejects(runtime.call('local_ai_models_load', { modelId: 'model', revision: 'revision', profileId: 'profile', deadlineAt: '2026-10-19T13:00:00Z' }), /OUTCOME_UNKNOWN/);
  assert.equal(publishes, 1); assert.equal(requests, 1);
});

test('личный STT доступен в настоящем каталоге и передаёт Local AI только доверенного owner', async () => {
  const args = { requestId: ids[0], operationId: ids[1], model: { modelId: 'gigaam-v3-e2e-ctc', revision: 'pinned', profileId: 'gigaam_pytorch' },
    audioArtifactId: ids[4], deadlineAt: new Date(Date.now() + 900_000).toISOString() };
  const result = { requestId: args.requestId, operationId: args.operationId, model: args.model,
    text: 'Контрольное голосовое.', segments: null, durationMs: 12 };
  let requested = 0;
  const { ports } = fixture({ request: async (subject, payload, signal, timeout) => {
    requested++;
    assert.equal(subject, 'brai.local_ai.v1.invoke.transcribe');
    assert.deepEqual(payload, { ...args, ownerId: owner });
    assert.equal(payload.deadlineAt, args.deadlineAt);
    assert.ok(timeout > 300_000 && timeout <= 900_000);
    return result;
  } });
  const runtime = await createBraiTools({ ...config, longRequestTimeoutMs: 300_000 }, ports);
  assert.ok(runtime.tools.some(tool => tool.name === 'local_ai_invoke_transcribe'));
  assert.deepEqual(await runtime.call('local_ai_invoke_transcribe', args), result);
  await assert.rejects(runtime.call('local_ai_invoke_transcribe', { ...args, ownerId: 'foreign' }), /INVALID_ARGUMENT/);
  await assert.rejects(runtime.call('local_ai_invoke_transcribe', { ...args, audioArtifactId: '/tmp/local.ogg' }), /INVALID_ARGUMENT/);
  assert.equal(requested, 1);
});

test('потерянный ответ личного STT не запускает повтор распознавания', async () => {
  let requests = 0;
  const { ports } = fixture({ request: async () => { requests++; throw fault('TIMEOUT'); } });
  const runtime = await createBraiTools(config, ports);
  await assert.rejects(runtime.call('local_ai_invoke_transcribe', { requestId: ids[0], operationId: ids[1],
    model: { modelId: 'gigaam-v3-e2e-ctc', revision: 'pinned', profileId: 'gigaam_pytorch' },
    audioArtifactId: ids[4], deadlineAt: '2026-11-07T12:00:00.000Z' }),
    error => error.code === 'OUTCOME_UNKNOWN' && error.requestId === ids[0]);
  assert.equal(requests, 1);
});

test('History читает user scope, не выставляет административные MCP операции', async () => {
  const { ports, calls } = fixture({ request: async (subject, payload) => { calls.push({ subject, payload }); return { items: [], next_cursor: null }; } });
  const runtime = await createBraiTools(config, ports);
  assert.equal(runtime.tools.some(tool => ['history_search', 'history_append'].includes(tool.name)), false);
  await runtime.call('history_list', { filters: { object_id: 'example' } });
  assert.equal(calls[0].payload.user_id, owner);
  await assert.rejects(runtime.call('history_list', { filters: { scope_id: 'other' } }), /INVALID_ARGUMENT/);
});

test('Hermes owner catalog exposes only the reclassify and repeat expansion MCP contracts', async () => {
  const { ports, calls } = fixture(), runtime = await createBraiTools(config, ports);
  assert.deepEqual(runtime.tools.filter(tool => tool.name.includes('reclassify') || tool.name.includes('expand_repeat')).map(tool => tool.name).sort(), ['game_core_element_reclassify', 'game_core_planning_expand_repeat']);
  await runtime.call('game_core_element_reclassify', { element_id: ids[0], expected_revision_id: ids[1], target_kind: 'quest', idempotency_key: 'classify-1', reason: 'Contains multiple independently accepted goals.' });
  await runtime.call('game_core_planning_expand_repeat', { move_id: ids[2], revision_id: ids[1], resource_id: ids[3], items: [{ id: ids[4], label: 'First' }], idempotency_key: 'repeat-1' });
  assert.deepEqual(calls.slice(-2).map(call => call.name), ['game_core_element_reclassify', 'game_core_planning_expand_repeat']);
  await assert.rejects(runtime.call('game_core_element_reclassify', { element_id: ids[0], expected_revision_id: ids[1], target_kind: 'level', idempotency_key: 'bad', reason: 'bad' }), /INVALID_ARGUMENT/);
});

test('reclassify and repeat expansion preserve unknown mutation outcome without automatic retry', async () => {
  let calls = 0;
  const { ports } = fixture({ mcp: async () => { calls++; throw fault('TIMEOUT'); } });
  const runtime = await createBraiTools(config, ports);
  await assert.rejects(runtime.call('game_core_planning_expand_repeat', { move_id: ids[2], revision_id: ids[1], resource_id: ids[3],
    items: [{ id: ids[4], label: 'First' }], idempotency_key: 'repeat-1' }), /OUTCOME_UNKNOWN/);
  assert.equal(calls, 1);
});

test('модель не может claim/complete человеческую попытку; файлы проходят через publisher MCP', async () => {
  const { ports, calls } = fixture(), runtime = await createBraiTools(config, ports);
  await assert.rejects(runtime.call('game_core_move_claim', { move_id: ids[2], executor_kind: 'human', idempotency_key: 'key', input_resource_ids: [] }), /INVALID_ARGUMENT|FORBIDDEN/);
  await assert.rejects(runtime.call('game_core_move_complete', { attempt_id: ids[3], result: { resources: [] } }), /FORBIDDEN/);
  assert.equal(calls.some(call => call.name === 'game_core_move_complete'), false);
  const instruction = await runtime.call('game_core_request_human_action', { moveId: ids[2] });
  assert.equal(instruction.nextTool, 'brai_telegram_request_confirmation');
  assert.equal(instruction.revisionId, ids[1]);
  await runtime.call('fetch_file', { artifactId: ids[4] });
  assert.equal(calls.at(-1).endpoint, 'publisher');
  assert.equal(runtime.tools.some(tool => tool.name === 'actions.complete'), false);
});

test('owner mismatch в ответе и oversized arguments отклоняются', async () => {
  const { ports, graph } = fixture(), runtime = await createBraiTools(config, ports);
  graph.revisions[0].owner_id = 'other';
  await assert.rejects(runtime.call('game_core_request_human_action', { moveId: ids[2] }), /OWNER_MISMATCH/);
  await assert.rejects(runtime.call('fetch_file', { artifactId: 'x'.repeat(70_000) }), /REQUEST_TOO_LARGE/);
});

test('trusted prepare привязывает human attempt; stale revision и чужая attempt отвергаются', async () => {
  const { ports, graph, calls } = fixture();
  ports.mcp = async (endpoint, name, args) => {
    calls.push({ endpoint, name, args });
    if (name === 'game_core_graph_get') return graph;
    if (name === 'game_core_move_claim') return { attempt: { id: ids[3], executor_kind: 'human', status: 'running' } };
    return { attempt: { id: ids[3], status: 'succeeded' } };
  };
  const human = createHumanActions(await createBraiTools(config, ports));
  const prepared = await human.prepare({ moveId: ids[2], revisionId: ids[1], idempotencyKey: 'callback-1', inputResourceIds: [] });
  assert.equal(prepared.attemptId, ids[3]);
  assert.equal(calls.at(-1).args.idempotency_key, 'telegram:callback-1');
  const recovery = await human.prepare({ moveId: ids[2], revisionId: ids[5], idempotencyKey: 'callback-1', inputResourceIds: [] });
  assert.equal(recovery.attemptId, ids[3]); assert.equal(recovery.revisionId, ids[5]); assert.equal(recovery.currentRevisionId, ids[1]);
  const params = { moveId: ids[2], attemptId: ids[3], revisionId: ids[1], stage: 'planning', decision: 'approved' };
  await assert.rejects(human.complete({ ...params, revisionId: ids[5] }), /STALE_ACTION/);
  await assert.rejects(human.complete({ ...params, attemptId: ids[5] }), /STALE_ACTION/);
  await human.complete(params);
  assert.deepEqual(calls.at(-1).args.result.resources[0].metadata, { element_id: ids[0], revision_id: ids[1], stage: 'planning', outcome: 'approved' });
  graph.attempts[0].status = 'succeeded';
  await assert.rejects(human.complete(params), /STALE_ACTION/);
});

test('старый артефакт после замечаний не получает повторную кнопку без явного признака принятия', async () => {
  const { ports, graph, calls } = fixture();
  graph.elements[0].fields = { result_types: ['Артефакт'] };
  graph.revisions = [{ id: ids[1], owner_id: owner, created_by_attempt_id: ids[6] }];
  graph.moves = [
    { id: ids[2], kind: 'action', targetId: ids[0], previousId: ids[4], status: 'planned', purpose: 'review',
      fields: { planning: { decision: 'final', output_contracts: [{ key: ids[3] }] } } },
    { id: ids[4], kind: 'operation', targetId: ids[0], previousId: ids[5], status: 'succeeded', purpose: 'work', fields: {} },
    { id: ids[5], kind: 'action', targetId: ids[0], status: 'succeeded', purpose: 'review', fields: { planning: { decision: 'final' } } },
  ];
  graph.attempts = [
    { id: ids[6], result: { planning: {} } },
    { id: ids[7], moveId: ids[5], status: 'succeeded' },
  ];
  graph.resources = [{ attemptId: ids[7], metadata: { stage: 'review', outcome: 'changes', revision_id: ids[1] } }];
  ports.mcp = async (endpoint, name, args) => {
    calls.push({ endpoint, name, args });
    if (name === 'game_core_graph_get') return graph;
    if (name === 'game_core_move_claim') return { attempt: { id: ids[3], executor_kind: 'human', status: 'running' } };
    throw new Error('unexpected call');
  };
  const runtime = await createBraiTools(config, ports), human = createHumanActions(runtime);
  const step = await runtime.call('game_core_request_human_action', { moveId: ids[2] });
  assert.equal(step.nextTool, 'game_core_result_review_skip');
  await assert.rejects(human.prepare({ moveId: ids[2], revisionId: ids[1], idempotencyKey: 'review', inputResourceIds: [] }), /LEGACY_RESULT_REVIEW_CHECK/);
  assert.equal(calls.some(call => call.name === 'game_core_move_claim'), false);
  graph.moves[0].previousId = null;
  assert.equal((await runtime.call('game_core_request_human_action', { moveId: ids[2] })).nextTool, 'game_core_result_review_skip');
  graph.attempts[0].result.planning.approval_required = true;
  assert.equal((await runtime.call('game_core_request_human_action', { moveId: ids[2] })).nextTool, 'brai_telegram_request_confirmation');
  assert.equal((await human.prepare({ moveId: ids[2], revisionId: ids[1], idempotencyKey: 'review', inputResourceIds: [] })).status, 'running');
});

test('integrated decision-only Actions derive canonical stage and write review/changes', async () => {
  const document = JSON.parse(await readFile(new URL('../trusted.openrpc.json', import.meta.url), 'utf8'));
  const validateAction = compileInput({ $ref: '#/components/schemas/Action', components: document.components });
  for (const [decision, stage, positive] of [['confirm', 'planning', 'approved'], ['final', 'final', 'success']]) {
    const { ports, graph, calls } = fixture();
    graph.moves[0].fields = { planning: { decision, revision_id: ids[1], output_contracts: [{ key: ids[6] }] } };
    ports.mcp = async (endpoint, name, args) => {
      calls.push({ endpoint, name, args });
      if (name === 'game_core_graph_get') return graph;
      if (name === 'game_core_move_claim') return { attempt: { id: ids[3], executor_kind: 'human', status: 'running' } };
      // Same accepted pairs as current game-core; no database or model involved.
      const metadata = args.result.resources[0].metadata;
      assert.ok(metadata.stage === stage && metadata.outcome === positive || metadata.stage === 'review' && metadata.outcome === 'changes');
      return { attempt: { id: ids[3], status: 'succeeded' } };
    };
    const human = createHumanActions(await createBraiTools(config, ports));
    const prepared = await human.prepare({ moveId: ids[2], revisionId: ids[1], idempotencyKey: 'decision', inputResourceIds: [] });
    assert.equal(prepared.confirmationStage, stage);
    assert.equal(validateAction(prepared), true);
    const args = { moveId: ids[2], revisionId: ids[1], attemptId: ids[3], stage: stage === 'final' ? 'planning' : 'final' };
    await human.complete({ ...args, decision: positive });
    assert.equal(calls.at(-1).args.result.resources[0].metadata.stage, stage);
    await human.complete({ ...args, decision: 'changes', comment: 'Исправить итог' });
    assert.equal(calls.at(-1).args.result.resources[0].metadata.stage, 'review');
    assert.equal(calls.at(-1).args.result.resources[0].content, 'Исправить итог');
    const count = calls.filter(call => call.name === 'game_core_move_complete').length;
    await assert.rejects(human.complete({ ...args, decision: positive === 'approved' ? 'success' : 'approved' }), /INVALID_ARGUMENT/);
    assert.equal(calls.filter(call => call.name === 'game_core_move_complete').length, count);
    assert.equal(validateAction({ ...prepared, confirmationStage: 'review' }), false);
  }
});

test('practical human output Actions claim only through native owner path; decision-only plan is rejected', async () => {
  for (const [decision, count] of [[null, 1], ['final', 1], ['confirm', 2]]) {
    const { ports, graph, calls } = fixture();
    graph.moves[0].status = 'planned';
    graph.moves[0].fields = { planning: { decision, output_contracts: Array.from({ length: count }, (_, index) => ({ key: ids[6 + index] })) } };
    ports.mcp = async (endpoint, name, args) => {
      calls.push({ endpoint, name, args });
      if (name === 'game_core_graph_get') return graph;
      if (name === 'game_core_move_claim') return { attempt: { id: ids[3], executor_kind: 'human', status: 'running' } };
      return { status: 'failed' };
    };
    const runtime = await createBraiTools(config, ports), human = createHumanActions(runtime);
    const args = { moveId: ids[2], revisionId: ids[1], idempotencyKey: 'same-key', inputResourceIds: [] };
    assert.equal((await human.read({ moveId: ids[2] })).confirmationStage, decision === 'final' ? 'final' : null);
    if (decision === 'confirm') {
      await assert.rejects(human.prepare(args), /HUMAN_OUTPUT_REQUIRED/);
      assert.equal(calls.filter(call => call.name === 'game_core_move_claim').length, 0);
      const dispatch = createTrustedDispatcher(runtime);
      const rejected = await dispatch(JSON.stringify({ jsonrpc: '2.0', id: 'unsupported', method: 'actions.prepare', params: args }));
      assert.equal(rejected.error.data.code, 'HUMAN_OUTPUT_REQUIRED');
      assert.equal(calls.filter(call => call.name === 'game_core_move_claim').length, 0);
      continue;
    }
    const prepared = await human.prepare(args);
    assert.equal(prepared.status, 'running');
    assert.equal(calls.filter(call => call.name === 'game_core_move_claim').length, 1);
    graph.moves[0].status = 'claimed';
    const recovered = await human.prepare(args);
    assert.equal(recovered.attemptId, ids[3]);
    assert.equal(recovered.confirmationStage, decision === 'final' ? 'final' : null);
    if (decision === null) {
      await assert.rejects(human.complete({ moveId: ids[2], revisionId: ids[1], attemptId: ids[3], stage: 'final', decision: 'success' }), /HUMAN_OUTPUT_REQUIRED/);
      assert.equal(calls.filter(call => call.name === 'game_core_move_complete').length, 0);
    }
    await human.cancel({ moveId: ids[2], revisionId: ids[1], attemptId: recovered.attemptId, reason: 'cancelled' });
    assert.equal(calls.at(-1).name, 'game_core_move_fail');
  }
});

test('legacy Action retains requested positive stage without a planning DTO field', async () => {
  const { ports, graph, calls } = fixture();
  ports.mcp = async (endpoint, name, args) => {
    calls.push({ endpoint, name, args });
    return name === 'game_core_graph_get' ? graph : { attempt: { id: ids[3], status: 'succeeded' } };
  };
  const human = createHumanActions(await createBraiTools(config, ports));
  assert.equal(Object.hasOwn(await human.read({ moveId: ids[2] }), 'confirmationStage'), false);
  for (const stage of ['planning', 'review', 'final']) {
    await human.complete({ moveId: ids[2], revisionId: ids[1], attemptId: ids[3], stage, decision: stage === 'final' ? 'success' : 'approved' });
    assert.equal(calls.at(-1).args.result.resources[0].metadata.stage, stage);
  }
});

test('Telegram plan contains saved task meaning and conditions without technical boundaries', async () => {
  const { ports, graph } = fixture();
  graph.elements[0] = { ...graph.elements[0], kind: 'task', title: 'Подготовить чек-лист', description: 'Проверенный перечень покупок.', fields: { expected_result: 'Ровно три пункта.', constraints: 'Без личных данных.' } };
  const approval = graph.moves[0];
  approval.title = 'Рассмотреть постановку'; approval.previousId = ids[5]; approval.purpose = 'confirm';
  approval.fields = { planning: { decision: 'confirm', revision_id: ids[1], output_contracts: [{}] } };
  graph.moves = [
    { id: ids[6], targetId: ids[0], ownerId: ids[0], previousId: approval.id, kind: 'operation', purpose: 'work', title: 'Написать три пункта', fields: { actor: 'agent', planning: { revision_id: ids[1] } } },
    { id: ids[7], targetId: ids[7], kind: 'operation', purpose: 'work', title: 'Чужой план' }, approval,
    { id: ids[5], targetId: ids[0], previousId: null, kind: 'operation', purpose: 'plan', title: 'Составить план', status: 'succeeded' },
  ];
  const action = await createHumanActions(await createBraiTools(config, ports)).read({ moveId: approval.id });
  assert.match(action.confirmationText, /Подготовить чек-лист[\s\S]*Ровно три пункта[\s\S]*Без личных данных/);
  assert.match(action.confirmationText, /Написать три пункта/);
  assert.doesNotMatch(action.confirmationText, /Составить план|Рассмотреть постановку|Чужой план|00000000-|https?:/);
});

test('final confirmation shows only required actual resources, not all available context', async () => {
  const { ports, graph, calls } = fixture();
  graph.moves[0].fields = { planning: { decision: 'final', output_contracts: [{}] } };
  graph.resources = [
    { id: ids[4], title: 'Чек-лист', content: '1. План.\n2. Почта.\n3. Работа.', artifactIds: [ids[5]] },
    { id: ids[6], title: 'Внутренний контекст', content: 'Не для приёмки', artifactIds: [ids[7]] },
  ];
  ports.mcp = async (endpoint, name, args) => {
    calls.push({ name, args });
    if (name === 'game_core_graph_get') return graph;
    if (name === 'game_core_moves_available') return { items: [{ id: ids[2], required_resource_ids: [ids[4]], available_resource_ids: [ids[4], ids[6]] }] };
    return { attempt: { id: ids[3], executor_kind: 'human', status: 'running' } };
  };
  const human = createHumanActions(await createBraiTools(config, ports));
  assert.equal((await human.read({ moveId: ids[2] })).confirmationText, null);
  const prepared = await human.prepare({ moveId: ids[2], revisionId: ids[1], idempotencyKey: 'review' });
  assert.deepEqual(prepared.inputResourceIds, [ids[4]]);
  assert.deepEqual(prepared.confirmationFiles, [ids[5]]);
  assert.match(prepared.confirmationText, /1\. План\.\n2\. Почта\.\n3\. Работа\./);
  assert.doesNotMatch(prepared.confirmationText, /Внутренний контекст|Не для приёмки/);
});

test('trusted JSON-RPC сохраняет id, batch и notifications; не имеет произвольных методов', async () => {
  const { ports } = fixture(), dispatch = createTrustedDispatcher(await createBraiTools(config, ports));
  assert.equal((await dispatch('{')).error.code, -32700);
  assert.equal((await dispatch('[]')).error.code, -32600);
  assert.equal((await dispatch(JSON.stringify({ jsonrpc: '2.0', id: 'unknown', method: 'raw.nats' }))).id, 'unknown');
  assert.equal((await dispatch(JSON.stringify({ jsonrpc: '2.0', id: 'prototype', method: 'constructor' }))).error.code, -32601);
  assert.equal((await dispatch(JSON.stringify({ jsonrpc: '2.0', id: 'bad', method: 'files.fetch', params: [] }))).error.code, -32602);
  const batch = await dispatch(JSON.stringify([{ jsonrpc: '2.0', method: 'files.fetch', params: { artifactId: ids[4] } }, { jsonrpc: '2.0', id: 'fetch', method: 'files.fetch', params: { artifactId: ids[4] } }]));
  assert.equal(batch.length, 1); assert.equal(batch[0].id, 'fetch'); assert.equal(batch[0].result.artifactId, ids[4]);
});

test('trusted stdio ограничивает строку до parse и обрабатывает newline protocol', async () => {
  const { ports } = fixture(), runtime = await createBraiTools(config, ports), input = new PassThrough(), output = new PassThrough();
  let text = ''; output.on('data', chunk => { text += chunk; });
  const serving = serveTrusted(runtime, input, output);
  input.end(JSON.stringify({ jsonrpc: '2.0', id: 'file', method: 'files.fetch', params: { artifactId: ids[4] } }) + '\n');
  await serving; assert.equal(JSON.parse(text).id, 'file');
  const tooLarge = new PassThrough(), failed = serveTrusted(runtime, tooLarge, output);
  tooLarge.end('x'.repeat(65_537)); await assert.rejects(failed, /RPC_LINE_TOO_LARGE/);
});

test('настоящий MCP SDK передаёт tool catalogue и ошибки владельца без human методов', async () => {
  const { ports } = fixture(), runtime = await createBraiTools(config, ports);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const service = await serveTools(runtime, serverTransport), client = new Client({ name: 'test', version: '1.0.0' });
  try {
    await client.connect(clientTransport);
    const listed = await client.listTools();
    assert.equal(listed.tools.some(tool => tool.name === 'timer_start'), true);
    const result = await client.callTool({ name: 'fetch_file', arguments: { artifactId: ids[4] } });
    assert.equal(result.structuredContent.artifactId, ids[4]);
    const forbidden = await client.callTool({ name: 'actions.complete', arguments: {} });
    assert.equal(forbidden.isError, true);
  } finally { await client.close(); await service.close(); }
});

test('MCP переименование передаёт шлюзу только допуск текущего native вызова', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'brai-rename-'));
  const path = join(directory, 'topic.sock');
  const actual = [];
  const peer = createTcpServer(socket => {
    socket.once('data', bytes => {
      actual.push(bytes.toString('utf8').trim());
      socket.end(JSON.stringify({ ok: true, title: 'План отпуска' }) + '\n');
    });
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const service = await serveTools({ tools: [], close: async () => {} }, serverTransport, path);
  const client = new Client({ name: 'topic-test', version: '1' });
  try {
    await new Promise((resolve, reject) => peer.once('error', reject).listen(path, resolve));
    await client.connect(clientTransport);
    const name = 'telegram_rename_current_topic';
    const [tool] = (await client.listTools()).tools;
    assert.equal(tool.name, name);
    assert.deepEqual(Object.keys(tool.inputSchema.properties), ['title', 'text']);
    const denied = await client.callTool({ name, arguments: { title: 'Другой заголовок', threadId: 99 } });
    assert.equal(denied.isError, true);
    assert.deepEqual(actual, []);
    const ticket = 'a'.repeat(43);
    const renamed = await client.callTool({ name, arguments: { title: 'План отпуска', _topicTicket: ticket } });
    assert.deepEqual(renamed.structuredContent, { ok: true, title: 'План отпуска' });
    assert.deepEqual(actual, [ticket]);
  } finally {
    await client.close();
    await service.close();
    if (peer.listening) await new Promise(resolve => peer.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('Hermes MCP сохраняет диагностику только GameCore planning без автоматического повтора', async () => {
  const diagnostic={phase:'bind',reason:'Нет основания требования'};
  const failure={isError:true,content:[{type:'text',text:JSON.stringify({code:'INVALID_ARGUMENT',message:'INVALID_ARGUMENT',diagnostic,privateValue:'hidden'})}]};
  assert.throws(()=>unwrap(failure),error=>!error.diagnostic);
  for(const invalid of [{...diagnostic,extra:'hidden'},{...diagnostic,phase:'unknown'},{...diagnostic,reason:'x'.repeat(501)},null]) {
    assert.throws(()=>unwrap({...failure,content:[{type:'text',text:JSON.stringify({code:'INVALID_ARGUMENT',diagnostic:invalid})}]},{planning:true}),error=>!error.diagnostic);
  }
  let calls=0;
  const {ports}=fixture({
    list:async endpoint=>endpoint==='gameCore'?[{name:'game_core_planning_bind',inputSchema:schema({attempt_id:{type:'string'},baseline:{type:'object'}})}]:tools[endpoint],
    mcp:async()=>{calls++;return unwrap(failure,{planning:true});},
  });
  const runtime=await createBraiTools(config,ports);
  const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
  const service=await serveTools(runtime,serverTransport),client=new Client({name:'diagnostic-test',version:'1.0.0'});
  try {
    await client.connect(clientTransport);
    const rejected=await client.callTool({name:'game_core_planning_bind',arguments:{attempt_id:ids[0],baseline:{}}});
    assert.equal(rejected.isError,true);
    assert.deepEqual(JSON.parse(rejected.content[0].text),{code:'INVALID_ARGUMENT',message:'INVALID_ARGUMENT',diagnostic});
    assert.equal(calls,1);
  } finally {await client.close();await service.close();}
});

test('MCP синтез берёт модель и срок из доверенного моста, не принимает их от модели', async () => {
  const model = { modelId: 'silero-tts-ru-v5_5', revision: '50081637b602126ee06cb3bc8a744d25651d2da1', profileId: 'silero_pytorch' };
  const requests = [];
  const { ports } = fixture({ request: async (subject, payload) => {
    requests.push({ subject, payload });
    return { requestId: payload.requestId, operationId: payload.operationId, model: payload.model, durationMs: 1, audioArtifactId: ids[4] };
  } });
  const runtime = await createBraiTools({ ...config, tts: { model } }, ports);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const service = await serveTools(runtime, serverTransport), client = new Client({ name: 'voice-test', version: '1.0.0' });
  try {
    await client.connect(clientTransport);
    const tool = (await client.listTools()).tools.find(item => item.name === 'local_ai_invoke_synthesize');
    assert.deepEqual(Object.keys(tool.inputSchema.properties), ['text']);
    assert.match(tool.description, /числа по-русски/u);
    const policy = await readFile(new URL('../../../docs/user-agent/instructions/hermes/policies/LOCAL_VOICE.md', import.meta.url), 'utf8');
    assert.match(policy, /Читай числа по-русски/u);
    assert.doesNotMatch(policy, /числа[^.]*английскими|твэлв|файв/iu);
    for (const text of ['Стиль casual', 'Уровень 12', 'тест Ａ', 'тест 😊']) {
      const rejected = await client.callTool({ name: tool.name, arguments: { text } });
      assert.equal(JSON.parse(rejected.content[0].text).code, 'VOICE_TEXT_REQUIRES_CYRILLIC');
      await assert.rejects(runtime.call('local_ai_invoke_synthesize', { text }), { code: 'VOICE_TEXT_REQUIRES_CYRILLIC' });
    }
    assert.equal(requests.length, 0);
    const prepared = await client.callTool({ name: tool.name, arguments: { text: 'Стиль кэжуал, уровень двенадцать.' } });
    assert.equal(prepared.isError, undefined); assert.equal(requests.pop().payload.text, 'Стиль кэжуал, уровень двенадцать.');
    const before = Date.now();
    const result = await client.callTool({ name: tool.name, arguments: { text: 'Проверка голоса' } });
    const after = Date.now();
    assert.equal(result.structuredContent.audioArtifactId, ids[4]);
    assert.equal(requests.length, 1);
    const { subject, payload } = requests[0];
    assert.equal(subject, 'brai.local_ai.v1.invoke.synthesize');
    assert.deepEqual(payload.model, model); assert.equal(payload.ownerId, owner);
    assert.equal(payload.voice, 'eugene'); assert.notEqual(payload.requestId, payload.operationId);
    assert.ok(Date.parse(payload.deadlineAt) >= before + 180_000 && Date.parse(payload.deadlineAt) <= after + 180_000);
    const stale = await client.callTool({ name: tool.name, arguments: { text: 'Проверка', deadlineAt: '2026-10-30T23:59:59.000Z' } });
    assert.equal(stale.isError, true); assert.equal(JSON.parse(stale.content[0].text).code, 'INVALID_ARGUMENT');
    const chosenOperation = await client.callTool({ name: tool.name, arguments: { text: 'Проверка', operationId: ids[2] } });
    assert.equal(chosenOperation.isError, true); assert.equal(JSON.parse(chosenOperation.content[0].text).code, 'INVALID_ARGUMENT');
    assert.equal(requests.length, 1);
  } finally { await client.close(); await service.close(); }
});

test('MCP синтез при неизвестном результате не повторяет вычисление', async () => {
  let requests = 0;
  const { ports } = fixture({ request: async () => { requests++; throw fault('TIMEOUT'); } });
  const runtime = await createBraiTools({ ...config, tts: { model: { modelId: 'silero-tts-ru-v5_5', revision: '50081637b602126ee06cb3bc8a744d25651d2da1', profileId: 'silero_pytorch' } } }, ports);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const service = await serveTools(runtime, serverTransport), client = new Client({ name: 'voice-timeout-test', version: '1.0.0' });
  try {
    await client.connect(clientTransport);
    const result = await client.callTool({ name: 'local_ai_invoke_synthesize', arguments: { text: 'Проверка' } });
    assert.equal(result.isError, true); assert.equal(JSON.parse(result.content[0].text).code, 'OUTCOME_UNKNOWN');
    assert.equal(requests, 1);
  } finally { await client.close(); await service.close(); }
});

test('LocalAI synthesize использует новый owner контракт и фиксированные ограничения голоса', () => {
  const tool = natsTools.find(tool => tool.name === 'local_ai_invoke_synthesize');
  const args = { requestId: ids[0], operationId: ids[1], model: { modelId: 'silero-tts-ru-v5_5', revision: '50081637b602126ee06cb3bc8a744d25651d2da1', profileId: 'silero_pytorch' }, deadlineAt: '2026-10-19T13:00:00Z', text: 'Тест', voice: 'eugene' };
  assert.equal(tool.validateInput(args), true);
  assert.equal(tool.validateInput({ ...args, voice: 'unknown' }), false);
  assert.equal(tool.validateRequest({ ...args, ownerId: owner }), true);
  assert.equal(tool.validateRequest({ ...args, ownerId: owner, text: 'a'.repeat(901) }), false);
});

test('cancel и expiry завершают только exact human attempt и разрешают cleanup старой revision', async () => {
  const { ports, graph, calls } = fixture(), human = createHumanActions(await createBraiTools(config, ports));
  const args = { moveId: ids[2], attemptId: ids[3], revisionId: ids[5], reason: 'expired' };
  await human.cancel(args);
  assert.deepEqual(calls.at(-1).args, { attempt_id: ids[3], error_code: 'HUMAN_EXPIRED' });
  await assert.rejects(human.cancel({ ...args, attemptId: ids[4] }), /STALE_ACTION/);
  graph.attempts[0].status = 'failed';
  await assert.rejects(human.cancel(args), /STALE_ACTION/);
  assert.equal(calls.filter(call => call.name === 'game_core_move_fail').length, 1);
});

test('voice CLI adapter получает owner artifact и копирует точные bytes; большие входы и output conflict не запускают compute', async () => {
  const tmpRoot = fileURLToPath(new URL('../../../tmp/', import.meta.url));
  await mkdir(tmpRoot, { recursive: true });
  const directory = await mkdtemp(join(tmpRoot, 'hermes-voice-'));
  try {
    const input = join(directory, 'text.txt'), output = join(directory, 'speech.ogg'), artifact = join(directory, 'verified.ogg');
    const bytes = Buffer.from('OggSverified-owner-bytes');
    await writeFile(input, 'Привет'); await writeFile(artifact, bytes);
    const calls = [], runtime = { async call(name, args) { calls.push({ name, args }); return name === 'local_ai_invoke_synthesize' ? { audioArtifactId: ids[4] } : { localPath: artifact, mimeType: 'audio/ogg' }; } };
    const voiceConfig = { tts: { model: { modelId: 'silero-tts-ru-v5_5', revision: '50081637b602126ee06cb3bc8a744d25651d2da1', profileId: 'silero_pytorch' } } };
    const result = await synthesizeFile(voiceConfig, runtime, { input, output, voice: 'eugene' });
    assert.equal(result.artifactId, ids[4]); assert.deepEqual(await readFile(output), bytes);
    assert.notEqual(calls[0].args.requestId, calls[0].args.operationId);
    assert.equal(calls[0].args.text, 'Привет'); assert.equal(calls[1].args.artifactId, ids[4]);
    await assert.rejects(synthesizeFile(voiceConfig, runtime, { input, output, voice: 'eugene' }), /OUTPUT_EXISTS/);
    await writeFile(input, 'x'.repeat(3601));
    await assert.rejects(synthesizeFile(voiceConfig, runtime, { input, output: join(directory, 'new.ogg'), voice: 'eugene' }), /INPUT_TOO_LARGE/);
    assert.equal(calls.length, 2);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('CLI entry points start through direct and stable directory symlink paths', async t => {
  const tmpRoot = fileURLToPath(new URL('../../../tmp/', import.meta.url));
  await mkdir(tmpRoot, { recursive: true });
  const directory = await mkdtemp(join(tmpRoot, 'hermes-cli-'));
  try {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const link = join(directory, 'runtime');
    await symlink(root, link, 'dir');
    const env = { BRAI_HERMES_CONFIG: join(directory, 'absent-config.json') };
    for (const [name, rejection] of [['tools.mjs', 'HERMES_TOOLS_STARTUP_FAILED'], ['trusted.mjs', 'HERMES_TRUSTED_FAILED'], ['voice.mjs', 'ENOENT']]) {
      for (const base of [root, link]) {
        const { result: pending } = startNode([join(base, name)], { env, signal: t.signal });
        const result = await pending;
        assert.equal(result.error, undefined, name);
        assert.equal(result.signal, null, name);
        assert.equal(result.status, 1, `${name} must start and reject missing config`);
        assert.equal(result.stdout, '', name);
        assert.equal(result.stderr.trim(), rejection, name);
      }
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('CLI entry points remain importable with nonexistent argv path and no config', async t => {
  const modules = ['tools.mjs', 'trusted.mjs', 'voice.mjs'].map(name => new URL(`../${name}`, import.meta.url).href);
  const code = modules.map(url => `await import(${JSON.stringify(url)});`).join('');
  const { result: pending } = startNode(['--input-type=module', '-e', code, '/nonexistent-hermes-import-argv'], { env: {}, signal: t.signal });
  const result = await pending;
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

test('cancelled CLI check forcibly closes an unresponsive child', async () => {
  const controller = new AbortController();
  const { child, result } = startNode(['-e', 'process.on("SIGTERM", () => {}); process.stdout.write("ready"); process.stdin.resume()'], { signal: controller.signal });
  let exited = false;
  const closed = new Promise(resolve => child.once('close', (code, signal) => { exited = true; resolve({ code, signal }); }));
  await once(child.stdout, 'data');
  const pid = child.pid;
  controller.abort();
  const outcome = await result;
  assert.equal(exited, true);
  const exit = await closed;
  assert.equal(outcome.error?.name, 'AbortError');
  assert.equal(outcome.signal, 'SIGKILL');
  assert.equal(exit.signal, 'SIGKILL');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('CLI check captures both output streams and a nonzero exit', async () => {
  const { result } = startNode(['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exitCode = 7']);
  assert.deepEqual(await result, { error: undefined, status: 7, signal: null, stdout: 'out', stderr: 'err' });
});


test('trusted text feedback writes actual remarks and delegates cancellation with revision CAS', async () => {
  const { ports, graph, calls } = fixture();
  graph.moves[0].fields = { planning: { decision: 'confirm', revision_id: ids[1], output_contracts: [{ key: ids[6] }] } };
  ports.mcp = async (endpoint, name, args) => {
    calls.push({ endpoint, name, args });
    if (name === 'game_core_graph_get') return graph;
    if (name === 'game_core_element_activate') return { id: ids[0], status: 'cancelled', element_ids: [ids[0]] };
    return { attempt: { id: ids[3], status: 'succeeded' } };
  };
  const human = createHumanActions(await createBraiTools(config, ports));
  const feedback = { id: ids[7], content: 'Сократи план до нужного результата.', source: { platform: 'telegram', message_id: '42' } };
  const args = { elementId: ids[0], revisionId: ids[1], moveId: ids[2], feedback };
  await human.feedback({ ...args, decision: 'changes' });
  const decision = calls.at(-1).args.result.resources[0];
  assert.equal(decision.content, feedback.content);
  assert.deepEqual(decision.metadata.source, feedback.source);
  assert.equal(decision.metadata.outcome, 'changes');
  await human.feedback({ ...args, decision: 'cancelled' });
  assert.equal(calls.at(-1).name, 'game_core_element_activate');
  assert.deepEqual(calls.at(-1).args, { element_id: ids[0], revision_id: ids[1], cancel: true, feedback });
  await assert.rejects(human.feedback({ ...args, decision: 'approved' }), /INVALID_ARGUMENT/);
  await assert.rejects(human.feedback({ ...args, elementId: ids[5], decision: 'cancelled' }), /NOT_FOUND/);
});

test('clarification feedback completes only the real clarification Action with answered provenance', async () => {
  const { graph } = fixture(), calls = [];
  graph.moves[0] = { id: ids[2], kind: 'action', targetId: ids[0], attemptId: ids[3], executor: 'human',
    status: 'claimed', title: 'Уточнить поручение', input: [], instructions: 'Какой результат считать готовым?',
    fields: { planning: { decision: 'clarify', output_contracts: [{ key: 'answer' }] } } };
  graph.attempts[0] = { id: ids[3], moveId: ids[2], status: 'running' };
  const human = createHumanActions({ graph: async () => graph, gameCoreCall: async (name, args) => {
    calls.push({ name, args }); return { attempt: { id: ids[3], status: 'succeeded' } };
  } });
  const feedback = { id: ids[7], content: 'Письменное подтверждение от поставщика.', source: { platform: 'telegram', message_id: '43' } };
  await human.feedback({ elementId: ids[0], revisionId: ids[1], moveId: ids[2], decision: 'clarify', feedback });
  const result = calls[0].args.result.resources[0];
  assert.equal(calls[0].name, 'game_core_move_complete');
  assert.equal(result.content, feedback.content);
  assert.deepEqual(result.metadata, { element_id: ids[0], revision_id: ids[1], stage: 'clarification', outcome: 'answered', source: feedback.source });
  await assert.rejects(human.feedback({ elementId: ids[0], revisionId: ids[1], moveId: ids[2], decision: 'changes', feedback }), /HUMAN_OUTPUT_REQUIRED/);
});

test('practical final result needs an explicit human decision and records both real message sources', async () => {
  const { ports, graph, calls } = fixture();
  graph.moves[0].status = 'claimed';
  graph.moves[0].attemptId = ids[3];
  graph.moves[0].fields = { planning: { decision: 'final', revision_id: ids[1], output_contracts: [{ key: 'result', name: 'Отчёт', content: 'Фактический отчёт' }] } };
  graph.attempts[0] = { id: ids[3], moveId: ids[2], status: 'running', executorKind: 'human' };
  ports.mcp = async (endpoint, name, args) => {
    calls.push({ endpoint, name, args });
    if (name === 'game_core_graph_get') return graph;
    return { attempt: { id: ids[3], status: 'succeeded' } };
  };
  const human = createHumanActions(await createBraiTools(config, ports));
  await assert.rejects(human.result({ moveId: ids[2], revisionId: ids[1], content: 'Забрал и проверил часы.', source: { message_id: '41' } }), /HUMAN_FINAL_DECISION_REQUIRED/);
  const result = await human.result({ moveId: ids[2], revisionId: ids[1], content: 'Забрал и проверил часы.', source: { message_id: '41' },
    decisionText: 'Всё принимаю.', decisionSource: { message_id: '42' } });
  assert.equal(result.attempt.status, 'succeeded');
  const payload = calls.filter(call => call.name === 'game_core_move_complete').at(-1).args.result.resources[0];
  assert.equal(payload.content, 'Забрал и проверил часы.');
  assert.equal(payload.output_key, 'result');
  assert.equal(payload.metadata.outcome, 'success');
  assert.deepEqual(payload.metadata.source, { message_id: '42' });
  assert.deepEqual(payload.metadata.practical_source, { message_id: '41' });
});

test('native stop recovery fails only the exact running agent Operation attempt', async () => {
  const { graph } = fixture(), calls = [];
  graph.moves[0] = { id: ids[2], kind: 'operation', targetId: ids[0], attemptId: ids[3], executor: 'agent', status: 'claimed' };
  graph.attempts[0] = { id: ids[3], moveId: ids[2], status: 'running', executor_kind: 'agent' };
  const human = createHumanActions({ graph: async () => graph, gameCoreCall: async (name, args) => { calls.push({ name, args }); return { attempt: { id: ids[3], status: 'failed' } }; } });
  await human.failAgent({ moveId: ids[2], attemptId: ids[3] });
  assert.deepEqual(calls, [{ name: 'game_core_move_fail', args: { attempt_id: ids[3], error_code: 'AGENT_STOPPED' } }]);
  graph.moves[0].attemptId = ids[4];
  graph.attempts.push({ id: ids[4], moveId: ids[2], status: 'running', executor_kind: 'agent' });
  const replaced = await human.failAgent({ moveId: ids[2], attemptId: ids[3] });
  assert.equal(replaced.status, 'already_stopped');
  assert.equal(calls.length, 1);
  graph.moves[0].executor = 'human';
  await assert.rejects(human.failAgent({ moveId: ids[2], attemptId: ids[3] }), /FORBIDDEN/);
});


test('draft acceptance keeps current revision meaning without lifecycle Move titles', async () => {
  const { ports, graph } = fixture();
  graph.elements[0].kind = 'goal'; graph.elements[0].title = 'Текущий результат'; graph.elements[0].description = 'Текущий итог';
  graph.elements[0].fields = { planning: {}, expected_result: 'Текущий итог', draft: { title: 'Подготовить документы', expected_result: 'Текущий итог' } };
  graph.moves[0].fields = { planning: { decision: 'confirm', revision_id: ids[1], output_contracts: [{ key: ids[6] }] } };
  graph.moves[0].title = 'Рассмотреть новую постановку'; graph.moves[0].previousId = ids[4];
  graph.moves.push({ id: ids[4], ownerId: ids[0], targetId: ids[0], title: 'Доработать текущий план', status: 'succeeded' },
    { id: ids[5], ownerId: ids[0], targetId: ids[0], title: 'Старая постановка', status: 'succeeded' },
    { id: ids[6], ownerId: ids[0], targetId: ids[0], title: 'Старое рассмотрение', status: 'succeeded', fields: { planning: { revision_id: ids[7] } } });
  graph.resources = [{ metadata: { plan_revision_id: ids[1], receipt: { operation: ids[4] } } }];
  const action = await createHumanActions(await createBraiTools(config, ports)).read({ moveId: ids[2] });
  assert.match(action.confirmationText, /Текущий итог/);
  assert.match(action.confirmationText, /Принять этот план/);
  assert.doesNotMatch(action.confirmationText, /Доработать текущий план|Рассмотреть новую постановку/);
  assert.doesNotMatch(action.confirmationText, /Старая постановка|Старое рассмотрение/);
});


// Настоящий HTTP peer воспроизводит потерю сессии и отказы без пользовательских данных.
async function restartedOwner(t, invalidStatus = 404) {
  let generation = 1, initializes = 0, effects = 0, drop = false;
  const calls = [], waiting = [];
  let hold = false, failure, requests = 0;
  const http = createServer(async (req, res) => {
    if (req.method === 'GET') { res.writeHead(405).end(); return; }
    if (req.method === 'DELETE') { res.writeHead(200).end(); return; }
    let bytes = ''; for await (const part of req) bytes += part;
    const body = JSON.parse(bytes);
    if (!body.id && body.id !== 0) { res.writeHead(202).end(); return; }
    const reply = result => { res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': String(generation) }); res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result })); };
    if (body.method === 'tools/call') requests++;
    if (body.method === 'initialize') { initializes++; reply({ protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'synthetic-owner', version: '1' } }); return; }
    if (req.headers['mcp-session-id'] !== String(generation)) { res.writeHead(invalidStatus).end('Bad Request: Server not initialized'); return; }
    if (body.method === 'tools/list') { reply({ tools: [
      { name: 'game_core_planning_build', inputSchema: schema({ attempt_id: { type: 'string' }, candidate: { type: 'object' } }) },
      { name: 'game_core_timeline_get', inputSchema: schema({}) },
      { name: 'game_core_graph_get', inputSchema: schema({}) },
    ] }); return; }
    calls.push(body.params.name);
    if (failure?.remaining) {
      failure.remaining--;
      if (failure.delayMs) await new Promise(resolve => setTimeout(resolve, failure.delayMs));
      if (failure.drop) { req.socket.destroy(); return; }
      if (failure.rpcCode) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: failure.rpcCode, message: 'synthetic owner refusal' } })); return; }
      if (failure.status) { res.writeHead(failure.status).end('synthetic failure'); return; }
      reply({ isError: true, content: [{ type: 'text', text: JSON.stringify({ code: failure.code }) }] }); return;
    }
    if (hold) { waiting.push(() => { res.writeHead(500).end('synthetic transport failure'); }); return; }
    if (body.params.name === 'game_core_planning_build') {
      effects++;
      if (drop) { drop = false; req.socket.destroy(); return; }
    }
    reply({ content: [], structuredContent: body.params.name === 'game_core_graph_get' ? { elements: [], moves: [], attempts: [], revisions: [] } : { effects } });
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${http.address().port}/mcp`;
  const endpoint = await connectMcpEndpoint({ url }, { timeout: 1000, callTimeout: 1000 });
  t.after(async () => { await endpoint.close(); http.closeAllConnections(); await new Promise(resolve => http.close(resolve)); });
  const runtime = await createBraiTools(config, { list: async name => name === 'gameCore' ? (await endpoint.list()).tools : [],
    mcp: async (_, name, args, signal) => unwrap(await endpoint.call(name, args, signal)), close: async () => {} });
  return { runtime, endpoint, url, calls, waiting, fail: value => { failure = value; }, requests: () => requests, restart: () => { generation++; }, dropReply: () => { drop = true; }, hold: () => { hold = true; },
    release: () => { hold = false; }, counts: () => ({ initializes, effects }) };
}

for (const status of [400, 404]) test(`owner session HTTP ${status} never replays mutation; next explicit read reconnects`, async t => {
  const owner = await restartedOwner(t, status);
  owner.restart();
  await assert.rejects(owner.runtime.call('game_core_planning_build', { attempt_id: ids[0], candidate: {} }), error => error.code === 'OUTCOME_UNKNOWN' && error.requestId === ids[0]);
  assert.deepEqual(owner.counts(), { initializes: 1, effects: 0 });
  assert.deepEqual(await owner.runtime.call('game_core_timeline_get', {}), { effects: 0 });
  assert.deepEqual(owner.counts(), { initializes: 2, effects: 0 });
  assert.deepEqual(owner.calls, ['game_core_timeline_get']);
});

test('lost mutation reply stays unknown; explicit reconciliation sees one persisted effect', async t => {
  const owner = await restartedOwner(t); owner.dropReply();
  await assert.rejects(owner.runtime.call('game_core_planning_build', { attempt_id: ids[0], candidate: {} }), /OUTCOME_UNKNOWN/);
  assert.deepEqual(await owner.runtime.call('game_core_timeline_get', {}), { effects: 1 });
  assert.deepEqual(owner.counts(), { initializes: 2, effects: 1 });
  assert.deepEqual(owner.calls, ['game_core_planning_build', 'game_core_timeline_get']);
});

test('late old-generation failure preserves a replacement client during concurrent calls', async t => {
  const owner = await restartedOwner(t); owner.hold();
  const first = owner.endpoint.call('game_core_planning_build', {}).catch(error => error);
  const second = owner.endpoint.call('game_core_planning_build', {}).catch(error => error);
  while (owner.waiting.length !== 2) await new Promise(resolve => setTimeout(resolve, 1));
  owner.waiting[0](); await first;
  owner.release();
  assert.deepEqual(unwrap(await owner.endpoint.call('game_core_timeline_get', {})), { effects: 0 });
  owner.waiting[1](); await second;
  assert.deepEqual(unwrap(await owner.endpoint.call('game_core_timeline_get', {})), { effects: 0 });
  assert.equal(owner.counts().initializes, 2);
});


for (const status of [400, 404]) test(`expired HTTP ${status} read reconnects once inside the same call`, async t => {
  const owner = await restartedOwner(t, status); owner.restart();
  assert.deepEqual(await owner.runtime.call('game_core_graph_get', {}), { elements: [], moves: [], attempts: [], revisions: [] });
  assert.equal(owner.requests(), 2);
  assert.deepEqual(owner.counts(), { initializes: 2, effects: 0 });
});

test('persistent transport read failure is bounded to one retry and later explicit call recovers', async t => {
  const owner = await restartedOwner(t); owner.fail({ status: 503, remaining: 2 });
  await assert.rejects(owner.runtime.call('game_core_graph_get', {}), /UPSTREAM_UNAVAILABLE/);
  assert.equal(owner.requests(), 2);
  assert.equal(owner.counts().effects, 0);
  assert.deepEqual(await owner.runtime.call('game_core_timeline_get', {}), { effects: 0 });
  assert.equal(owner.requests(), 3);
});

for (const status of [401, 403]) test(`HTTP ${status} permission failure is never retried`, async t => {
  const owner = await restartedOwner(t); owner.fail({ status, remaining: 1 });
  await assert.rejects(owner.runtime.call('game_core_graph_get', {}), /UPSTREAM_UNAVAILABLE/);
  assert.equal(owner.requests(), 1);
  assert.equal(owner.counts().initializes, 1);
});

test('owner business errors keep their code and never reconnect or retry a read', async t => {
  const owner = await restartedOwner(t); owner.fail({ code: 'DATABASE_UNAVAILABLE', remaining: 1 });
  await assert.rejects(owner.runtime.call('game_core_graph_get', {}), /DATABASE_UNAVAILABLE/);
  assert.equal(owner.requests(), 1);
  assert.equal(owner.counts().initializes, 1);
});

test('cancelled read sends no request and never reconnects', async t => {
  const owner = await restartedOwner(t); owner.restart();
  const controller = new AbortController(); controller.abort();
  await assert.rejects(owner.runtime.call('game_core_graph_get', {}, controller.signal), /CANCELLED/);
  assert.equal(owner.requests(), 0);
  assert.equal(owner.counts().initializes, 1);
});

test('failed endpoint discovery leaves other tools usable and tools/list restores the exact owner catalogue', async t => {
  let available = false;
  const discoveries = [];
  const { ports, calls } = fixture({ list: async endpoint => {
    discoveries.push(endpoint);
    if (endpoint === 'gameCore' && !available) throw new Error('private endpoint failure');
    return tools[endpoint];
  } });
  const runtime = await createBraiTools(config, ports);
  assert.deepEqual(runtime.unavailableEndpoints(), ['gameCore']);
  assert.equal(runtime.tools.some(tool => tool.name === 'game_core_graph_get'), false);
  assert.equal(runtime.tools.some(tool => tool.name === 'fetch_file'), true);
  const initialDiscoveries = discoveries.length;
  await runtime.call('fetch_file', { artifactId: ids[4] });
  assert.equal(discoveries.length, initialDiscoveries);
  assert.equal(calls.length, 1);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const service = await serveTools(runtime, serverTransport), client = new Client({ name: 'discovery-recovery', version: '1' });
  t.after(async () => { await client.close(); await service.close(); });
  await client.connect(clientTransport);
  available = true;
  const listed = await client.listTools();
  assert.deepEqual(runtime.unavailableEndpoints(), []);
  assert.equal(listed.tools.some(tool => tool.name === 'game_core_graph_get'), true);
  const claim = listed.tools.find(tool => tool.name === 'game_core_move_claim');
  assert.deepEqual(claim.inputSchema.properties.executor_kind, { const: 'agent' });
  assert.equal(Object.hasOwn(claim.inputSchema.properties, 'executor_id'), false);
  await assert.rejects(runtime.call('game_core_graph_get', { owner_id: 'other' }), /INVALID_ARGUMENT/);
  const second = await client.listTools();
  assert.equal(second.tools.length, listed.tools.length);
  assert.equal(discoveries.length, initialDiscoveries + 1);
});

test('real startup survives missing auxiliary MCP, publisher and NATS while GameCore remains usable', async t => {
  const owner = await restartedOwner(t);
  const folder = await mkdtemp('/tmp/hermes-endpoint-isolation-');
  t.after(() => rm(folder, { recursive: true, force: true }));
  const publisher = join(folder, 'unavailable-publisher.mjs');
  await writeFile(publisher, 'process.exit(0);');
  const runtime = await startBraiTools({ ...config, requestTimeoutMs: 250, longRequestTimeoutMs: 1000,
    gameCore: { ...config.gameCore, url: owner.url }, history: { url: 'http://127.0.0.1:1/mcp' },
    transcription: { url: 'http://127.0.0.1:1/mcp' }, nats: { servers: ['nats://127.0.0.1:1'] },
    publisher: { ...config.publisher, entrypoint: publisher } });
  t.after(() => runtime.close());
  assert.deepEqual(new Set(runtime.unavailableEndpoints()), new Set(['history', 'transcription', 'publisher']));
  assert.deepEqual(await runtime.call('game_core_timeline_get', {}), { effects: 0 });
  assert.equal(runtime.tools.some(tool => tool.name === 'timer_snapshot_get'), true);
});


test('unknown tool names never inherit read retries from their suffix', async t => {
  const owner = await restartedOwner(t); owner.restart();
  await assert.rejects(owner.endpoint.call('game_core_future_get', {}));
  assert.equal(owner.requests(), 1);
  assert.equal(owner.counts().initializes, 1);
});


test('lost read response reconnects once without a business effect', async t => {
  const owner = await restartedOwner(t); owner.fail({ drop: true, remaining: 1 });
  assert.deepEqual(await owner.runtime.call('game_core_timeline_get', {}), { effects: 0 });
  assert.equal(owner.requests(), 2);
  assert.deepEqual(owner.counts(), { initializes: 2, effects: 0 });
});

test('numeric JSON-RPC owner refusals are never repeated', async t => {
  const owner = await restartedOwner(t); owner.fail({ rpcCode: -32602, remaining: 1 });
  await assert.rejects(owner.runtime.call('game_core_graph_get', {}), /UPSTREAM_UNAVAILABLE/);
  assert.equal(owner.requests(), 1);
});

test('read timeout uses one original deadline and cannot start a fresh retry budget', async t => {
  const owner = await restartedOwner(t); owner.fail({ status: 503, delayMs: 900, remaining: 2 });
  const endpoint = await connectMcpEndpoint({ url: owner.url }, { timeout: 1000, callTimeout: 1000 });
  t.after(() => endpoint.close());
  await endpoint.list();
  const started = Date.now();
  await assert.rejects(endpoint.call('game_core_graph_get', {}));
  assert.ok(Date.now() - started < 1400);
  assert.ok(owner.requests() >= 1 && owner.requests() <= 2);
});


for (const method of ['request', 'publish']) test(`cancelled NATS ${method} sends nothing after a delayed handshake`, async t => {
  let accepted;
  const connected = new Promise(resolve => { accepted = resolve; });
  const sockets = new Set(), publications = [];
  const server = createTcpServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', bytes => {
      const text = bytes.toString();
      publications.push(...(text.match(/(?:^|\r\n)(?:PUB|HPUB) [^\r\n]*/g) ?? []));
      if (text.includes('PING\r\n')) socket.write('PONG\r\n');
    });
    accepted(socket);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const ports = await connectPorts({ ...config, requestTimeoutMs: 300, nats: { servers: [`nats://127.0.0.1:${server.address().port}`] } });
  t.after(async () => { await ports.close(); for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); });
  const controller = new AbortController();
  const pending = ports[method]('synthetic.subject', {}, controller.signal);
  const socket = await connected;
  controller.abort();
  socket.write('INFO ' + JSON.stringify({ server_id: 'synthetic', server_name: 'test', version: '2.10.0', proto: 1, headers: true, max_payload: 1048576 }) + '\r\n');
  await assert.rejects(pending, error => error.name === 'AbortError');
  assert.deepEqual(publications, []);
});


test('missing endpoint recovery backs off and notifies the same MCP client exactly once', async t => {
  let available = false, discoveries = 0, notifications = 0;
  const { ports } = fixture({ list: async endpoint => {
    if (endpoint === 'gameCore') { discoveries++; if (!available) throw new Error('synthetic outage'); }
    return tools[endpoint];
  } });
  const runtime = await createBraiTools(config, ports);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const service = await serveTools(runtime, serverTransport), client = new Client({ name: 'automatic-discovery', version: '1' });
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { notifications++; });
  t.after(async () => { await client.close(); await service.close(); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await client.connect(clientTransport);
  const flush = () => new Promise(resolve => setImmediate(resolve));
  await flush();
  assert.equal(client.getServerCapabilities().tools.listChanged, true);
  await runtime.call('fetch_file', { artifactId: ids[4] });
  assert.equal(discoveries, 1);
  t.mock.timers.tick(29_999); await flush(); assert.equal(discoveries, 1);
  t.mock.timers.tick(1); await flush(); assert.equal(discoveries, 2); assert.equal(notifications, 0);
  t.mock.timers.tick(59_999); await flush(); assert.equal(discoveries, 2);
  available = true;
  t.mock.timers.tick(1); await flush(); await flush();
  assert.equal(discoveries, 3); assert.equal(notifications, 1);
  const listed = await client.listTools();
  const claim = listed.tools.find(tool => tool.name === 'game_core_move_claim');
  assert.deepEqual(claim.inputSchema.properties.executor_kind, { const: 'agent' });
  assert.equal(Object.hasOwn(claim.inputSchema.properties, 'executor_id'), false);
  t.mock.timers.tick(600_000); await flush();
  assert.equal(discoveries, 3); assert.equal(notifications, 1);
});

test('closing the MCP server cancels missing endpoint rediscovery', async t => {
  let discoveries = 0;
  const { ports } = fixture({ list: async endpoint => {
    if (endpoint === 'gameCore') { discoveries++; throw new Error('synthetic outage'); }
    return tools[endpoint];
  } });
  const runtime = await createBraiTools(config, ports);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const service = await serveTools(runtime, serverTransport), client = new Client({ name: 'closed-discovery', version: '1' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await client.connect(clientTransport);
  await new Promise(resolve => setImmediate(resolve));
  await service.close();
  t.mock.timers.tick(600_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(discoveries, 1);
  await client.close();
});


test('disabled Game Core never discovers or calls its endpoint while publisher and timer remain usable', async () => {
  const disabled = { ...config, gameCore: { enabled: false } };
  assert.equal(validateConfig(disabled, owner), disabled);
  assert.throws(() => validateConfig({ ...config, gameCore: { enabled: 'false' } }, owner), /INVALID_HERMES_CONFIG/);
  const listed = [];
  const { ports, calls } = fixture({ list: async endpoint => {
    listed.push(endpoint);
    if (endpoint === 'gameCore') throw new Error('must not contact Game Core');
    return tools[endpoint];
  } });
  const runtime = await createBraiTools(disabled, ports);
  assert.equal((await runtime.listTools()).some(tool => tool.name.startsWith('game_core_')), false);
  assert.equal(listed.includes('gameCore'), false);
  for (const name of ['game_core_graph_get', 'game_core_planning_packet_read', 'game_core_request_human_action', 'game_core_move_claim']) {
    await assert.rejects(runtime.call(name, {}), /GAME_CORE_DISABLED/);
  }
  await assert.rejects(runtime.graph(), /GAME_CORE_DISABLED/);
  await assert.rejects(runtime.gameCoreCall('game_core_move_complete', {}), /GAME_CORE_DISABLED/);
  assert.equal(calls.length, 0);
  assert.equal((await runtime.call('fetch_file', { artifactId: ids[4] })).artifactId, ids[4]);
  await runtime.call('timer_start', { commandId: ids[0], timerId: ids[1], startedAt: '2026-10-19T12:00:00.000Z' });
  assert.equal(calls.some(call => call.endpoint === 'gameCore'), false);
});

test('identity personal ports use fresh scope while LocalAI and publisher retain canonical Artifact owner', async()=>{
 const { serviceDataScope }=await import('../../auth/contracts/service-data-scope.mjs');
 const scope=serviceDataScope('profile-1'), seen=[];
 let wrong=false;
 const {ports}=fixture({request:async(subject,payload)=>{
  seen.push({subject,payload});
  if(subject.includes('timer'))return {userId:wrong?owner:scope,items:[],nextCursor:null};
  if(subject.includes('history'))return {items:[],next_cursor:null};
  if(subject.includes('alerts'))return {unread_count:0,category:null};
  return {operationId:ids[0],ownerId:owner,modelId:'m',revision:'r',profileId:'p',status:'completed',phase:'completed',progressPercent:100,errorCode:null,createdAt:'2026-10-19T12:00:00Z',updatedAt:'2026-10-19T12:00:00Z'};
 }});
 const runtime=await createBraiTools({...config,serviceDataScope:scope},ports);
 await runtime.call('timer_history_get',{limit:50});
 await runtime.call('history_list',{});
 await runtime.call('alerts_summary',{});
 await runtime.call('local_ai_operations_get',{operationId:ids[0]});
 assert.deepEqual(seen.map(row=>row.payload.userId??row.payload.user_id??row.payload.ownerId),[scope,scope,scope,owner]);
 for(const args of [{user_id:owner},{ownerId:owner},{serviceDataScope:owner},{profileId:'profile-2'}])await assert.rejects(runtime.call('history_list',args),/INVALID_ARGUMENT/);
 wrong=true;await assert.rejects(runtime.call('timer_history_get',{limit:50}),/OWNER_MISMATCH/);
 await runtime.close();
});
