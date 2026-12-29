// ABOUTME: Связывает одноразовое решение человека с профилем, точным путём и редакцией настроек.
// ABOUTME: Проверки повторяются перед каждым шагом. Изменённая роль приостанавливает фоновый режим.
import {randomBytes, randomUUID} from 'node:crypto';
import {autoAllowed, inWindow, manager, numbers, offers, permits, plans, requireUpdate as check,
  sameLine} from './policy.mjs';
import {canonical} from './trust.mjs';
import {build, history, manual, once} from './state.mjs';

const installs = ['install','upgrade'];
const targets = [...installs,'defer'];
const settings = ['enable','disable','pause','resume','allow','window'];
const identity = user => ({owner:user.id,profileId:user.profileId,generation:user.generation});
const signed = (grant,user) => manager(user) && user.id === grant.owner &&
  user.profileId === grant.profileId && user.generation === grant.generation;
const matches = (current,target) => current.recipe === target.recipe && current.platform === target.platform;

/** Выбрать совместимые предложения последнего каталога. Для отложенного выпуска автоматический путь закрыт. */
export function available(state,{automatic=false}={}) {
  const current = build(state);
  const {builds,expires} = state.get('catalogue');
  if (!(Date.parse(expires)>Date.now())) return {};
  const blocked = automatic ? state.get('policy').deferred : null;
  return offers(current,builds,item=>matches(current,item) && item.digest!==blocked);
}

function select(tx,action,version) {
  const current = build(tx);
  const {builds,expires} = tx.get('catalogue');
  check(Date.parse(expires)>Date.now(),'EXPIRED');
  const path = plans(current,builds,item=>matches(current,item)).find(p=>p.at(-1).version===version);
  check(path,'NOT_AVAILABLE');
  if (!sameLine(current,path)) {
    const first = available(tx).upgrade?.at(-1);
    check(first && numbers(first.version)[0] === numbers(version)[0],'UNSUPPORTED_MAJOR');
    check(['defer','upgrade'].includes(action),'UPGRADE_REQUIRED');
  } else check(action!=='upgrade','WRONG_CONFIRMATION');
  return path.map(item=>item.digest);
}

/** Выдать подтверждение для личного канала. Состав, автор и срок не приходят из текста подтверждения. */
export function propose(state,user,requestId,choice,lifetimeMs) {
  check(manager(user) && user.telegramId,'FORBIDDEN');
  check(Number.isSafeInteger(lifetimeMs) && lifetimeMs>0 && typeof requestId==='string' && requestId);
  const {action,version,window} = choice;
  check([...settings,...targets,'finish'].includes(action));
  check(targets.includes(action) === Boolean(version));
  if (action==='window') {
    check(window===null || Array.isArray(window));
    inWindow(window,new Date());
  } else check(window===undefined);
  const actor = {...identity(user),telegramId:user.telegramId};
  return state.write(tx=>once(tx,'propose:'+requestId,{actor,choice},()=>{
    const current = build(tx);
    const path = targets.includes(action) ? select(tx,action,version) : [];
    const active = tx.get('operation');
    if (action==='finish') check(active?.phase==='partial','NO_PARTIAL_UPDATE');
    if (installs.includes(action) && active) {
      check(active.path.at(-1)===path.at(-1),'BUSY');
      return {existing:active.id};
    }
    const ticket = randomBytes(16).toString('hex');
    const expiry = Date.now()+lifetimeMs;
    const expires = path.length ? Math.min(expiry,Date.parse(tx.get('catalogue').expires)) : expiry;
    const grant = {ticket,actor,requestId,source:current.digest,path,epoch:tx.get('epoch'),expires,action,
      revision:tx.get('policy').revision,window:window ?? null,operation:active?.id ?? null};
    tx.put('tickets',grant,ticket);
    return grant;
  }));
}

function enqueue(tx,actor,path,mode,revision) {
  const active = tx.get('operation');
  if (active) {
    check(path.at(-1) === active.path.at(-1),'BUSY');
    return active;
  }
  const job = {id:randomUUID(),mode,revision,actor,source:tx.get('current'),path,index:0,
    phase:'queued',epoch:tx.get('epoch')};
  return tx.put('operation',job);
}

function settingsFor(old,grant) {
  const {action,actor,path,window} = grant;
  const next = {...old,revision:old.revision+1};
  if (action==='disable') return {...manual(next.revision),window:old.window,deferred:old.deferred};
  if (action==='defer') next.deferred = path.at(-1);
  if (action==='allow') next.deferred = null;
  if (action==='pause') next.paused = true;
  if (action==='window') next.window = window;
  if (action==='resume') check(old.enabled,'AUTO_DISABLED');
  if (['resume','enable'].includes(action)) Object.assign(next,actor,{enabled:true,paused:false});
  return next;
}

/** Погасить подтверждение и записать новую политику или намерение установки неделимо. */
export function confirm(state,user,requestId,ticket) {
  check(manager(user) && user.telegramId,'FORBIDDEN');
  check(typeof requestId==='string' && requestId && typeof ticket==='string' && /^[a-f0-9]{32}$/.test(ticket));
  const actor = {...identity(user),telegramId:user.telegramId};
  return state.write(tx=>once(tx,'confirm:'+requestId,{actor,ticket},()=>{
    const grant = tx.get('tickets',ticket);
    check(grant && grant.epoch===tx.get('epoch') && grant.expires>Date.now(),'EXPIRED_CONFIRMATION');
    check(canonical(grant.actor)===canonical(actor),'FORBIDDEN');
    const old = tx.get('policy');
    check(tx.get('current')===grant.source && old.revision===grant.revision,'STALE_DECISION');
    const {action,path} = grant;
    if (path.length) {
      const version = build(tx,path.at(-1)).version;
      check(canonical(path) === canonical(select(tx,action,version)),'STALE_DECISION');
    }
    tx.delete('tickets',ticket);
    let next = settingsFor(old,grant);
    let operation = null;
    if (installs.includes(action)) {
      check(!tx.get('operation'),'BUSY');
      operation = enqueue(tx,actor,path,'manual',next.revision).id;
    } else if (action==='finish') {
      const pending = tx.get('operation');
      check(pending?.id===grant.operation && pending?.phase==='partial','NO_PARTIAL_UPDATE');
      operation = tx.put('operation',{...pending,phase:'finishing',actor,revision:next.revision}).id;
    }
    tx.put('policy',next);
    history(tx,1301,operation ?? tx.get('binding').installationId,{action,revision:next.revision},user.id);
    return {action,revision:next.revision,operation};
  }));
}

/** Выбрать автоматический путь только с актуальным разрешением внутри текущей большой версии. */
export function schedule(state,user,expectedRevision,now=new Date()) {
  return state.write(tx=>{
    const policy = tx.get('policy');
    if (tx.get('operation') || policy.revision!==expectedRevision || !policy.enabled || policy.paused) return null;
    if (!signed(policy,user)) {
      const revision = policy.revision+1;
      tx.put('policy',{...policy,paused:true,revision});
      history(tx,1301,tx.get('binding').installationId,{action:'access_changed',revision});
      tx.put('attention',{id:randomUUID(),reason:'access'});
      return null;
    }
    const path = available(tx,{automatic:true}).inside;
    if (!autoAllowed(build(tx),path,policy,user,now)) return null;
    return enqueue(tx,identity(user),path.map(item=>item.digest),'auto',policy.revision);
  });
}

/** Проверить действующее право и все оставшиеся рёбра планируемого перехода. */
export function authorize(state,job,user,now=new Date()) {
  const policy = state.get('policy');
  check(signed(job.actor,user),'ACCESS_CHANGED');
  check(job.epoch===state.get('epoch') && policy.revision===job.revision,'STALE_DECISION');
  check(Date.parse(state.get('catalogue').expires)>now.getTime(),'EXPIRED');
  const source = build(state);
  check(source.digest === (job.index ? job.path[job.index-1] : job.source),'SOURCE_CHANGED');
  const steps = job.path.slice(job.index).map(digest=>build(state,digest));
  check(steps.length,'INVALID_PLAN');
  let previous = source;
  for (const step of steps) {
    check(!step.withdrawn,'WITHDRAWN');
    check(matches(previous,step) && permits(previous,step),'INCOMPATIBLE');
    previous = step;
  }
  if (job.mode==='auto') check(autoAllowed(source,steps,policy,user,now),'POLICY_CHANGED');
  return steps[0];
}
