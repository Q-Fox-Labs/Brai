// ABOUTME: Запускает шлюз NATS/Unix для штатного пути Telegram через Приём.
// ABOUTME: Шлюз не делает polling Telegram и не запускает задание повторно при потере связи.
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {connect} from 'nats';
import {connectGateway} from './gateway-rpc.mjs';
import {createBridge, requireWire, subjects} from './bridge.mjs';
import {fileServer} from './files.mjs';
import {describeImage, summarizeMaterial} from './describe-image.mjs';

async function readPrivate(path) {
  requireWire(typeof path === 'string' && isAbsolute(path));
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    requireWire(info.isFile() && info.nlink === 1 && [0,process.getuid()].includes(info.uid) &&
      !(info.mode & 0o027));
    return await file.readFile('utf8');
  } finally { await file.close(); }
}

export function checkConfig(cfg) {
  requireWire(cfg && (new URL(cfg.natsUrl)).protocol === 'nats:' &&
    Number.isSafeInteger(cfg.requestTimeoutMs) && cfg.requestTimeoutMs > 0 &&
    Number.isSafeInteger(cfg.reconnectDelayMs) && cfg.reconnectDelayMs > 0 &&
    Array.isArray(cfg.gateways) && cfg.gateways.length > 0 &&
    typeof cfg.fileListenHost === 'string' && cfg.fileListenHost.length > 0 &&
    Number.isInteger(cfg.fileListenPort) && cfg.fileListenPort > 0 && cfg.fileListenPort <= 65535);
  const bots = new Set(), sockets = new Set();
  for (const binding of cfg.gateways) {
    requireWire(typeof binding.botId === 'string' && /^[1-9][0-9]*$/.test(binding.botId) &&
      typeof binding.credentialsRef === 'string' && binding.credentialsRef.length > 0 &&
      isAbsolute(binding.socket) && !sockets.has(binding.socket) && !bots.has(binding.botId) &&
      Number.isSafeInteger(binding.ingressUid) && binding.ingressUid >= 0 &&
      Number.isSafeInteger(binding.bridgeGid) && binding.bridgeGid >= 0);
    bots.add(binding.botId); sockets.add(binding.socket);
  }
  return cfg;
}

export async function run(configFile) {
  const cfg = checkConfig(JSON.parse(await readPrivate(configFile)));
  const options = JSON.parse(await readPrivate(cfg.natsOptionsFile));
  const fileToken = (await readPrivate(cfg.fileTokenFile)).trim();
  requireWire(fileToken.length > 0);
  const nc = await connect({...options, servers:cfg.natsUrl, name:'brai_hermes_intake', maxReconnectAttempts:-1});
  const stop = new AbortController(), peers = new Map();
  const gateway = (bot, method, params) => {
    const peer = peers.get(bot);
    if (!peer) throw Error('GATEWAY_UNAVAILABLE');
    return peer.call(method, params, cfg.requestTimeoutMs);
  };
  const bridge = createBridge(nc, cfg, gateway);
  const files = fileServer(fileToken, gateway);
  const sessions = [];
  async function maintain(binding) {
    while (!stop.signal.aborted) {
      try {
        const peer = await connectGateway(binding, (method, params) => bridge.reverse(binding, method, params), stop.signal);
        peers.set(binding.botId, peer);
        await peer.closed;
      } catch { /* Повторяет лишь соединение; прикладные операции принадлежат их журналам. */ }
      finally { peers.delete(binding.botId); }
      if (!stop.signal.aborted) await delay(cfg.reconnectDelayMs, undefined, {signal:stop.signal}).catch(() => {});
    }
  }
  const shutdown = () => stop.abort();
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  let service;
  try {
    service = await nc.services.add({name:'brai_hermes_intake',version:'1.0.0',queue:'brai_hermes_intake'});
    const endpoints = {
      hermes: job => bridge.submit('hermes', job), deliver: job => bridge.submit('deliver', job),
      vision: query => describeImage(query, {...bridge, gateway}),
      summary: query => summarizeMaterial(query, {...bridge, gateway}),
      status: async () => {
        const modes = await Promise.all(cfg.gateways.map(async binding => {
          const state = await gateway(binding.botId, 'intake.status', {});
          requireWire(state?.ready === true && state.botId === binding.botId &&
            state.credentialsRef === binding.credentialsRef && ['prepared','active'].includes(state.mode));
          return state.mode;
        }));
        return {ready:true, mode:modes.every(mode => mode === modes[0]) ? modes[0] : 'transition'};
      },
    };
    for (const [key, handler] of Object.entries(endpoints)) {
      service.addEndpoint(key, {subject:subjects[key], handler:async (err, msg) => {
        if (err) return;
        try {
          const result = await handler(msg.data.length ? msg.json() : {});
          msg.respond(Buffer.from(JSON.stringify(result)));
        } catch (failure) {
          if (failure.message === 'INVALID_BRIDGE_MESSAGE') msg.respondError(400, 'INVALID_ARGUMENT');
          else msg.respondError(503, 'DEPENDENCY_UNAVAILABLE');
        }
      }});
    }
    const listening = once(files, 'listening');
    files.listen(cfg.fileListenPort, cfg.fileListenHost);
    await listening;
    for (const binding of cfg.gateways) sessions.push(maintain(binding));
    await nc.flush();
    const closed = nc.closed();
    const result = stop.signal.aborted ? null : await Promise.race([closed, once(stop.signal, 'abort').then(() => null)]);
    if (result instanceof Error) throw result;
  } finally {
    stop.abort();
    process.off('SIGTERM', shutdown); process.off('SIGINT', shutdown);
    for (const peer of peers.values()) peer.close();
    files.close();
    files.closeAllConnections();
    await Promise.allSettled(sessions);
    try { await service?.stop(); } finally { await nc.drain().catch(() => nc.close()); }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.env.HERMES_INTAKE_CONFIG).catch(() => {
    console.error('HERMES_INTAKE_STARTUP_OR_SHUTDOWN_FAILED');
    process.exitCode = 1;
  });
}
