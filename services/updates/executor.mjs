// ABOUTME: Выполняет согласованный путь на машине клиента под общей блокировкой с ручным обслуживанием.
// ABOUTME: Пишет намерение до эффекта. Сбой до приёмки возвращает прежний состав либо сохраняет запрет изменений.
import {randomUUID} from 'node:crypto';
import {authorize} from './decisions.mjs';
import {requireUpdate as check, manager} from './policy.mjs';
import {assertBinding, build, exclusive, history, observe, report} from './state.mjs';
import {currentDigest, stage, switchTo, verifyCurrent} from './trees.mjs';

const reasons = {
  ACCESS_CHANGED:'access',FORBIDDEN:'access',REVOKED:'access',POLICY_CHANGED:'policy',STALE_DECISION:'policy',
  WITHDRAWN:'withdrawn',NOT_AVAILABLE:'withdrawn',NO_SPACE:'space',ENOSPC:'space',INCOMPATIBLE:'compatibility',
  BAD_SIGNATURE:'integrity',WRONG_HASH:'integrity',WRONG_SIZE:'integrity',FILE_CHANGED:'integrity',
  WRONG_AUTHORITY:'integrity',OLD_CATALOGUE:'integrity',WRONG_CHANNEL:'integrity',HISTORY_CHANGED:'integrity',
  GATE_BUSY:'busy',BACKUP_FAILED:'backup',HEALTH_FAILED:'health',PROBE_FAILED:'health',ACTIVATION_FAILED:'health',
  NETWORK:'network',CENTRE_UNAVAILABLE:'network',EXPIRED:'network',AUTH_UNAVAILABLE:'network'
};
const interruptedTransfer = new Set(['ABORT_ERR','ECONNABORTED','ECONNREFUSED','ECONNRESET','EHOSTUNREACH',
  'EAI_AGAIN','ENETUNREACH','ENETDOWN','ENOTFOUND','EPIPE','ETIMEDOUT','ERR_STREAM_PREMATURE_CLOSE']);
const beforeHold = new Set(['queued','preparing','waiting']);
const interrupted = new Set(['holding','saved','switching','switched','opening','opened','returning']);

function journal(tx, job, phase, extra={}) {
  const next = {...job,...extra,phase,at:new Date().toISOString()};
  tx.put('steps',{id:next.id,index:next.index,phase,at:next.at,reason:next.reason ?? null,
    current:tx.get('current')},randomUUID());
  return tx.put('operation',next);
}

function advance(state,job,phase,extra) {
  return state.write(tx=>{
    const pending = tx.get('operation');
    check(pending?.id===job.id && pending.phase===job.phase,'OPERATION_CHANGED');
    return journal(tx,job,phase,extra);
  });
}

function close(tx,job,partial=false) {
  const after = tx.get('current');
  const final = {id:job.id,before:job.source,after,at:new Date().toISOString(),partial};
  tx.put('completed',final,job.id);
  tx.put('latest',final);
  tx.delete('operation');
  tx.delete('attention');
  history(tx,1201,job.id,{result:partial?'partial':'accepted',version:build(tx).version,mode:job.mode},
    job.actor.owner);
  return report(tx,job.id,'accepted');
}

function acceptStep(state,job,target) {
  return state.write(tx=>{
    const active = tx.get('operation');
    check(active?.id===job.id && active.phase==='opened' && active.index===job.index,'OPERATION_CHANGED');
    tx.put('current',target.digest);
    tx.put('installed',{id:job.id,index:job.index,version:target.version,digest:target.digest,
      mode:job.mode,at:new Date().toISOString()},job.id+':'+job.index);
    if (job.path.length===job.index+1) return close(tx,job);
    journal(tx,job,'queued',{index:job.index+1,reason:null});
    return report(tx,job.id,'running');
  });
}

function stop(state,job,reason,outcome) {
  return state.write(tx=>{
    if (outcome==='waiting') {
      if (job.reason === reason && job.waiting) {
        tx.put('operation',{...job,phase:'waiting'});
        return;
      }
      journal(tx,job,'waiting',{reason,waiting:true});
      return report(tx,job.id,'waiting',reason);
    }
    const phase = outcome==='help' ? 'help' : job.index ? 'partial' : outcome;
    journal(tx,job,phase,{reason});
    if (phase!=='help' && phase!=='partial') tx.delete('operation');
    const policy = tx.get('policy');
    if (job.mode==='auto' && policy.revision===job.revision && outcome!=='stopped') {
      tx.put('policy',{...policy,revision:policy.revision+1,paused:true});
    }
    tx.put('attention',{id:randomUUID(),operation:job.id,reason,phase});
    const result = {result:outcome,version:build(tx).version,reason,step:job.index+1};
    history(tx,outcome==='rolled_back'?1203:1201,job.id,result,job.actor.owner);
    return report(tx,job.id,outcome,reason);
  });
}

async function verifyGrant(ctx,job) {
  const {state,config,remote,principal} = ctx;
  let document;
  try { document = await remote.catalogue(); }
  catch (error) {
    if (error.code==='REVOKED' || error.code==='FORBIDDEN') throw error;
    check(false,'NETWORK');
  }
  observe(state,config,document);
  const actor = await principal(job.actor.owner);
  return authorize(state,job,actor);
}

// При сомнительном результате предыдущего запуска не повторяем переход на новую версию.
async function recover(ctx,job,reason) {
  const {state,root,host} = ctx;
  const source = build(state);
  const target = build(state,job.path[job.index]);
  try {
    const actual = await currentDigest(root);
    check([source.digest,target.digest].includes(actual),'SOURCE_CHANGED');
    const switched = actual===target.digest || job.phase==='returning';
    await host('hold',job,source);
    if (switched) {
      await host('rollback-safe',job,source);
      if (job.phase!=='returning') job = advance(state,job,'returning',{reason});
      if (actual!==source.digest) await switchTo(root,source,actual);
      await host('restore',job,source);
    }
    await verifyCurrent(root,source);
    await host('health',job,source);
    await host('open',job,source);
    await host('probe',job,source);
    return stop(state,job,reason,switched?'rolled_back':'failed');
  } catch {
    try { await host('hold',job,source); } catch { /* Независимый журнал сохраняет запрет. */ }
    return stop(state,job,'recovery','help');
  }
}

async function finishPartial(ctx,job) {
  const {state,root,host,principal} = ctx;
  try {
    const actor = await principal(job.actor.owner);
    check(manager(actor) && actor.generation===job.actor.generation && actor.profileId===job.actor.profileId &&
      actor.id===job.actor.owner && state.get('policy').revision===job.revision,'ACCESS_CHANGED');
    const actual = build(state);
    await verifyCurrent(root,actual);
    await host('health',job,actual);
    await host('probe',job,actual);
    return state.write(tx=>close(tx,job,true));
  } catch (error) {
    return stop(state,job,reasons[error.code] ?? 'recovery','stopped');
  }
}

async function step(ctx,job) {
  const {state,root,host,remote} = ctx;
  const source = build(state);
  try {
    await verifyCurrent(root,source);
  } catch {
    return stop(state,job,'integrity','help');
  }
  try {
    const target = await verifyGrant(ctx,job);
    if (job.phase==='queued' && !job.index) state.write(tx=>report(tx,job.id,'running'));
    job = advance(state,job,'preparing');
    const cost = await stage(root,target,source,async (item,file)=>{
      try { return await remote.download(item,file); }
      catch (error) {
        if (interruptedTransfer.has(error.code) || error.name==='AbortError') check(false,'NETWORK');
        throw error;
      }
    });
    await host('preflight',job,target);
    await verifyGrant(ctx,job);
    job = advance(state,job,'holding',{cost});
    await host('hold',job,source);
    await host('snapshot',job,source);
    await host('verify-backup',job,source);
    job = advance(state,job,'saved');
    await verifyCurrent(root,source);
    job = advance(state,job,'switching');
    await switchTo(root,target,source.digest,()=>verifyGrant(ctx,job));
    job = advance(state,job,'switched');
    await host('activate',job,target);
    await verifyCurrent(root,target);
    await host('health',job,target);
    job = advance(state,job,'opening');
    await host('open',job,target);
    job = advance(state,job,'opened');
    await host('probe',job,target);
    await verifyCurrent(root,target);
    return acceptStep(state,job,target);
  } catch (error) {
    const reason = reasons[error.code] ?? 'internal';
    if (!beforeHold.has(job.phase)) return recover(ctx,job,reason);
    if (['network','busy'].includes(reason)) return stop(state,job,reason,'waiting');
    return stop(state,job,reason,['policy','access','withdrawn'].includes(reason)?'stopped':'failed');
  }
}

/** Возобновить одну операцию. Каждый промежуточный результат проверяется до следующего шага. */
export async function drive(ctx) {
  const {state,config} = ctx;
  return exclusive(state.directory,async()=>{
    assertBinding(state,config);
    check(ctx.root === config.programRoot,'WRONG_INSTALLATION');
    let result;
    while (true) {
      const job = state.get('operation');
      if (!job || job.phase==='help' || job.phase==='partial') return result;
      if (interrupted.has(job.phase)) return recover(ctx,job,job.reason ?? 'recovery');
      if (job.phase==='finishing') return finishPartial(ctx,job);
      check(beforeHold.has(job.phase),'RECOVERY_REQUIRED');
      result = await step(ctx,job);
      const next = state.get('operation');
      if (next?.id!==job.id || next.index!==job.index+1 || next.phase!=='queued') return result;
    }
  });
}

/** Закрыть состояние помощи, когда оператор уже вернул и проверил последний принятый состав. */
export async function reconcile({state,host,config},operation) {
  return exclusive(state.directory,async()=>{
    assertBinding(state,config);
    const job = state.get('operation');
    check(job?.phase==='help' && job.id===operation,'OPERATION_CHANGED');
    const current = build(state);
    await verifyCurrent(config.programRoot,current);
    await host('health',job,current);
    await host('probe',job,current);
    await verifyCurrent(config.programRoot,current);
    return stop(state,job,'recovery','stopped');
  });
}
