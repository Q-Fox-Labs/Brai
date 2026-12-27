// ABOUTME: Проверяет административный доступ и доставляет код владельцу.
// ABOUTME: Источники данных и транспорт предоставляются доверенной сборкой.
import { openSync, closeSync, fstatSync, lstatSync, readFileSync, constants, mkdtempSync, copyFileSync, rmSync, statfsSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { request } from 'node:http';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { createTelegramProfiles, telegramAvatarPhoto, telegramPhotoFailure, telegramPhotoDownload } from './telegram-profiles.mjs';
import { messageColumns, visibleChatMessage, sessionParticipant } from './chat-display.mjs';
import { createTelegramChatRead } from './telegram-chat-read.mjs';
import { profileUpdates, updateFailure } from './updates-control.mjs';

import { openCatalogStore, catalogQuery } from './storage-catalog.mjs';
import { storageDelete } from './storage-delete.mjs';
import { managedFiles, projectFiles, storageUsage, projectInstance } from './storage-usage.mjs';

const operations = {
  'admin-storage-files': ['personal.read', 'storageFiles'],
  'admin-storage-usage': ['personal.read', 'usageRead'],
  'admin-memory-list': ['memory.list', 'memoryRead'], 'admin-memory-get': ['memory.read', 'memoryRead'],
  'admin-chats-list': ['chats.list', 'chatRead'], 'admin-chats-get': ['chats.read', 'chatRead'],
  'admin-chats-pause': ['chats.pause', 'chatControl'], 'admin-chats-resume': ['chats.resume', 'chatControl'],
  'admin-artifacts-list': ['artifacts.list', 'artifactsCall'], 'admin-artifacts-get': ['artifacts.read', 'artifactsCall'],
  'admin-artifacts-download': ['artifacts.read', 'artifactsCall'],
};
/** Реальные NATS subjects административного API. */
export const controlSubjects = Object.freeze(Object.fromEntries(Object.keys(operations).map(name => [name, `brai.hermes.identity.v1.${name}`])));
const quarantineTarget = '__quarantine__';
function quarantineProfile(value, artifactOwner) {
  const fields = ['userId', 'profileId', 'homeScope', 'memoryEpoch', 'cubes', 'home', 'workerUid', 'authorId'];
  if (!object(value) || Object.keys(value).some(key => !fields.includes(key)) ||
      ['userId', 'profileId', 'homeScope', 'memoryEpoch', 'home'].some(key => !text(value[key])) ||
      !isAbsolute(value.home) || !Number.isSafeInteger(value.workerUid) || value.workerUid <= 0 ||
      !Array.isArray(value.cubes) || !value.cubes.length || value.cubes.some(cube => !text(cube)) ||
      new Set(value.cubes).size !== value.cubes.length ||
      (value.authorId !== undefined && !text(value.authorId)) ||
      (artifactOwner !== undefined && !text(artifactOwner))) throw new Error('INVALID_QUARANTINE_CONFIG');
  return value;
}
const error = (status, code) => ({ status, body: { error: code }, setCookies: [] });
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 4096;
function cleanAccountLabel(value) {
  const name = typeof value?.name === 'string' ? value.name.replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/gu, ' ').trim().slice(0, 128) : '';
  const username = typeof value?.username === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(value.username) ? value.username : null;
  return { name: name || null, username };
}
const toolPolicy = JSON.parse(readFileSync(new URL('./tool-policy.json', import.meta.url), 'utf8'));
const knownRole = role => toolPolicy.roles.includes(role);
const manager = role => toolPolicy.managers.includes(role);
const adminTools = new Set(toolPolicy.adminTools);
const profileFileTools = toolPolicy.guestClient.filter(name => !['telegram_rename_current_topic','storage_usage','storage_files','storage_delete'].includes(name));
const permittedTool = (tool, role) => knownRole(role) && object(tool) && text(tool.name) &&
 !['publish_file','fetch_file'].includes(tool.name) &&
 (role === 'guest' ? toolPolicy.guestRemote.includes(tool.name) : !adminTools.has(tool.name) || manager(role));

function preparedProfile(profile, user, bootstrap = false) {
 if (!knownRole(user?.role)) return false;
 const legacy = profile.role === undefined && profile.generation === undefined && ['admin','user'].includes(user.role);
 if (!legacy && profile.role !== user.role) return false;
 const staged = bootstrap && profile.status === 'provisioning' && (user.status === 'provisioning' || user.status === 'active');
 if (!staged && (profile.status !== 'active' || user.status !== 'active')) return false;
 if (bootstrap && staged && legacy) return false;
 const expected = user.appliedGeneration ?? user.generation ?? 0;
 return legacy || (staged ? [user.generation ?? 0, ...(user.status === 'active' ? [expected] : [])].includes(profile.generation) : profile.generation === expected);
}

/** Политика control с явно переданными доверенными портами. */
export class Control {
  constructor({ origin, cursorKey, registry, authCall, memoryRead, chatRead, chatControl = undefined, artifactsCall, telegramSend, telegramInfo, toolCatalog, perUserRuntime, historyCall, telegramProfiles = undefined, quarantineProfile: archiveProfile, quarantineArtifactsOwnerId }) {
    if (!text(origin) || new URL(origin).origin !== origin || !text(cursorKey) || Buffer.byteLength(cursorKey) < 32 || typeof registry !== 'function' || typeof authCall !== 'function') throw new TypeError('Invalid control configuration');
    Object.assign(this, { origin, cursorKey, registry, authCall, memoryRead, chatRead, chatControl, artifactsCall, telegramSend, telegramInfo, toolCatalog, perUserRuntime, historyCall, telegramProfiles, archiveProfile, quarantineArtifactsOwnerId });
    this.memorySnapshots = new Map();
    this.memoryReads = 0;
  }

  /** Подписать cursor вместе с владельцем и параметрами запроса. */
  encodeCursor(binding, cursor) {
    const data = Buffer.from(JSON.stringify({ binding, cursor })).toString('base64url');
    const mac = createHmac('sha256', this.cursorKey).update(data).digest('base64url');
    return `${data}.${mac}`;
  }

  /** Проверить подпись и область cursor. */
  decodeCursor(binding, token) {
    if (!text(token)) throw new Error('Invalid cursor');
    const parts = token.split('.');
    if (parts.length !== 2) throw new Error('Invalid cursor');
    const expected = createHmac('sha256', this.cursorKey).update(parts[0]).digest();
    const supplied = Buffer.from(parts[1], 'base64url');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new Error('Invalid cursor');
    const value = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    if (JSON.stringify(value.binding) !== JSON.stringify(binding) || !text(value.cursor)) throw new Error('Invalid cursor');
    return value.cursor;
  }

  /** Проверить сессию и записать аудит до чтения данных владельца. */
  async invoke(operation, input) {
    const entry = operations[operation];
    if (!entry || !object(input) || !object(input.headers) || !text(input.userId)) return error(400, 'INVALID_ARGUMENT');
    const mutation = entry[1] === 'chatControl';
    const idKey = mutation || operation.endsWith('-get') || operation === 'admin-artifacts-download' ? operation.includes('memory') ? 'memoryId' : operation.includes('chats') ? 'chatId' : 'artifactId' : null;
    const allowed = new Set(['headers', 'userId', ...(!mutation ? ['cursor', 'limit'] : []), ...(operation.startsWith('admin-chats-') ? ['source'] : []), ...(operation === 'admin-chats-get' ? ['order'] : []), ...(operation === 'admin-memory-list' ? ['query'] : []), ...(idKey ? [idKey] : [])]);
    const fileListing = operation === 'admin-storage-files';
    let fileQuery;
    if (fileListing) {
      if (input.userId === quarantineTarget) return error(400, 'INVALID_ARGUMENT');
      allowed.add('reuse');
      allowed.add('includeManaged');
      if (input.includeManaged !== undefined && input.includeManaged !== true) return error(400, 'INVALID_ARGUMENT');
      if (input.reuse !== undefined && input.reuse !== true) return error(400, 'INVALID_ARGUMENT');
      for (const field of ['sort','order','category','purpose','area','project']) allowed.add(field);
      try { fileQuery = catalogQuery(input); } catch { return error(400, 'INVALID_ARGUMENT'); }
    }
    if (operation === 'admin-storage-usage' && (input.userId === quarantineTarget || Object.keys(input).some(k => !['userId', 'headers'].includes(k)))) return error(400, 'INVALID_ARGUMENT');
    if (mutation) {
      if (input.source !== 'telegram' || input.userId === quarantineTarget) return error(400, 'INVALID_ARGUMENT');
      try { chatRoute(input.chatId); } catch { return error(400, 'INVALID_ARGUMENT'); }
    }
    if (input.source === 'telegram' && input.order === 'asc') return error(400, 'INVALID_ARGUMENT');
    if (input.source !== undefined && !['native', 'telegram'].includes(input.source)) return error(400, 'INVALID_ARGUMENT');
    if (input.order !== undefined && !['asc', 'desc'].includes(input.order)) return error(400, 'INVALID_ARGUMENT');
    if (Object.keys(input).some(k => !allowed.has(k)) || Object.keys(input.headers).some(k => !['cookie', 'origin'].includes(k)) || input.headers.origin !== this.origin || !text(input.headers.cookie)) return error(403, 'FORBIDDEN');
    if ((idKey && !text(input[idKey])) || (input.query !== undefined && (typeof input.query !== 'string' || input.query.length > 4096)) || (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100))) return error(400, 'INVALID_ARGUMENT');
    try {
      const storageRead = fileListing || operation === 'admin-storage-usage';
      let session = await this.authCall('session', { headers: input.headers, body: {} });
      if (storageRead && (session?.status === 401 || session?.status === 200 && !session.body?.session)) {
        session = await this.authCall('session', {headers:input.headers,body:{scope:'admin-storage'}});
      }
      if (session?.status !== 200 || !session.body?.session || !manager(session.body?.user?.role) || session.body.user.status !== 'active') return error(403, 'FORBIDDEN');
      const action = storageRead && session.body.user.role === 'admin' ? 'storage.read' : entry[0];
      const audit = await this.authCall('admin-audit', { headers: input.headers, body: { userId: input.userId, action } });
      if (audit?.status !== 200) {
        if (audit?.status === 403 || action === 'storage.read' && audit?.status === 401) return error(403, 'FORBIDDEN');
        return error(503, 'AUTH_UNAVAILABLE');
      }
      let selected;
      if (input.userId === quarantineTarget) {
        if (!this.archiveProfile) return error(503, 'SOURCE_UNAVAILABLE');
        const archive = quarantineProfile(this.archiveProfile, this.quarantineArtifactsOwnerId);
        selected = { ...archive, userId: entry[1] === 'artifactsCall' ? this.quarantineArtifactsOwnerId ?? archive.userId : archive.userId };
      } else {
        const registry = await this.registry();
        if (registry?.version !== 1 || !object(registry.profiles)) return error(503, 'REGISTRY_UNAVAILABLE');
        const profiles = Object.entries(registry.profiles).filter(([uid, p]) => /^[1-9]\d*$/.test(uid) && p?.userId === input.userId && ['active', 'blocked', 'disabled', 'provisioning'].includes(p.status));
        if (profiles.length !== 1) return error(404, 'NOT_FOUND');
        selected = { ...profiles[0][1], workerUid: Number(profiles[0][0]) };
      }
      const port = this[entry[1]];
      if (typeof port !== 'function') return error(503, 'SOURCE_UNAVAILABLE');
      const binding = { operation, ...(input.source ? { source: input.source } : {}), userId: input.userId, id: idKey ? input[idKey] : null, query: input.query ?? null, limit: input.limit ?? 50, ...(operation === 'admin-chats-get' ? { order: input.order ?? (input.source === 'telegram' ? 'desc' : 'asc') } : {}) };
      if (fileListing) Object.assign(binding, {fileQuery, ...(input.includeManaged ? {includeManaged:true} : {}), profile: selected.profileId, generation: selected.generation ?? 0, actor: session.body.user.id});
      if (operation === 'admin-memory-get') {
        if (!text(session.body.user.id) || !text(selected.profileId) || !text(selected.memoryEpoch)) return error(503, 'SOURCE_UNAVAILABLE');
        binding.actor = session.body.user.id;
        binding.session = createHmac('sha256', this.cursorKey).update(input.headers.cookie).digest('hex');
        binding.profileId = selected.profileId;
        binding.memoryEpoch = selected.memoryEpoch;
      }
      let cursor;
      try { cursor = input.cursor === undefined ? undefined : this.decodeCursor(binding, input.cursor); } catch { return error(400, 'INVALID_CURSOR'); }
      const result = operation === 'admin-memory-get'
        ? await this.memoryDetail({ port, selected, input, binding, cursor })
        : await port({ operation, profile: selected, ...(fileListing ? {fileQuery, reuse:input.reuse === true, includeManaged:input.includeManaged === true} : {}), id: idKey ? input[idKey] : undefined, query: input.query, cursor, limit: input.limit ?? 50, order: input.order ?? (input.source === 'telegram' ? 'desc' : 'asc'), source: input.source ?? 'native' });
      if (!object(result)) return error(503, 'SOURCE_UNAVAILABLE');
      if (storageRead && session.body.user.role === 'admin') {
        const fresh = await this.authCall('session', {headers:input.headers,body:{scope:'admin-storage'}});
        if (!text(session.body.user.id) || !text(session.body.session.id) || fresh?.status !== 200 ||
            fresh.body?.user?.id !== session.body.user.id || fresh.body.user.role !== 'admin' ||
            fresh.body.user.status !== 'active' || fresh.body?.session?.id !== session.body.session.id) return error(403,'FORBIDDEN');
      }
      const body = { ...result };
      if (operation === 'admin-chats-get' && input.source === 'telegram' && typeof this.chatControl === 'function') {
        body.control = await this.chatControl({ operation: 'state', profile: selected, id: input.chatId });
      }
      if (operation === 'admin-chats-list' && input.userId !== quarantineTarget && this.telegramProfiles) {
        try {
          const identity = await this.authCall('identity-get', { userId: selected.userId });
          if (identity?.user?.id === selected.userId && identity.user.profileId === selected.profileId && Array.isArray(identity.telegramIds)) {
            const ids = identity.telegramIds.filter(id => /^[1-9][0-9]{0,19}$/.test(id)).slice(0, 2);
            body.profiles = (await Promise.all(ids.map(id => this.telegramProfiles.get(id)))).filter(Boolean);
          }
        } catch { body.profiles = []; }
      }
      if (body.updatesCursor) body.updatesCursor = this.encodeCursor(binding, body.updatesCursor);
      if ('nextCursor' in body && body.nextCursor !== null) {
        if (!text(body.nextCursor)) return error(503, 'SOURCE_UNAVAILABLE');
        body.nextCursor = this.encodeCursor(binding, body.nextCursor);
      }
      return { status: 200, body, setCookies: [] };
    } catch (err) { if (fileListing && err?.message === 'SNAPSHOT_EXPIRED') return error(400, 'INVALID_CURSOR');
      return err?.code === 'PAYLOAD_TOO_LARGE' ? error(413, 'PAYLOAD_TOO_LARGE') : error(503, 'SOURCE_UNAVAILABLE'); }
  }

  /** Удалить временные снимки при остановке управляющего процесса. */
  closeMemorySnapshots() {
    for (const item of this.memorySnapshots.values()) clearTimeout(item.timer);
    this.memorySnapshots.clear();
  }

  /** Вернуть последовательную часть неизменяемой записи только тому же администратору и сессии. */
  async memoryDetail({ port, selected, input, binding, cursor }) {
    const now = Date.now(), maxBytes = 16 * 1024 * 1024, chunkBytes = 450000;
    const remove = key => {
      const item = this.memorySnapshots.get(key);
      if (!item) return;
      clearTimeout(item.timer);
      this.memorySnapshots.delete(key);
    };
    for (const [key, item] of this.memorySnapshots) if (item.expires <= now) remove(key);
    let snapshot, key, offset = 0;
    if (cursor !== undefined) {
      const match = /^([0-9a-f-]{36}):(0|[1-9]\d*)$/.exec(cursor);
      if (!match || !(snapshot = this.memorySnapshots.get(match[1])) || snapshot.binding !== JSON.stringify(binding)) throw new Error('SOURCE_UNAVAILABLE');
      key = match[1]; offset = Number(match[2]);
      if (!Number.isSafeInteger(offset) || offset !== snapshot.next) throw new Error('SOURCE_UNAVAILABLE');
    } else {
      if (this.memorySnapshots.size >= 8 || this.memoryReads >= 4) throw new Error('SOURCE_UNAVAILABLE');
      let record;
      this.memoryReads++;
      try { record = await port({ operation: 'admin-memory-get', profile: selected, id: input.memoryId }); }
      finally { this.memoryReads--; }
      if (!object(record) || record.id !== input.memoryId || record.profileId !== selected.profileId) throw new Error('SOURCE_UNAVAILABLE');
      const bytes = Buffer.from(JSON.stringify(record), 'utf8');
      if (bytes.length > maxBytes) throw Object.assign(new Error('PAYLOAD_TOO_LARGE'), { code: 'PAYLOAD_TOO_LARGE' });
      if (this.memorySnapshots.size >= 8) throw new Error('SOURCE_UNAVAILABLE');
      let total = bytes.length;
      for (const item of this.memorySnapshots.values()) total += item.bytes.length;
      if (total > 64 * 1024 * 1024) throw new Error('SOURCE_UNAVAILABLE');
      key = randomUUID();
      snapshot = { bytes, binding: JSON.stringify(binding), hash: createHash('sha256').update(bytes).digest('hex'), expires: now + 120000, next: 0 };
      snapshot.timer = setTimeout(() => remove(key), 120000); snapshot.timer.unref();
      this.memorySnapshots.set(key, snapshot);
    }
    const end = Math.min(offset + chunkBytes, snapshot.bytes.length), more = end < snapshot.bytes.length;
    const result = { userId: input.userId, memoryId: input.memoryId, snapshotId: key, offset, totalBytes: snapshot.bytes.length,
      sha256: snapshot.hash, chunkBase64: snapshot.bytes.subarray(offset, end).toString('base64'),
      nextCursor: more ? `${key}:${end}` : null };
    snapshot.next = end;
    if (!more) remove(key);
    return result;
  }

  /** Запустить инструмент каталога в области актуального владельца UID. */
  async invokeTool(uid, name, args, signal, voice = false) {
    if (!Number.isSafeInteger(uid) || uid <= 0 || !text(name) || !object(args)) throw new Error('INVALID_ARGUMENT');
    if (['userId', 'user_id', 'ownerId', 'owner_id', 'profileId', 'principal', 'permissions'].some(key => Object.hasOwn(args, key))) throw new Error('INVALID_ARGUMENT');
    const registry = await this.registry();
    const profile = registry?.version === 1 && registry.profiles?.[String(uid)];
    if (!profile || profile.status !== 'active' || !text(profile.userId) || !text(profile.profileId) || !/^\d+$/.test(String(profile.telegramId))) throw new Error('FORBIDDEN');
    const resolved = await this.authCall('identity-get', { userId: profile.userId });
    const user = resolved?.user;
    if (!user || user.id !== profile.userId || user.profileId !== profile.profileId || user.status !== 'active' || !preparedProfile(profile, user) || String(user.telegramId) !== String(profile.telegramId)) throw new Error('FORBIDDEN');
    signal?.throwIfAborted();
    if (typeof this.perUserRuntime !== 'function') throw new Error('SOURCE_UNAVAILABLE');
    const runtime = await this.perUserRuntime({ ...profile, workerUid: uid, role: user.role });
    if (typeof runtime?.callTool !== 'function' || typeof runtime?.listTools !== 'function') throw new Error('SOURCE_UNAVAILABLE');
    const catalog = await runtime.listTools();
    // Отдельный порт worker не расширяет гостевой каталог инструментов.
    // Владелец артефакта и область запроса проверяются Transcription.
    if (!voice && name === 'transcription_request_submit' && args.requestedModel?.reportIncident)
      throw new Error('FORBIDDEN');
    const synthesis = name === 'local_ai_invoke_synthesize'
      && Object.keys(args).length === 2 && typeof args.text === 'string'
      && args.text.trim() && args.text.length <= 900
      && typeof args.operationId === 'string'
      && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(args.operationId);
    const voiceAllowed = synthesis || ['transcription_request_get', 'transcription_result_get', 'transcription_settings_get'].includes(name)
      || name === 'transcription_request_submit' && args.requestedModel?.route === 'groq_first'
        && args.requestedModel.selection === 'required' && args.requestedModel.reportIncident === true
        && ['gigaam-v3-e2e-ctc', 'gigaam-v4-ctc'].includes(args.requestedModel.modelId);
    if (!Array.isArray(catalog) || !catalog.some(tool => tool.name === name &&
      (voice ? (voiceAllowed || (user.role !== 'guest' && name === 'transcription_request_submit'))
             : permittedTool(tool, user.role)))) throw new Error('FORBIDDEN');
    const recheck = async () => {
      const {user:current} = await this.authCall('identity-get', {userId:profile.userId});
      if (!current || current.status !== 'active' || current.id !== user.id || current.profileId !== user.profileId || current.role !== user.role || (current.generation ?? 0) !== (user.generation ?? 0)) throw new Error('FORBIDDEN');
    };
    await recheck();
    if (name.startsWith('history_') && typeof this.historyCall !== 'function') throw new Error('SOURCE_UNAVAILABLE');
    const authorizedTools = name.startsWith('capabilities_')
      ? [...catalog.filter(tool => permittedTool(tool, user.role)), ...profileFileTools.map(name => ({ name }))] : undefined;
    const result = await (name.startsWith('history_')
      ? this.historyCall({ ...profile, workerUid: uid, role: user.role }, name, args, signal)
      : runtime.callTool(name, args, signal, authorizedTools));
    await recheck();
    return result;
  }

  async accessPrincipal(uid, telegramId) {
    const identity = await this.accountIdentity(uid, telegramId);
    if (!identity || !manager(identity.user.role)) throw new Error('FORBIDDEN');
    return identity.user.id;
  }

  /** Возвращает одну страницу либо готовит точную цель для повторной проверки хода брокером. */
  async manageAccess({uid, telegramId, requestId, args}) {
    const actorId = await this.accessPrincipal(uid, telegramId);
    const {action, profile, role, cursor} = args;
    if (action === 'grant' ? Object.keys(args).length !== 3 || typeof profile !== 'string' || !['guest','user'].includes(role)
        : !['applications','users'].includes(action) || Object.keys(args).some(k=>!['action','cursor'].includes(k)))
      throw new Error('INVALID_ARGUMENT');
    const binding = {actorId, action};
    let after = cursor === undefined ? null : this.decodeCursor(binding,cursor);
    const display = (id,label) => ({...cleanAccountLabel(label), profile:'tg://user?id='+id});
    const read = async () => {
      if (await this.accessPrincipal(uid, telegramId) !== actorId) throw new Error('FORBIDDEN');
      const page = await this.accessCall({action:'directory', view:action==='grant'?'lookup':action, actorId, sender:telegramId, ...(after?{after}:{})});
      if (!Array.isArray(page.users) || !Array.isArray(page.applications)) throw new Error('SOURCE_UNAVAILABLE');
      after = page.next ?? null;
      return page;
    };
    if (action !== 'grant') {
      const page = await read();
      const result = {nextCursor:after?this.encodeCursor(binding,after):null};
      if (action === 'applications') {
        result.applications = page.applications.map(item => ({...display(item.telegramId,item),
          occupation:item.occupation, purpose:item.purpose, status:item.status, preparation:item.preparation}));
      } else {
        result.users = await Promise.all(page.users.filter(user=>user.role !== 'welcome').map(async user => {
          const accounts = await Promise.all(user.telegramIds.map(async id => {
            const cached = this.telegramProfiles?.cachedLabel(id);
            if (cached) return {...display(id,cached),metadata:'last_known'};
            const [label] = await this.accountNames([id]);
            return {...display(id,label), metadata:label.name||label.username?'current':'unavailable'};
          }));
          return {name:accounts.find(a=>a.name)?.name || user.name, role:user.role, status:user.status,
            preparation:user.lifecycle?.state ?? null, accounts};
        }));
      }
      if (await this.accessPrincipal(uid,telegramId) !== actorId) throw new Error('FORBIDDEN');
      return result;
    }
    const reference = profile.trim();
    const numeric = /^tg:\/\/user\?id=([1-9][0-9]{0,19})$/i.exec(reference)?.[1];
    const username = reference.replace(/^(?:@|(?:https?:\/\/)?t\.me\/)([a-z0-9_]+)\/?$/i, '$1');
    const handle = /^[a-z0-9_]{1,32}$/i.test(username) ? username.toLowerCase() : null;
    if (!numeric && !handle) return {code:'PROFILE_REQUIRED'};
    let target, unavailable = false;
    do {
      const page = await read();
      const accounts = page.users.flatMap(user=>user.telegramIds.map(id=>({id, owner:user.id})));
      if (numeric) target = accounts.find(a=>a.id===numeric);
      else {
        const hinted = new Set(page.applications.filter(a=>a.username?.toLowerCase()===handle).map(a=>a.telegramId));
        const preferred = accounts.filter(a=>hinted.has(a.id)||this.telegramProfiles?.cachedLabel(a.id)?.username?.toLowerCase()===handle);
        const first = new Set(preferred);
        for (const batch of [preferred,accounts.filter(a=>!first.has(a))]) {
          const matches = (await Promise.all(batch.map(async a=>{
            try {return (await this.accountLabel(a.id)).username?.toLowerCase()===handle?a:null;}
            catch {unavailable=true;return null;}
          }))).filter(Boolean);
          if (matches.length>1) return {code:'AMBIGUOUS_PROFILE'};
          if (matches.length) {target=matches[0];break;}
        }
      }
    } while (!target && after);
    if (!target && numeric) target={id:numeric,owner:null};
    if (!target) return {code:unavailable?'PROFILE_UNVERIFIED':'PROFILE_NOT_FOUND'};
    let label;
    try {label=await this.accountLabel(target.id);}
    catch {
      // Числовая ссылка однозначно адресует текущую привязку Auth даже без подписи Telegram.
      if (!numeric || !target.owner) return {code:'PROFILE_UNVERIFIED'};
      label={name:null,username:null};
    }
    if (handle && label.username?.toLowerCase()!==handle) return {code:'PROFILE_CHANGED'};
    return {prepared:{actorId,sender:telegramId,action:'grant',telegramId:target.id,expectedUser:target.owner,role,
      requestId:'tg-access:'+createHash('sha256').update(JSON.stringify([actorId,telegramId,requestId,numeric?'id:'+numeric:'@'+handle])).digest('hex')},
      account:display(target.id,label)};
  }

  /** Проверить текущие аккаунты владельца по Auth, не по автору памяти. */
  async accountIdentity(uid, telegramId) {
    const data = await this.registry(), profile = data?.version === 1 && data.profiles?.[String(uid)];
    const resolved = await this.authCall('telegram-resolve', { telegramId }), user = resolved?.user;
    if (!profile || profile.status !== 'active' || user?.status !== 'active' ||
        user.id !== profile.userId || user.profileId !== profile.profileId) return null;
    const identity = await this.authCall('identity-get', { userId: profile.userId });
    const ids = identity?.telegramIds;
    if (identity?.user?.status !== 'active' || identity.user.id !== user.id || identity.user.profileId !== profile.profileId ||
        !Array.isArray(ids) || ids.length < 1 || ids.length > 2 || new Set(ids).size !== ids.length ||
        ids.some(id => !/^[1-9][0-9]{0,19}$/.test(id)) || !ids.includes(telegramId)) return null;
    return knownRole(user.role) && user.role !== 'guest' ? { user, ids } : null;
  }

  /** Прочитать имена только уже проверенных аккаунтов; ошибки метаданных не меняют доступ. */
  async accountNames(ids) {
    return Promise.all(ids.map(async id => {
      try { return await this.accountLabel(id); }
      catch { return { name: null, username: null }; }
    }));
  }

  async accountLabel(id) {
    const value = await this.telegramInfo('getChat', id);
    if (String(value?.id) !== id || value.type !== 'private') throw new Error('INVALID_ACCOUNT');
    return cleanAccountLabel({
      name: [value.first_name, value.last_name].filter(part => typeof part === 'string').join(' '),
      username: value.username,
    });
  }

  /** Список Auth с подписями, которые не участвуют в определении привязки. */
  async accountRoster(uid, telegramId) {
    const read = async () => {
      const registry = await this.registry(), profile = registry?.version === 1 && registry.profiles?.[String(uid)];
      if (profile?.status !== 'active') throw new Error('FORBIDDEN');
      const { user, telegramIds: ids } = await this.authCall('identity-get', { userId: profile.userId });
      if (user?.status !== 'active' || user.id !== profile.userId || user.profileId !== profile.profileId ||
          !knownRole(user.role) || user.role === 'guest' || !Array.isArray(ids) || ids.length > 2 ||
          new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string' || !/^[1-9][0-9]{0,19}$/.test(id)) ||
          (telegramId !== undefined && !ids.includes(telegramId))) throw new Error('FORBIDDEN');
      return { owner: user.id, profile: user.profileId, role: user.role, generation: user.generation ?? 0, ids: [...ids].sort() };
    };
    const roster = await read();
    const accounts = await Promise.all(roster.ids.map(async id => {
      let label, metadata;
      try {
        label = await this.accountLabel(id);
        metadata = 'current';
      } catch {
        label = cleanAccountLabel(this.telegramProfiles?.cachedLabel(id));
        metadata = label.name || label.username ? 'last_known' : 'unavailable';
      }
      if (metadata === 'current') this.telegramProfiles?.rememberLabel(id, label);
      return { ...label, metadata, ...(telegramId === undefined ? {} : { current: telegramId === id }) };
    }));
    if (JSON.stringify(await read()) !== JSON.stringify(roster)) throw new Error('FORBIDDEN');
    return { accounts, maxAccounts: 2 };
  }

  /** Получить публичную ссылку именно на текущего бота. */
  async botURL() {
    const value = await this.telegramInfo('getMe');
    if (value?.is_bot !== true || !/^[A-Za-z0-9_]{1,32}$/.test(value.username ?? '')) throw new Error('BOT_UNAVAILABLE');
    return 'https://t.me/' + value.username;
  }

  /** Подготовить сведения для вопроса агента либо отправить его вступление и отдельную команду. */
  async sendAccountLink({ uid, telegramId, phase, threadId, message }) {
    if (!Number.isSafeInteger(uid) || uid <= 0 || !/^[1-9][0-9]{0,19}$/.test(telegramId ?? '') ||
        !['offer','command'].includes(phase) || typeof this.telegramSend !== 'function' ||
        threadId !== undefined && (!Number.isSafeInteger(threadId) || threadId <= 0)) return { status: 'denied' };
    try {
      const identity = await this.accountIdentity(uid, telegramId);
      if (!identity) return { status: 'denied' };
      if (phase === 'offer') {
        const accounts = await this.accountNames(identity.ids);
        if (identity.ids.length >= 2) return { status: 'limit_reached', accounts };
        return { status: 'needs_consent', botUrl: await this.botURL(), accounts };
      }
      if (typeof message !== 'string' || !message.trim() || message.length > 2000 || /(?:https?:|t\.me\/|@[A-Za-z0-9_]|\/start\b)/i.test(message)) return { status: 'needs_instruction' };
      const route = { telegramId, ...(threadId === undefined ? {} : { threadId }) };
      const intro = await this.telegramSend({ ...route, message: message + '\n' + await this.botURL() });
      if (intro?.ok !== true) return { status: intro?.ok === false ? 'failed' : 'unknown' };
      // AIDEV-NOTE: При неизвестной доставке вступления секрет ещё не выпускается.
      const issued = await this.authCall('telegram-link-issue', { telegramId });
      if (!/^[A-Za-z0-9_-]{43}$/.test(issued?.code ?? '')) return { status: 'unavailable' };
      const command = '/start link_' + issued.code;
      const receipt = await this.telegramSend({ ...route, message: command,
        entities: [{ type: 'pre', offset: 0, length: command.length }],
        replyMarkup: { inline_keyboard: [[{ text: 'Скопировать', copy_text: { text: command } }]] } });
      return { status: receipt?.ok === true ? 'sent' : receipt?.ok === false ? 'failed' : 'unknown' };
    } catch { return { status: 'unknown' }; }
  }

  /** Погасить команду до модели и отдельно прочитать имена актуальных связанных аккаунтов. */
  async redeemAccountLink(params) {
    const linked = await this.authCall('telegram-link-redeem', params);
    if (linked?.user?.status === 'active') { try { await this.telegramProfiles?.get(params.telegramId); } catch { /* Фото не меняет результат привязки. */ } }
    if (!linked?.user) return { user: null, accounts: [] };
    try {
      const current = await this.authCall('identity-get', { userId: linked.user.id });
      const ids = current?.telegramIds;
      if (current?.user?.status !== 'active' || current.user.id !== linked.user.id || current.user.profileId !== linked.user.profileId ||
          !Array.isArray(ids) || ids.length > 2 || new Set(ids).size !== ids.length || !ids.includes(params.telegramId) ||
          ids.some(id => !/^[1-9][0-9]{0,19}$/.test(id))) return { user: null, accounts: [] };
      return { user: current.user, accounts: await this.accountNames(ids) };
    } catch {
      // Успешную привязку нельзя повторять из-за временного отказа чтения имени.
      return { user: linked.user, accounts: [] };
    }
  }

  /** Подготовить цель для вопроса агента либо выполнить подтверждённую отвязку. */
  async sendAccountUnlink({ uid, telegramId, phase, target, targetTelegramId, threadId }) {
    if (!Number.isSafeInteger(uid) || uid <= 0 || !/^[1-9][0-9]{0,19}$/.test(telegramId ?? '') ||
        !['offer','confirm'].includes(phase) || !['current','other'].includes(target) || typeof this.telegramSend !== 'function' ||
        threadId !== undefined && (!Number.isSafeInteger(threadId) || threadId <= 0) ||
        phase === 'confirm' && !/^[1-9][0-9]{0,19}$/.test(targetTelegramId ?? '')) return { status: 'denied' };
    try {
      const identity = await this.accountIdentity(uid, telegramId);
      if (!identity) return { status: 'denied' };
      const selected = phase === 'offer' ? (target === 'current' ? telegramId : identity.ids.find(id => id !== telegramId)) : targetTelegramId;
      if (!selected || !identity.ids.includes(selected) || (target === 'current') !== (selected === telegramId)) return { status: 'denied', reason: 'account-unavailable' };
      if (identity.ids.length <= 1) return { status: 'denied', reason: 'admin-last-channel' };
      const [account] = await this.accountNames([selected]);
      if (phase === 'offer') return { status: 'needs_consent', targetTelegramId: selected, account, lastChannel: identity.ids.length === 1 };
      const result = await this.authCall('telegram-unlink', { telegramId, targetTelegramId: selected });
      if (result?.unlinked !== true) return { status: 'denied', reason: 'account-unavailable' };
      const label = (account.name ?? 'Имя аккаунта недоступно') + (account.username ? ' (@' + account.username + ')' : '');
      const message = 'Аккаунт ' + label + ' отключён. Память, файлы и другие данные сохранены.' +
        ' Вы можете продолжить общение с другого подключённого аккаунта.';
      const receipt = await this.telegramSend({ telegramId, message, ...(threadId === undefined ? {} : { threadId }) });
      return { status: receipt?.ok === true ? 'sent' : receipt?.ok === false ? 'failed' : 'unknown', targetTelegramId: selected };
    } catch { return { status: 'unknown' }; }
  }

  /** Выдать код для UID и личного события, проверенных доверенным ingress. */
  async sendLogin({ uid, telegramId, privateChat, requestId, threadId, messageId }) {
    if (!Number.isSafeInteger(uid) || uid <= 0 || !/^\d+$/.test(String(telegramId)) || privateChat !== true || !text(requestId) || typeof this.telegramSend !== 'function') return { status: 'denied' };
    if (threadId !== undefined && (!Number.isSafeInteger(threadId) || threadId <= 0)) return { status: 'denied' };
    if (messageId !== undefined && (typeof messageId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(messageId) || !Number.isSafeInteger(Number(messageId)))) return { status: 'denied' };
    try {
      const registry = await this.registry();
      const profile = registry?.version === 1 && registry.profiles?.[String(uid)];
      if (!profile || profile.status !== 'active' || !text(profile.userId) || !text(profile.profileId)) return { status: 'denied' };
      const resolved = await this.authCall('telegram-resolve', { telegramId: String(telegramId) });
      const user = resolved?.user;
      if (!user || user.id !== profile.userId || user.profileId !== profile.profileId || user.status !== 'active' || !preparedProfile(profile, user) || !manager(user.role) || String(user.telegramId) !== String(profile.telegramId)) return { status: 'denied' };
      const issued = await this.authCall('telegram-code-issue', { telegramId: String(telegramId), requestId });
      if (!/^[0-9A-HJKMNP-TV-Z]{12}$/.test(issued?.code ?? '') || issued.origin !== this.origin || !issued.expiresAt) return { status: 'unavailable' };
      if (user.role === 'admin') {
        const current = (await this.authCall('telegram-resolve', { telegramId: String(telegramId) }))?.user;
        if (!current || current.id !== user.id || current.profileId !== user.profileId || current.role !== user.role ||
            current.generation !== user.generation || String(current.telegramId) !== String(user.telegramId) ||
            !preparedProfile(profile, current)) return { status: 'denied' };
      }
      const message = user.role === 'admin'
        ? `Для просмотра хранилища откройте ${this.origin}/admin и введите код: ${issued.code}. Код действует 120 секунд.`
        : `Для входа откройте ${this.origin} и введите код: ${issued.code}. Код действует 120 секунд.`;
      const receipt = await this.telegramSend({ telegramId: String(telegramId), message, ...(threadId === undefined ? {} : { threadId }), ...(messageId === undefined ? {} : { replyToMessageId: Number(messageId) }) });
      return { status: receipt?.ok === true ? 'sent' : receipt?.ok === false ? 'failed' : 'unknown' };
    } catch { return { status: 'unknown' }; }
  }
}

/** Скопировать подтверждённые inode профиля вместе с WAL в закрытый каталог. */
export function snapshotSessionDB(profile, useCopy, { afterCopy, retainCopy = false, databaseName = 'state.db' } = {}) {
  if (!['state.db', 'telegram.sqlite3', 'files.sqlite'].includes(databaseName)) throw new Error('SOURCE_UNAVAILABLE');
  const { home, workerUid } = profile;
  if (!isAbsolute(home) || !Number.isSafeInteger(workerUid) || workerUid <= 0 || home.split('/').some(part => part === '..' || part === '.')) throw new Error('SOURCE_UNAVAILABLE');
  const fds = [], chain = []; let temporary, retained = false;
  try {
    let dir = openSync('/', constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); fds.push(dir);
    for (const part of home.split('/').filter(Boolean)) {
      const parent = dir, path = `/proc/self/fd/${parent}/${part}`;
      dir = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); fds.push(dir);
      const stat = fstatSync(dir);
      if (stat.uid !== 0 && stat.uid !== workerUid) throw new Error('SOURCE_UNAVAILABLE');
      chain.push({ path, stat });
    }
    const files = [];
    for (const name of [databaseName, databaseName + '-wal']) {
      const path = `/proc/self/fd/${dir}/${name}`;
      let fd;
      try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); }
      catch (err) { if (name.endsWith('-wal') && err.code === 'ENOENT') { files.push({ path, missing: true }); continue; } throw err; }
      fds.push(fd);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== workerUid) throw new Error('SOURCE_UNAVAILABLE');
      files.push({ path, fd, stat, name });
    }
    const space = statfsSync(tmpdir());
    const totalBytes = files.reduce((sum, file) => sum + (file.stat?.size ?? 0), 0);
    if (!Number.isSafeInteger(totalBytes) || space.bavail * space.bsize - totalBytes < 512 * 1024 * 1024) throw new Error('SOURCE_UNAVAILABLE');
    temporary = mkdtempSync(join(tmpdir(), 'brai-chat-'));
    for (const file of files) if (!file.missing) copyFileSync(`/proc/self/fd/${file.fd}`, join(temporary, file.name));
    afterCopy?.();
    const same = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
    for (const item of chain) { const stat = lstatSync(item.path); if (item.stat.dev !== stat.dev || item.stat.ino !== stat.ino) throw new Error('SOURCE_UNAVAILABLE'); }
    for (const file of files) {
      if (file.missing) { try { lstatSync(file.path); throw new Error('SOURCE_UNAVAILABLE'); } catch (err) { if (err.code !== 'ENOENT') throw err; } }
      else if (!same(file.stat, fstatSync(file.fd)) || !same(file.stat, lstatSync(file.path))) throw new Error('SOURCE_UNAVAILABLE');
    }
    const db = new DatabaseSync(join(temporary, databaseName), { readOnly: true });
    let value;
    try { value = useCopy(db, temporary); } finally { db.close(); }
    retained = retainCopy;
    return value;
  } finally {
    for (const fd of fds.reverse()) closeSync(fd);
    if (temporary && !retained) rmSync(temporary, { recursive: true, force: true });
  }
}

/** Читает последние сообщения; cursor по ID переживает новые записи и не удерживает копию БД между опросами. */
function recentChatPage(profile, id, cursor, limit) {
  if (cursor !== undefined && !/^before:[1-9][0-9]*$/.test(cursor)) throw new Error('INVALID_CURSOR');
  return snapshotSessionDB(profile, db => {
    if (!db.prepare("SELECT id FROM sessions WHERE id=? AND source='telegram'").get(id)) throw new Error('SOURCE_UNAVAILABLE');
    const before = cursor?.slice(7) ?? null;
    const rows = db.prepare(`SELECT id,role,CASE WHEN length(CAST(content AS BLOB)) <= 900000 THEN content END AS content,timestamp${messageColumns(db)} FROM messages WHERE session_id=? AND role IN ('user','assistant') AND content IS NOT NULL AND (? IS NULL OR id < CAST(? AS INTEGER)) ORDER BY id DESC LIMIT ?`).iterate(id, before, before, limit + 1);
    const messages = []; let size = 0, more = false, count = 0, lastId;
    for (const row of rows) {
      if (count === limit) { more = true; break; }
      if (row.content === null) throw new Error('SOURCE_UNAVAILABLE');
      const item = visibleChatMessage(row, value => new Date(value * 1000).toISOString());
      const bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (size + bytes > 900000) { if (!count) throw new Error('SOURCE_UNAVAILABLE'); more = true; break; }
      size += bytes; count++; lastId = row.id; if (item) messages.push(item);
    }
    const nextCursor = more ? `before:${lastId}` : null;
    return { messages: messages.reverse(), nextCursor };
  });
}

/** Хранить закрытую копию SQLite и читать из неё только одну страницу. */
const adminSnapshotIdleMs = 300000;
export function createChatRead(config = {}) {
  const telegram = createTelegramChatRead({ root: config.telegramJournalRoot, uid: config.telegramJournalUid, snapshot: snapshotSessionDB });
  const snapshots = new Map();
  function dispose(key) {
    const snapshot = snapshots.get(key);
    if (!snapshot) return;
    snapshots.delete(key);
    clearTimeout(snapshot.timer);
    rmSync(snapshot.directory, { recursive: true, force: true });
  }
  return async ({ operation, profile, id, cursor, limit, order = 'asc', source = 'native' }) => {
    if (source === 'telegram') return telegram({ operation, profile, id, cursor, limit });
    if (operation === 'admin-chats-get' && order === 'desc') return recentChatPage(profile, id, cursor, limit);
    const now = Date.now();
    for (const [key, value] of snapshots) if (value.expires <= now) dispose(key);
    let snapshot, offset = 0, key;
    if (cursor) {
      const match = /^([0-9a-f-]{36}):(\d+)$/.exec(cursor);
      if (!match || !(snapshot = snapshots.get(match[1])) || snapshot.owner !== profile.userId || snapshot.operation !== operation || snapshot.id !== id) throw new Error('SOURCE_UNAVAILABLE');
      key = match[1]; offset = Number(match[2]);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('SOURCE_UNAVAILABLE');
    } else {
      if (snapshots.size >= 20) throw new Error('SOURCE_UNAVAILABLE');
      const directory = snapshotSessionDB(profile, (db, directory) => {
        if (operation === 'admin-chats-list') db.prepare("SELECT id,title,last_activity_at,started_at FROM sessions LIMIT 0").all();
        else {
          db.prepare("SELECT id,session_id,role,content,timestamp FROM messages LIMIT 0").all();
          if (!db.prepare("SELECT id FROM sessions WHERE id=? AND source='telegram'").get(id)) throw new Error('SOURCE_UNAVAILABLE');
        }
        return directory;
      }, { retainCopy: true });
      key = randomUUID();
      snapshot = { owner: profile.userId, operation, id, directory, expires: now + adminSnapshotIdleMs };
      snapshot.timer = setTimeout(() => dispose(key), adminSnapshotIdleMs);
      snapshot.timer.unref();
      snapshots.set(key, snapshot);
    }
    try {
      const db = new DatabaseSync(join(snapshot.directory, 'state.db'), { readOnly: true });
      let finished = false;
      try {
        const date = value => new Date(value * 1000).toISOString();
        const columns = new Set(db.prepare('PRAGMA table_info(sessions)').all().map(row => row.name));
        const identityColumns = ['user_id', 'chat_id', 'display_name', 'origin_json'].filter(name => columns.has(name));
        const extra = identityColumns.length ? ',' + identityColumns.join(',') : '';
        const rows = operation === 'admin-chats-list'
          ? db.prepare(`SELECT id,title,COALESCE(last_activity_at,started_at) AS updated${extra} FROM sessions WHERE source='telegram' ORDER BY id LIMIT ? OFFSET ?`).iterate(limit + 1, offset)
          : db.prepare(`SELECT id,role,CASE WHEN length(CAST(content AS BLOB)) <= 900000 THEN content END AS content,timestamp${messageColumns(db)} FROM messages WHERE session_id=? AND role IN ('user','assistant') AND content IS NOT NULL ORDER BY id LIMIT ? OFFSET ?`).iterate(id, limit + 1, offset);
        const items = []; let size = 0, more = false, count = 0;
        for (const row of rows) {
          if (count === limit) { more = true; break; }
          if (operation !== 'admin-chats-list' && row.content === null) throw new Error('SOURCE_UNAVAILABLE');
          const item = operation === 'admin-chats-list'
            ? { id: row.id, title: row.title ?? '', updatedAt: date(row.updated), participant: sessionParticipant(row) }
            : visibleChatMessage(row, date);
          const bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
          if (size + bytes > 900000) { if (!count) throw new Error('SOURCE_UNAVAILABLE'); more = true; break; }
          size += bytes; count++; if (item) items.push(item);
        }
        if (cursor && !count) throw new Error('SOURCE_UNAVAILABLE');
        const next = offset + count;
        finished = !more;
        return { [operation === 'admin-chats-list' ? 'items' : 'messages']: items, nextCursor: more ? `${key}:${next}` : null };
      } finally { db.close(); if (finished) dispose(key); }
    } catch (err) { dispose(key); throw err; }
  };
}

/** Прочитать root-owned файл вместе с проверкой защищённости каталогов. */
export function readProtectedJSON(path) {
  if (!isAbsolute(path)) throw new Error('Invalid protected path');
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o022)) throw new Error('Unprotected directory');
    if (dir === '/') break;
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o077) || stat.size > 1048576) throw new Error('Unprotected file');
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally { closeSync(fd); }
}

/** Подготовить descriptor для серверной потоковой выдачи без передачи внутреннего URL. */
export function artifactDownloadDescriptor(artifact, internalBaseURL) {
  const id = artifact?.artifactId;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id ?? '') || artifact.status !== 'ready' || !Number.isSafeInteger(artifact.sizeBytes) || artifact.sizeBytes < 0 || !/^[0-9a-f]{64}$/.test(artifact.sha256 ?? '') || !text(artifact.mimeType) || !text(artifact.filename)) throw new Error('SOURCE_UNAVAILABLE');
  if (artifact.sizeBytes > 2147483648) throw Object.assign(new Error('PAYLOAD_TOO_LARGE'), { code: 'PAYLOAD_TOO_LARGE' });
  const base = new URL(internalBaseURL);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error('SOURCE_UNAVAILABLE');
  const expected = base.href.replace(/\/$/, '') + '/files/' + id;
  if (artifact.internalUrl !== expected) throw new Error('SOURCE_UNAVAILABLE');
  return { artifactId: id, mimeType: artifact.mimeType, filename: artifact.filename, sizeBytes: artifact.sizeBytes, sha256: artifact.sha256 };
}

/** Чтение страницы owner API без накопления всей коллекции. */
export function createArtifactReader({ wire, internalBaseURL }) {
  const publicArtifact = artifact => {
    if (!object(artifact)) throw new Error('SOURCE_UNAVAILABLE');
    const { internalUrl, ...visible } = artifact;
    return visible;
  };
  return async ({ operation, profile, id, cursor, limit }) => {
    if (operation === 'admin-artifacts-get' || operation === 'admin-artifacts-download') {
      const artifact = await wire('brai.artifacts.v1.get', { artifactId: id });
      if (artifact.ownerId !== profile.userId || artifact.artifactId !== id) throw new Error('SOURCE_UNAVAILABLE');
      if (operation === 'admin-artifacts-download') return artifactDownloadDescriptor(artifact, internalBaseURL);
      return publicArtifact(artifact);
    }
    let offset = 0;
    if (cursor !== undefined) {
      const match = /^offset:(0|[1-9]\d*)$/.exec(cursor);
      if (!match || !Number.isSafeInteger(offset = Number(match[1]))) throw new Error('SOURCE_UNAVAILABLE');
    }
    const page = await wire('brai.artifacts.v1.list', { filter: { ownerId: profile.userId }, sort: 'createdAt', order: 'desc', limit, offset });
    if (!Array.isArray(page.items) || !Number.isSafeInteger(page.total) || page.total < 0 || page.items.length > limit ||
        page.items.some(item => item.ownerId !== profile.userId) || offset + page.items.length > page.total ||
        (!page.items.length && offset < page.total)) throw new Error('SOURCE_UNAVAILABLE');
    const next = offset + page.items.length;
    return { items: page.items.map(publicArtifact), nextCursor: next < page.total ? `offset:${next}` : null };
  };
}

/** Разобрать канонический chatId Telegram, сохраняя границу темы. */
function chatRoute(id) {
  const route = JSON.parse(id);
  if (!Array.isArray(route) || route.length !== 2 || !/^[1-9][0-9]{0,19}$/.test(route[0]) ||
      typeof route[0] !== 'string' || typeof route[1] !== 'string' || route[1] === '1' ||
      route[1] !== '' && !/^[1-9][0-9]{0,15}$/.test(route[1])) throw new Error('INVALID_ARGUMENT');
  return route;
}

/** Вызвать root-only RPC existing ingress; исход timeout не вызывает повтор мутации. */
export function createChatControl(socketPath, ingressUid) {
  return async ({ operation, profile, id }) => {
    if (!isAbsolute(socketPath ?? '') || !Number.isSafeInteger(ingressUid) || ingressUid <= 0)
      throw new Error('SOURCE_UNAVAILABLE');
    const target = lstatSync(socketPath), parent = lstatSync(dirname(socketPath));
    if (!target.isSocket() || target.uid !== ingressUid || (target.mode & 0o777) !== 0o600 ||
        !parent.isDirectory() || parent.uid !== 0 || parent.mode & 0o007) throw new Error('SOURCE_UNAVAILABLE');
    const [chat, thread] = chatRoute(id);
    const requestId = randomUUID();
    const params = { userId: profile.userId, profileId: profile.profileId, chat, thread,
      ...(operation === 'state' ? {} : { paused: operation === 'admin-chats-pause' }) };
    const result = await new Promise((resolve, reject) => {
      const socket = createConnection(socketPath);
      let data = '', finished = false;
      const finish = (error, result) => {
        if (finished) return;
        finished = true; socket.destroy();
        error ? reject(error) : resolve(result);
      };
      socket.setTimeout(10000, () => finish(new Error('SOURCE_UNAVAILABLE')));
      socket.on('error', () => finish(new Error('SOURCE_UNAVAILABLE')));
      socket.on('end', () => finish(new Error('SOURCE_UNAVAILABLE')));
      socket.on('connect', () => socket.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method: 'chats.control', params }) + '\n'));
      socket.setEncoding('utf8');
      socket.on('data', chunk => {
        data += chunk;
        if (Buffer.byteLength(data) > 32768) return finish(new Error('SOURCE_UNAVAILABLE'));
        if (!data.includes('\n')) return;
        try {
          const reply = JSON.parse(data.slice(0, data.indexOf('\n')));
          if (reply.jsonrpc !== '2.0' || reply.id !== requestId || reply.error || !object(reply.result)) throw new Error();
          finish(null, reply.result);
        } catch { finish(new Error('SOURCE_UNAVAILABLE')); }
      });
    });
    if (typeof result.paused !== 'boolean' || !['stopped', 'stopping', 'resumed'].includes(result.state) ||
        result.paused === (result.state === 'resumed')) throw new Error('SOURCE_UNAVAILABLE');
    return result;
  };
}

/** Читать HTTP memory gateway с жёстким пределом и немедленным завершением при обрыве. */
export function createMemoryReader(socketPath) {
  return ({ operation, profile, id, query, cursor, limit }) => new Promise((resolve, reject) => {
    const isList = operation === 'admin-memory-list', maxBytes = isList ? 900000 : 16 * 1024 * 1024;
    const body = isList
      ? { userId: profile.userId, ...(query === undefined ? {} : { query }), ...(cursor === undefined ? {} : { cursor }), limit }
      : { userId: profile.userId, memoryId: id };
    const data = Buffer.from(JSON.stringify(body)), chunks = []; let size = 0, settled = false, response;
    const fail = () => {
      if (settled) return;
      settled = true;
      response?.destroy();
      req.destroy();
      reject(new Error('SOURCE_UNAVAILABLE'));
    };
    const req = request({ socketPath, path: isList ? '/admin/list' : '/admin/read', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': data.length }, timeout: 10000 }, res => {
      response = res;
      const declared = res.headers['content-length'];
      if (res.statusCode !== 200 || (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > maxBytes))) { fail(); return; }
      res.on('data', chunk => { size += chunk.length; if (size > maxBytes) fail(); else chunks.push(chunk); });
      res.on('aborted', fail); res.on('error', fail);
      res.on('close', () => { if (!res.complete) fail(); });
      res.on('end', () => {
        if (settled) return;
        try {
          const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
          settled = true; resolve(value);
        } catch { fail(); }
      });
    });
    req.on('error', fail); req.on('timeout', fail); req.end(data);
  });
}

/** Вернуть успех или допустимую ошибку через заголовки NATS Service API. */
export function respondControl(msg, result) {
  const allowed = {
    400: new Set(['INVALID_ARGUMENT', 'INVALID_CURSOR']),
    403: new Set(['FORBIDDEN']),
    404: new Set(['NOT_FOUND']),
    413: new Set(['PAYLOAD_TOO_LARGE']),
    503: new Set(['AUTH_UNAVAILABLE', 'REGISTRY_UNAVAILABLE', 'SOURCE_UNAVAILABLE', 'UNAVAILABLE']),
  };
  if (result?.status === 200) return msg.respond(Buffer.from(JSON.stringify(result)));
  const status = result?.status, code = result?.body?.error;
  if (allowed[status]?.has(code)) return msg.respondError(status, code);
  return msg.respondError(503, 'UNAVAILABLE');
}

/** Собрать NATS, доставку Telegram и закрытый сокет памяти. */
/** Собрать запрос Telegram, сохранив тему и привязку к исходному сообщению. */
export function telegramMessagePayload({ telegramId, message, threadId, entities, replyMarkup, replyToMessageId }) {
  return { chat_id: telegramId, text: message, ...(threadId === undefined ? {} : { message_thread_id: threadId }),
    ...(replyToMessageId === undefined ? {} : { reply_parameters: { message_id: replyToMessageId } }),
    ...(entities === undefined ? {} : { entities }), ...(replyMarkup === undefined ? {} : { reply_markup: replyMarkup }) };
}

export async function startControl(config, adapters = {}) {
  const input = process.env.BRAI_IDENTITY_CONTROL_CONFIG;
  const deployed = ['dev','release'].some(instance =>
    input === `/etc/brai-${instance}/identity/control.json` ||
    config.registryPath === `/etc/brai-${instance}/identity/registry.json`);
  if (deployed && (!['dev','release'].includes(projectInstance) ||
      input !== `/etc/brai-${projectInstance}/identity/control.json` ||
      config.registryPath !== `/etc/brai-${projectInstance}/identity/registry.json`)) {
    throw new Error('Identity instance and registry disagree');
  }
  const { connect, credsAuthenticator, ServiceError } = await import('nats');
  const n = config.nats;
  if (!object(n) || !Array.isArray(n.servers) || !n.servers.length || !text(config.telegramToken) || !text(config.registryPath) || !text(config.memorySocket)) throw new Error('Invalid control configuration');
  const nc = await connect({ servers: n.servers, user: n.user, pass: n.password,
    authenticator: n.credsFile ? credsAuthenticator(readFileSync(n.credsFile)) : undefined,
    tls: n.caFile ? { caFile: n.caFile } : undefined, inboxPrefix: '_INBOX.brai_hermes_identity',
    name: 'brai_hermes_identity', timeout: 5000, maxReconnectAttempts: -1 });
  const wire = async (subject, body, options = {}) => {
    const msg = await nc.request(subject, Buffer.from(JSON.stringify(body)), { timeout: 10000, ...options });
    if (subject === 'brai.updates.v1.profile') {
      const failure = updateFailure(msg);
      if (failure) return failure;
    }
    if (subject === 'brai.artifacts.v1.list' && body.includeStorage === true) {
      const error = ServiceError.toServiceError(msg);
      if (error?.code === 400 && error.message === 'INVALID_ARGUMENT') throw new Error('STORAGE_VIEW_UNSUPPORTED');
    }
    if (subject === 'brai.artifacts.v1.delete') {
      const failure = ServiceError.toServiceError(msg);
      if (failure?.message === 'DELETE_DATA_UNVERIFIED') throw new Error('DELETE_DATA_UNVERIFIED');
      if (failure) throw new Error(failure.code === 409 || failure.code === 404 ? 'STALE_SELECTION' : 'SOURCE_UNAVAILABLE');
    }
    if (msg.data.length > 1048576) throw new Error('SOURCE_UNAVAILABLE');
    return JSON.parse(new TextDecoder().decode(msg.data));
  };
  const authCall = (name, body) => wire(`brai.auth.${name === 'session' ? 'v1' : 'v2'}.${name}`, body);
  const registry = () => readProtectedJSON(config.registryPath);
  const memoryRead = createMemoryReader(config.memorySocket);
  const artifactsCall = createArtifactReader({ wire, internalBaseURL: config.artifactsInternalBaseURL });
  const telegramSend = async ({ telegramId, message, threadId, entities, replyMarkup, replyToMessageId }) => {
    const response = await fetch(`https://api.telegram.org/bot${config.telegramToken}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(telegramMessagePayload({ telegramId, message, threadId, replyToMessageId, entities, replyMarkup })), signal: AbortSignal.timeout(10000),
    });
    if (response.status >= 500 || response.status === 429) return {};
    const value = await response.json();
    return { ok: value?.ok === true ? true : value?.ok === false ? false : undefined, messageId:value?.result?.message_id };
  };
  const telegramInfo = async (method, telegramId, offset) => {
    if (!['getMe', 'getChat', 'getUserProfilePhotos'].includes(method)) throw new Error('INVALID_ARGUMENT');
    const response = await fetch('https://api.telegram.org/bot' + config.telegramToken + '/' + method, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(method === 'getChat' ? { chat_id: telegramId }
        : method === 'getUserProfilePhotos' ? { user_id: Number(telegramId), offset, limit: 1 } : {}),
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error('TELEGRAM_METADATA_UNAVAILABLE'), {status: response.status});
    }
    const value = await response.json();
    if (value?.ok !== true) throw new Error('TELEGRAM_METADATA_UNAVAILABLE');
    return value.result;
  };
  const profileInfo = adapters.telegramInfo ?? telegramInfo;
  const photoDownload = adapters.telegramPhotoDownload ?? telegramPhotoDownload(config.telegramToken);
  const telegramProfiles = config.telegramProfilesPath ? createTelegramProfiles({ path: config.telegramProfilesPath,
    info: profileInfo, download: photoDownload }) : undefined;
  const control = new Control({ origin: config.origin, cursorKey: config.cursorKey, registry, authCall,
    memoryRead, telegramProfiles, telegramSend: adapters.telegramSend ?? telegramSend, telegramInfo: adapters.telegramInfo ?? telegramInfo, chatRead: adapters.chatRead ?? createChatRead(config), artifactsCall: adapters.artifactsCall ?? artifactsCall,
    toolCatalog: adapters.toolCatalog, perUserRuntime: adapters.perUserRuntime, historyCall: adapters.historyCall,
    chatControl: adapters.chatControl ?? (config.ingressControlSocket ? createChatControl(config.ingressControlSocket, config.telegramJournalUid) : undefined),
    quarantineProfile: config.quarantineProfile, quarantineArtifactsOwnerId: config.quarantineArtifactsOwnerId });
  control.accessCall = input => wire('brai.welcome.v1.telegram-access', input,
    {noMux:true, reply:'_INBOX.brai_hermes_identity.access.'+randomUUID()});
  control.avatarPhoto = (id, offset) => telegramAvatarPhoto(profileInfo, photoDownload, id, offset);
  if (['dev','release'].includes(projectInstance) && config.registryPath === `/etc/brai-${projectInstance}/identity/registry.json`) {
    let source;
    control.storageFiles = (input) => {
      if (!source) {
        const database = new DatabaseSync(''); // SQLite private temporary database, removed on close.
        source = openCatalogStore({db:database,wire,projectFiles,managedFiles,snapshotIdleMs:adminSnapshotIdleMs});
        control.closeStorage = source.close;
        control.storageSelect = source.select;
      }
      return source(input);
    };
    control.deleteArtifact = input => wire('brai.artifacts.v1.delete', input);
    control.usageRead = ({ profile }) => storageUsage(profile);
  }
  control.onIdentityChanged = adapters.onIdentityChanged;
  control.bootstrapFilesConfiguration = adapters.bootstrapFilesConfiguration;
  const service = await nc.services.add({ name: 'brai_hermes_identity', version: '1.0.0', queue: 'brai_hermes_identity' });
  let pending = 0;
  for (const name of Object.keys(operations).filter(n => !n.startsWith('admin-storage-') || control.usageRead)) service.addEndpoint(name.replaceAll('-', '_'), {
    subject: controlSubjects[name], queue: 'brai_hermes_identity',
    handler: (err, msg) => {
      if (err) return;
      if (pending >= 32 || msg.data.length > 32768) { msg.respondError(503, 'UNAVAILABLE'); return; }
      pending++;
      void (async () => {
        try { respondControl(msg, await control.invoke(name, JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(msg.data)))); }
        catch { msg.respondError(400, 'INVALID_ARGUMENT'); }
        finally { pending--; }
      })();
    },
  });
  return { control, authCall, registry, suggestTopic:adapters.suggestTopic,
    updates:body=>wire('brai.updates.v1.profile',body),
    async stop() { await service.stop(); control.closeMemorySnapshots(); await control.closeStorage?.(); await nc.drain(); } };
}

/** Приватный протокол доступен только управляющему процессу через его stdin/stdout. */
export async function privateCall(runtime, method, params) {
  if (!object(params)) throw new Error('INVALID_ARGUMENT');
  const { control, authCall, registry } = runtime;
  if (method === 'updates.profile') return profileUpdates(runtime,params,uid=>privateCall(runtime,'authorize',{uid}));
  if(method==='dialogues.topic-suggestion'){
    if(Object.keys(params).sort().join(',')!=='input,profileId,uid'||!Number.isSafeInteger(params.uid)||params.uid<=0||
       !text(params.profileId)||!object(params.input))
      throw new Error('INVALID_ARGUMENT');
    const user=await privateCall(runtime,'authorize',{uid:params.uid});
    const data=await registry(),profile=data?.profiles?.[String(params.uid)];
    if(!profile||profile.userId!==user.userId||profile.profileId!==user.profileId||
       profile.profileId!==params.profileId||profile.status!=='active'||
       typeof runtime.suggestTopic!=='function')throw new Error('FORBIDDEN');
    return runtime.suggestTopic({...profile,workerUid:params.uid},params.input);
  }
  if (method === 'identity.link-redeem') {
    if (Object.keys(params).some(key=>!['telegramId','code'].includes(key)) ||
        !/^[1-9][0-9]{0,19}$/.test(params.telegramId ?? '') || !/^[A-Za-z0-9_-]{43}$/.test(params.code ?? '')) throw new Error('INVALID_ARGUMENT');
    return control.redeemAccountLink(params);
  }
  if (['identity.lifecycle-claim', 'identity.lifecycle-renew', 'identity.lifecycle-complete'].includes(method)) {
    // AIDEV-NOTE: Эти методы доступны только stdin root broker, не Unix API worker.
    const operation = method.slice('identity.'.length);
    return authCall(operation, params);
  }
  if (method === 'identity.get') {
    if (Object.keys(params).some(key => key !== 'userId') || !text(params.userId) || params.userId.length > 128) throw new Error('INVALID_ARGUMENT');
    return authCall('identity-get', {userId:params.userId});
  }
  if (method === 'identity.resolve') {
    const result = await authCall('telegram-resolve', { telegramId: params.telegramId });
    if (result?.user?.status === 'active') { try { await control.telegramProfiles?.get(params.telegramId); } catch { /* Метаданные не влияют на вход. */ } }
    return result;
  }
  if (method === 'identity.invite-redeem') return authCall('invite-redeem', { telegramId: params.telegramId, code: params.code, ...(params.name === undefined ? {} : { name: params.name }) });
  if (method === 'identity.profile-ready') {
    if(Object.keys(params).some(key=>!['userId','profileId'].includes(key))||!text(params.userId)||!text(params.profileId))throw new Error('INVALID_ARGUMENT');
    return authCall('profile-ready',{userId:params.userId,profileId:params.profileId});
  }
  if (method === 'login.send-reply' && (typeof params.messageId !== 'string' || !params.messageId)) throw new Error('INVALID_ARGUMENT');
  if (method === 'login.send' || method === 'login.send-reply') return control.sendLogin(params);
  if (method === 'telegram.avatar-photo') {
    if (Object.keys(params).some(key => !['uid','telegramId','offset'].includes(key)) ||
        !Number.isSafeInteger(params.uid) || params.uid <= 0 ||
        !/^[1-9][0-9]{0,15}$/.test(params.telegramId) || !Number.isSafeInteger(Number(params.telegramId))) throw new Error('INVALID_ARGUMENT');
    const binding = async () => {
      const data = await registry(), profile = data?.version === 1 && data.profiles?.[String(params.uid)];
      const { user } = await authCall('telegram-resolve', { telegramId: params.telegramId });
      if (profile?.status !== 'active' || user?.status !== 'active' || user.id !== profile.userId ||
          user.profileId !== profile.profileId) throw new Error('FORBIDDEN');
      return JSON.stringify([user.id, user.profileId, user.role, user.generation]);
    };
    const before = await binding();
    let photo;
    try { photo = await control.avatarPhoto(params.telegramId, params.offset); }
    catch (error) { throw new Error(telegramPhotoFailure(error)); }
    if (before !== await binding()) throw new Error('FORBIDDEN');
    return photo;
  }
  if (method === 'telegram.access-commit') {
    // Этот private RPC принимает только проверенную цель от корневого брокера.
    const {uid, prepared} = params;
    if (!Number.isSafeInteger(uid) || uid<=0 || !object(prepared) || prepared.action!=='grant' ||
        await control.accessPrincipal(uid,prepared.sender)!==prepared.actorId) throw new Error('FORBIDDEN');
    const grant = await control.accessCall(prepared);
    return grant.code ? {code:grant.code} : {role:grant.role,status:grant.status,preparation:grant.operation?.state??null};
  }
  if (method === 'telegram.access') {
    if (!Number.isSafeInteger(params.uid) || params.uid <= 0 || !/^[1-9][0-9]{0,19}$/.test(params.telegramId)
        || !text(params.requestId) || !object(params.args) || Object.keys(params).length !== 4) throw new Error('INVALID_ARGUMENT');
    return control.manageAccess(params);
  }
  if (method === 'telegram.accounts') {
    if (Object.keys(params).some(key => !['uid', 'telegramId'].includes(key)) || !Number.isSafeInteger(params.uid) || params.uid <= 0 ||
        (params.telegramId !== undefined && (typeof params.telegramId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(params.telegramId)))) throw new Error('INVALID_ARGUMENT');
    return control.accountRoster(params.uid, params.telegramId);
  }
  if (method === 'telegram.link') {
    if (Object.keys(params).some(key=>!['uid','telegramId','phase','threadId','message'].includes(key))) throw new Error('INVALID_ARGUMENT');
    return control.sendAccountLink(params);
  }
  if (method === 'telegram.unlink') {
    if (Object.keys(params).some(key=>!['uid','telegramId','phase','target','targetTelegramId','threadId'].includes(key))) throw new Error('INVALID_ARGUMENT');
    return control.sendAccountUnlink(params);
  }
  if (method === 'storage.delete') return storageDelete(params, control, () => privateCall(runtime, 'authorize', {uid:params.uid}));
  if (method === 'storage.files') {
    if (Object.keys(params).some(k => !['uid','sort','order','category','purpose','area','project','cursor','limit','includeManaged'].includes(k)) ||
        !Number.isSafeInteger(params.uid) || params.uid < 1) throw new Error('INVALID_ARGUMENT');
    const profile = await privateCall(runtime, 'authorize', {uid:params.uid});
    const fileQuery = catalogQuery(params), limit = params.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('INVALID_ARGUMENT');
    if (params.includeManaged !== undefined && params.includeManaged !== true) throw new Error('INVALID_ARGUMENT');
    const binding = {method,...(params.includeManaged ? {includeManaged:true} : {}),owner:profile.userId,profileId:profile.profileId,role:profile.role,generation:profile.generation,appliedGeneration:profile.appliedGeneration,fileQuery,limit};
    const cursor = params.cursor === undefined ? null : control.decodeCursor(binding,params.cursor);
    const result = await control.storageFiles({profile,fileQuery,cursor,limit,includeManaged:params.includeManaged === true});
    const current = await privateCall(runtime, 'authorize', {uid:params.uid});
    if (['userId','profileId','role','generation','appliedGeneration'].some(k=>current[k] !== profile[k])) throw new Error('FORBIDDEN');
    return {...result,nextCursor:result.nextCursor ? control.encodeCursor(binding,result.nextCursor) : null};
  }
  if (method === 'storage.usage') {
    if (Object.keys(params).join() !== 'uid' || !Number.isSafeInteger(params.uid) || params.uid < 1) throw new Error('INVALID_ARGUMENT');
    const principal = await privateCall(runtime, 'authorize', params);
    if (!control.usageRead) throw new Error('SOURCE_UNAVAILABLE');
    const summary = await control.usageRead({ profile: principal });
    const current = await privateCall(runtime, 'authorize', params);
    if (['userId', 'profileId', 'role', 'generation', 'appliedGeneration'].some(k => current[k] !== principal[k])) throw new Error('FORBIDDEN');
    return summary;
  }
  if (method === 'voice.call') return control.invokeTool(params.uid, params.name, params.args, undefined, true);
  if (method === 'tools.call') return control.invokeTool(params.uid, params.name, params.args);
  if (method === 'tools.list') {
    const user = await privateCall(runtime, 'permissions.bootstrap', { uid: params.uid });
    const data = await registry();
    const profile = data?.profiles?.[String(params.uid)];
    if (!profile || !['active','provisioning'].includes(profile.status) || typeof control.perUserRuntime !== 'function') throw new Error('FORBIDDEN');
    const ownerRuntime = await control.perUserRuntime({ ...profile, workerUid: params.uid, role: user.role, bootstrap: profile.status === 'provisioning' });
    if (typeof ownerRuntime?.listTools !== 'function') throw new Error('SOURCE_UNAVAILABLE');
    const tools = await ownerRuntime.listTools();
    if (!Array.isArray(tools)) throw new Error('SOURCE_UNAVAILABLE');
    return { role: user.role, tools: tools.filter(tool => permittedTool(tool, user.role)).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
  }
  if(method==='files.configuration'){
    if(Object.keys(params).some(key=>key!=='uid')||!Number.isSafeInteger(params.uid)||params.uid<=0)throw new Error('INVALID_ARGUMENT');
    const data=await registry(), profile=data?.version===1&&data.profiles?.[String(params.uid)];
    if(profile?.status==='provisioning'){
      if(typeof control.bootstrapFilesConfiguration!=='function')throw new Error('SOURCE_UNAVAILABLE');
      return control.bootstrapFilesConfiguration({...profile,workerUid:params.uid});
    }
  }
  if (['files.configuration','files.get','files.list','files.prepare'].includes(method)) {
    const needsArgs=method!=='files.configuration';
    if(Object.keys(params).some(key=>!['uid',...(needsArgs?['args']:[])].includes(key)) || !Number.isSafeInteger(params.uid) || params.uid<=0 || (needsArgs&&!object(params.args))) throw new Error('INVALID_ARGUMENT');
    const user=await privateCall(runtime,'authorize',{uid:params.uid});
    const data=await registry(), profile=data?.profiles?.[String(params.uid)];
    if(!profile||profile.userId!==user.userId||profile.profileId!==user.profileId||profile.status!=='active'||typeof control.perUserRuntime!=='function')throw new Error('FORBIDDEN');
    const ownerRuntime=await control.perUserRuntime({...profile,workerUid:params.uid,role:user.role});
    if(!needsArgs && typeof ownerRuntime?.filesConfiguration==='function')return ownerRuntime.filesConfiguration();
    if(needsArgs && typeof ownerRuntime?.callTool==='function')return ownerRuntime.callTool(method.replace('.','_'),params.args);
    throw new Error('SOURCE_UNAVAILABLE');
  }
  if (method === 'artifacts.publish' || method === 'artifacts.fetch') {
    const allowed=method==='artifacts.publish'?['uid','path','requestId']:['uid','artifactId'];
    if (Object.keys(params).some(key=>!allowed.includes(key)) || !Number.isSafeInteger(params.uid) || params.uid<=0 ||
      (method==='artifacts.publish' ? !text(params.path)||!text(params.requestId) : !text(params.artifactId))) throw new Error('INVALID_ARGUMENT');
    const user=await privateCall(runtime,'authorize',{uid:params.uid});
    const data=await registry(), profile=data?.profiles?.[String(params.uid)];
    if (!profile || profile.userId!==user.userId || profile.profileId!==user.profileId || profile.status!=='active' || typeof control.perUserRuntime!=='function') throw new Error('FORBIDDEN');
    const ownerRuntime=await control.perUserRuntime({...profile,workerUid:params.uid});
    if(method==='artifacts.publish' && typeof ownerRuntime?.publishSnapshot==='function') return ownerRuntime.publishSnapshot(params.path,params.requestId);
    if(method==='artifacts.fetch' && typeof ownerRuntime?.fetchArtifact==='function') return ownerRuntime.fetchArtifact(params.artifactId);
    throw new Error('SOURCE_UNAVAILABLE');
  }
  if (method === 'permissions.bootstrap') {
    if (Object.keys(params).some(key => key !== 'uid') || !Number.isSafeInteger(params.uid) || params.uid <= 0) throw new Error('FORBIDDEN');
    const data = await registry(), profile = data?.version === 1 && data.profiles?.[String(params.uid)];
    if (!profile || !['provisioning','active'].includes(profile.status)) throw new Error('FORBIDDEN');
    const {user} = await authCall('identity-get', {userId:profile.userId});
    if (!preparedProfile(profile, user, true) || user.id !== profile.userId || user.profileId !== profile.profileId) throw new Error('FORBIDDEN');
    return {role:user.role, generation:user.generation ?? 0, staged:profile.status === 'provisioning', backgroundsSuspended:profile.backgroundsSuspended === true || user.role === 'guest'};
  }
  if (method === 'authorize' || method === 'identity.revalidate') {
    if (!Number.isSafeInteger(params.uid) || params.uid <= 0) throw new Error('FORBIDDEN');
    const data = await registry();
    const profile = data?.version === 1 && data.profiles?.[String(params.uid)];
    if (!profile) {
      if (method === 'identity.revalidate') return { active: false };
      throw new Error('FORBIDDEN');
    }
    const result = await authCall('identity-get', { userId: profile.userId });
    const user = result?.user;
    const active = preparedProfile(profile, user) && user?.id === profile.userId && user.profileId === profile.profileId && user.status === 'active' && String(user.telegramId) === String(profile.telegramId);
    const state = { userId: profile.userId, profileId: profile.profileId,
      status: profile.status !== 'active' ? profile.status : active ? 'active' : user?.status === 'blocked' ? 'blocked' : 'unavailable',
      role: user?.role ?? null, ...(user?.generation === undefined ? {} : {generation:user.generation}) };
    runtime.identityStates ??= new Map();
    const previous = runtime.identityStates.get(params.uid);
    if ((!active || previous && JSON.stringify(previous) !== JSON.stringify(state)) && typeof control.onIdentityChanged === 'function') {
      await control.onIdentityChanged(state);
    }
    runtime.identityStates.set(params.uid, state);
    if (!active) {
      if (method === 'identity.revalidate') return { active: false };
      throw new Error('FORBIDDEN');
    }
    const applied = user.appliedGeneration;
    if (applied !== undefined && (!Number.isSafeInteger(applied) || applied < 0 ||
        !Number.isSafeInteger(user.generation) || applied > user.generation)) throw new Error('FORBIDDEN');
    return { active: true, userId: profile.userId, profileId: profile.profileId, role: user.role,
      ...(method === 'authorize' && profile.generation !== undefined && applied !== undefined ? {appliedGeneration:applied} : {}), ...(user.generation === undefined ? {} : {generation:user.generation}) };
  }
  throw new Error('METHOD_NOT_FOUND');
}

/** Обработать JSON-RPC 2.0, включая notifications и ограниченные batch. */
export async function handlePrivateRpc(runtime, input) {
  const one = async request => {
    const validId = request?.id === null || typeof request?.id === 'string' || typeof request?.id === 'number' && Number.isFinite(request.id);
    if (!object(request) || request.jsonrpc !== '2.0' || !text(request.method) || ('id' in request && !validId)) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    const notification = !Object.hasOwn(request, 'id');
    if (request.params !== undefined && !object(request.params)) return notification ? null : { jsonrpc: '2.0', id: request.id, error: { code: -32602, message: 'Invalid params' } };
    try {
      const result = await privateCall(runtime, request.method, request.params ?? {});
      return notification ? null : { jsonrpc: '2.0', id: request.id, result };
    } catch (err) {
      const code = err?.message === 'METHOD_NOT_FOUND' ? -32601 : err?.message === 'INVALID_ARGUMENT' ? -32602 : -32603;
      // AIDEV-NOTE: Категория сохраняется; текст исключения через RPC не передаётся.
      const reasons = new Set([
        'FORBIDDEN', 'INVALID_ARGUMENT', 'DEADLINE_EXCEEDED', 'OUTCOME_UNKNOWN',
        'UPSTREAM_UNAVAILABLE', 'INVALID_UPSTREAM_RESPONSE', 'OWNER_MISMATCH', 'OVERLOADED',
        'CANCELLED', 'NOT_FOUND', 'CONFLICT', 'REQUEST_TOO_LARGE',
        'RESULT_TOO_LARGE', 'VOICE_TEXT_REQUIRES_CYRILLIC', 'UNAVAILABLE', 'INTERNAL', 'MODEL_NOT_FOUND',
        'MODEL_NOT_INSTALLED', 'UNSUPPORTED_OPERATION', 'MODEL_IN_USE', 'INPUT_TOO_LARGE',
        'BUSY', 'MODEL_LOAD_FAILED', 'ENGINE_UNAVAILABLE', 'ARTIFACT_NOT_AVAILABLE',
        'DEPENDENCY_UNAVAILABLE', 'INSTALLATION_FAILED', 'REVISION_CONFLICT', 'NOT_SUPPORTED', 'OWNER_QUOTA_EXCEEDED',
      ]);
      const candidate = typeof err?.code === 'string' ? err.code : err?.message;
      const data = {reason: reasons.has(candidate) ? candidate : 'INTERNAL', stage: 'control'};
      return notification ? null : { jsonrpc: '2.0', id: request.id, error: { code, message: code === -32601 ? 'Method not found' : code === -32602 ? 'Invalid params' : 'Request failed', data } };
    }
  };
  if (!Array.isArray(input)) return one(input);
  if (!input.length || input.length > 64) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  const results = (await Promise.all(input.map(one))).filter(Boolean);
  return results.length ? results : null;
}

/** Обслужить bounded поток JSON-RPC; долгие запросы не блокируют проверку UID. */
export async function servePrivateRpc(runtime, source, destination) {
  const { createInterface } = await import('node:readline');
  const input = createInterface({ input: source, crlfDelay: Infinity });
  const pending = new Set(), topics = new Set();
  try {
    for await (const line of input) {
      let request;
      try { if (Buffer.byteLength(line) <= 2*1024*1024+65536) request = JSON.parse(line); } catch {}
      const lane = request?.method === 'dialogues.topic-suggestion' ? topics : pending;
      while (lane.size >= 64) await Promise.race(lane);
      const work = (async () => {
        let result;
        try {
          if (request === undefined) throw new Error();
          result = await handlePrivateRpc(runtime, request);
        } catch { result = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }; }
        if (result !== null && !destination.write(JSON.stringify(result) + '\n')) await once(destination, 'drain');
      })();
      lane.add(work);
      void work.then(() => lane.delete(work), () => lane.delete(work));
    }
  } finally { await Promise.allSettled([...pending, ...topics]); }
}

/** Запустить приватный JSON-RPC только для доверенного управляющего процесса. */
export async function runStdio(adapters = {}) {
  const config = readProtectedJSON(process.env.BRAI_IDENTITY_CONTROL_CONFIG);
  const runtime = await startControl(config, adapters);
  try { await servePrivateRpc(runtime, process.stdin, process.stdout); }
  finally { await runtime.stop(); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]) && process.argv[2] === '--stdio') {
  runStdio().catch(() => { process.stderr.write('Identity control unavailable\n'); process.exitCode = 1; });
}
