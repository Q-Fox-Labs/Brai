// ABOUTME: Принимает единственный закрытый subject от Hermes и получает актуальную идентичность у Auth.
// ABOUTME: History подтверждает событие по ID, Alerts подтверждает приём у JetStream отдельно от Telegram.
import {readFileSync} from 'node:fs';
import {connect,credsAuthenticator} from 'nats';
import {requireUpdate as check} from './policy.mjs';
import {profile} from './profile.mjs';

const name = 'brai_updates';
const bytes = object=>Buffer.from(JSON.stringify(object));
const decode = data=>JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(data));
const errors = new Map([
  ['INVALID_ARGUMENT',400],['FORBIDDEN',403],['ACCESS_CHANGED',403],['NOT_AVAILABLE',409],
  ['AUTO_DISABLED',409],['NO_PARTIAL_UPDATE',409],['REPLAY_CONFLICT',409],['BUSY',409],
  ['WRONG_CONFIRMATION',409],['STALE_DECISION',409],['EXPIRED_CONFIRMATION',409],
  ['UPGRADE_REQUIRED',409],['UNSUPPORTED_MAJOR',409],['EXPIRED',409],['RECOVERY_REQUIRED',503],
  ['AUTH_UNAVAILABLE',503],['CENTRE_UNAVAILABLE',503]
]);

/** Подключить отдельную служебную учётную запись без наследования доступа от личного агента. */
export async function connectUpdates(config) {
  const {servers,credsFile,user,password,caFile,timeoutMs} = config;
  check(Array.isArray(servers) && servers.length && Number.isSafeInteger(timeoutMs) && timeoutMs>0);
  check(credsFile ? !user && !password : user && password);
  return connect({servers,timeout:timeoutMs,name,inboxPrefix:'_INBOX.brai_updates',maxReconnectAttempts:-1,
    ...(credsFile?{authenticator:credsAuthenticator(readFileSync(credsFile))}:{user,pass:password}),
    ...(caFile?{tls:{caFile}}:{})});
}

/** Построить адаптеры с проверкой ошибок сервисов до разбора тела ответа. */
export function dependencies(nc,timeout) {
  const js = nc.jetstream({timeout});
  async function wire(subject,input) {
    const msg = await nc.request(subject,bytes(input),{timeout});
    check(!msg.headers?.has('Nats-Service-Error') && !msg.headers?.has('Nats-Service-Error-Code'),
      'DEPENDENCY_UNAVAILABLE');
    return decode(msg.data);
  }
  return {
    async principal(id) {
      try {
        const reply = await wire('brai.auth.v2.identity-get',{userId:id});
        const user = reply.user;
        if (user===null) return null;
        check(user.id===id && Number.isSafeInteger(user.generation) && user.generation>=0 &&
          typeof user.status==='string' && Array.isArray(reply.telegramIds),'AUTH_UNAVAILABLE');
        return {id,active:user.status==='active' && Boolean(user.profileId),generation:user.generation,
          role:user.role,profileId:user.profileId,telegramIds:reply.telegramIds};
      } catch { check(false,'AUTH_UNAVAILABLE'); }
    },
    async append(event) {
      const {event:receipt} = await wire('brai.history.v1.append.service_updates',event);
      check(receipt?.id===event.id && receipt.source==='service_updates','INVALID_RECEIPT');
    },
    async alert(event) {
      const ack = await js.publish('brai.alerts.v1.ingest',bytes(event),{msgID:event.id});
      check(ack.stream==='BRAI_ALERTS_INGEST_V1' && ack.seq>0,'INVALID_RECEIPT');
    }
  };
}

async function receive(ctx,msg) {
  try {
    let body;
    try {body = decode(msg.data);} catch {check(false);}
    const result = await profile(ctx,body);
    msg.respond(bytes(result));
  } catch (error) {
    const status = errors.get(error.code);
    const code = status ? error.code : 'UNAVAILABLE';
    msg.respondError(status ?? 503,code,bytes({code,retryable:!status || status===503}));
  }
}

/** Остановить приём новых команд до закрытия журнала, дождаться всех уже принятых. */
export async function serveProfiles(ctx,nc) {
  const svc = await nc.services.add({name,queue:name,version:'1.0.0'});
  const running = new Set();
  svc.addEndpoint('profile',{subject:'brai.updates.v1.profile',queue:name,handler(error,msg) {
    if (error) return;
    const request = receive(ctx,msg);
    running.add(request);
    void request.finally(()=>running.delete(request)).catch(()=>{});
  }});
  await nc.flush();
  return async ()=>{
    await svc.stop();
    await Promise.allSettled([...running]);
  };
}
