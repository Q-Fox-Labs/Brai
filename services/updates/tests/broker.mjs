// ABOUTME: Готовит отдельный транспорт с минимальными правами для проверок клиентского агента.
// ABOUTME: Использует локальный процесс с одноразовыми настройками и не подключается к штатным брокерам.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {connect} from 'nats';

export const subject = 'brai.updates.v1.profile';
export const auth = 'brai.auth.v2.identity-get';
export const audit = 'brai.history.v1.append.service_updates';
export const ingest = 'brai.alerts.v1.ingest';
export const deadline = {timeout:3000};

/** Поднять отдельный NATS с JetStream, временными паролями и разрешениями только для агента. */
export async function broker(t,dir) {
  const credentials = {user:'updates',password:randomUUID()};
  const permissions = {
    publish:{allow:[auth,audit,ingest]},
    subscribe:{allow:[subject,'_INBOX.brai_updates.>',...['PING','STATS','INFO'].flatMap(verb=>
      ['$SRV.'+verb,'$SRV.'+verb+'.brai_updates','$SRV.'+verb+'.brai_updates.*'])]},
    allow_responses:true
  };
  const file = join(dir,'nats.conf');
  const peer = {user:'ingress',password:randomUUID()};
  writeFileSync(file,JSON.stringify({authorization:{users:[peer,{...credentials,permissions}]}}),{mode:0o600});
  const proc = spawn(process.env.BRAI_UPDATES_NATS,['-a','127.0.0.1','-p','-1','-js','-sd',join(dir,'streams'),'-c',file],
    {stdio:['ignore','ignore','pipe']});
  let sender;
  t.after(async()=>{
    await sender?.close();
    if (proc.exitCode===null && proc.signalCode===null) {
      const exit = once(proc,'exit');
      proc.kill('SIGTERM');
      await exit;
    }
  });
  let port;
  const lines = createInterface({input:proc.stderr});
  for await (const line of lines) {
    const match = line.match(/Listening for client connections on [^ ]*:(\d+)/);
    if (match) port=Number(match[1]);
    if (line.includes('Server is ready')) break;
    if (line.includes('[FTL]')) throw Error('Ошибка запуска сервера NATS');
  }
  assert.ok(port);
  const servers = ['nats://127.0.0.1:'+port];
  sender = await connect({servers,user:peer.user,pass:peer.password});
  return {sender,config:{...credentials,servers,timeoutMs:deadline.timeout}};
}
