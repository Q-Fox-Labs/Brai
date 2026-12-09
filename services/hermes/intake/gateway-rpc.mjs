// ABOUTME: Соединяет доверенный Telegram ingress с мостом через его Unix-сокет.
// ABOUTME: Размер кадра и число одновременных запросов совпадают с identity/ipc.py.
import {createConnection} from 'node:net';
import {lstat} from 'node:fs/promises';
import {dirname, isAbsolute, normalize} from 'node:path';
import {randomUUID} from 'node:crypto';

export const MAX_FRAME = 1024 * 1024;
const MAX_INFLIGHT = 64;
const unavailable = () => new Error('GATEWAY_UNAVAILABLE');

async function socketIdentity({socket, ingressUid, bridgeGid}) {
  if (!isAbsolute(socket) || normalize(socket) !== socket) throw unavailable();
  for (let path = dirname(socket); ; path = dirname(path)) {
    const directory = await lstat(path);
    if (!directory.isDirectory() || ![0, ingressUid].includes(directory.uid) || (directory.mode & 0o022)) {
      throw unavailable();
    }
    if (dirname(path) === path) break;
  }
  const file = await lstat(socket);
  if (!file.isSocket() || file.uid !== ingressUid || file.gid !== bridgeGid || (file.mode & 0o777) !== 0o660) {
    throw unavailable();
  }
  return [file.dev, file.ino];
}

/** Состояние привязано к одному соединению. Повторы принимает владелец операции. */
export class GatewayPeer {
  #pending = new Map();
  #incoming = 0;
  #buffer = Buffer.alloc(0);
  #closed = false;

  constructor(stream, dispatch) {
    this.stream = stream;
    this.dispatch = dispatch;
    this.closed = new Promise(resolve => stream.once('close', () => {
      this.#closed = true;
      for (const pending of this.#pending.values()) pending.reject(unavailable());
      this.#pending.clear();
      resolve();
    }));
    stream.on('error', () => stream.destroy());
    stream.on('data', bytes => this.#read(bytes));
  }

  #send(message) {
    const frame = Buffer.from(JSON.stringify(message) + '\n');
    if (frame.length > MAX_FRAME || this.#closed || this.stream.destroyed) throw unavailable();
    this.stream.write(frame);
  }

  #read(chunk) {
    try {
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf(10, start);
        const fragment = chunk.subarray(start, end === -1 ? chunk.length : end);
        if (this.#buffer.length + fragment.length >= MAX_FRAME) throw unavailable();
        this.#buffer = Buffer.concat([this.#buffer, fragment]);
        if (end === -1) break;
        const frame = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(this.#buffer));
        this.#buffer = Buffer.alloc(0);
        if (!frame || frame.jsonrpc !== '2.0' || typeof frame.id !== 'string') throw unavailable();
        if (Object.hasOwn(frame, 'method')) {
          if (typeof frame.method !== 'string' || !frame.params || typeof frame.params !== 'object' ||
              Array.isArray(frame.params) || this.#incoming >= MAX_INFLIGHT) throw unavailable();
          this.#handle(frame).catch(() => this.stream.destroy());
        } else {
          const pending = this.#pending.get(frame.id);
          if (pending) {
            this.#pending.delete(frame.id);
            if (!frame.error && Object.hasOwn(frame, 'result')) pending.resolve(frame.result);
            else pending.reject(unavailable());
          }
        }
        start = end + 1;
      }
    } catch { this.stream.destroy(); }
  }

  async #handle({method, params, id}) {
    this.#incoming++;
    try {
      const result = await this.dispatch(method, params);
      this.#send({jsonrpc:'2.0', id, result});
    } catch {
      this.#send({jsonrpc:'2.0', id, error:{code:-32603, message:'Operation unavailable'}});
    } finally { this.#incoming--; }
  }

  call(method, params, timeoutMs) {
    if (this.#closed || this.stream.destroyed || this.#pending.size >= MAX_INFLIGHT) return Promise.reject(unavailable());
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(unavailable());
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: value => {clearTimeout(timer); resolve(value);},
        reject: error => {clearTimeout(timer); reject(error);},
      });
      try { this.#send({jsonrpc:'2.0', id, method, params}); }
      catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error);
      }
    });
  }

  close() { this.stream.destroy(); }
}

export async function connectGateway(binding, dispatch, signal) {
  const before = await socketIdentity(binding);
  const stream = createConnection({path:binding.socket, signal});
  try {
    await new Promise((resolve, reject) => {
      stream.once('connect', resolve);
      stream.once('error', reject);
    });
    const after = await socketIdentity(binding);
    if (stream.destroyed || before[0] !== after[0] || before[1] !== after[1]) throw unavailable();
    return new GatewayPeer(stream, dispatch);
  } catch (error) {
    stream.destroy();
    throw error;
  }
}
