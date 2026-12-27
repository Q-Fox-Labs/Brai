// ABOUTME: Выполняет только исходящие запросы к закреплённому HTTPS-центру без переадресаций.
// ABOUTME: Файлы идут потоком. Перед принятием проверяются длина и отпечаток из подписанной описи.
import {request} from 'node:https';
import {createHash} from 'node:crypto';
import {createWriteStream} from 'node:fs';
import {pipeline} from 'node:stream/promises';
import {requireUpdate as check} from './policy.mjs';

const errors = new Map([[400,'BAD_REQUEST'],[413,'BAD_REQUEST'],[401,'REVOKED'],[403,'FORBIDDEN'],[404,'NOT_AVAILABLE'],[409,'REPLAY_CONFLICT']]);

async function json(response, limit) {
  check(response.headers['content-type']?.split(';')[0] === 'application/json', 'BAD_RESPONSE');
  const chunks = [];
  let length = 0;
  for await (const chunk of response) {
    length += chunk.length;
    check(length <= limit, 'BAD_RESPONSE');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(chunks)));
}

/** Адрес, привязка и ограничения сети принадлежат установке, а не вызывающей стороне. */
export function transport({origin,installationId,token,ca,timeoutMs,maxResponseBytes}) {
  const url = new URL(origin);
  check(url.protocol === 'https:' && url.origin === origin && !url.username && !url.password, 'INVALID_ORIGIN');
  check([timeoutMs,maxResponseBytes].every(n => Number.isSafeInteger(n) && n > 0));
  check(typeof token === 'string' && /^[\w-]{43}$/.test(token) && /^[a-f0-9-]+$/.test(installationId));
  async function call(path, read, body) {
    const response = await new Promise((resolve, reject) => {
      const req = request(origin + '/updates/v1/' + path,{
        method:body ? 'POST' : 'GET', ca, rejectUnauthorized:true,
        headers:{Authorization:'Bearer ' + installationId + '.' + token,
          ...(body ? {'Content-Type':'application/json'} : {})},
        signal:AbortSignal.timeout(timeoutMs)
      },resolve);
      req.on('error',reject);
      req.end(body && JSON.stringify(body));
    });
    try {
      check(response.statusCode === 200, errors.get(response.statusCode) ?? 'CENTRE_UNAVAILABLE');
      return await read(response);
    } finally {
      if (!response.complete) response.destroy();
    }
  }
  const parse = response => json(response,maxResponseBytes);
  return {
    catalogue: () => call('catalogue',parse),
    async report(event) {
      check(event.installationId === installationId, 'FORBIDDEN');
      const result = await call('receipts',parse,event);
      check(result.installationId === installationId && result.operation === event.operation
        && result.sequence === event.sequence, 'INVALID_RECEIPT');
      return result;
    },
    async download(item, destination) {
      check(/^[a-f0-9]{64}$/.test(item.sha256) && Number.isSafeInteger(item.size) && item.size >= 0, 'INVALID_FILE');
      return call('packages/' + item.sha256, async response => {
        check(response.headers['content-length'] === String(item.size), 'WRONG_SIZE');
        const hash = createHash('sha256');
        let size = 0;
        await pipeline(response, async function* (source) {
          for await (const bytes of source) {
            size += bytes.length;
            check(size <= item.size, 'WRONG_SIZE');
            hash.update(bytes);
            yield bytes;
          }
        },createWriteStream(destination,{flags:'wx',mode:0o400,flush:true}));
        check(size === item.size && hash.digest('hex') === item.sha256, 'WRONG_HASH');
        return size;
      });
    }
  };
}
