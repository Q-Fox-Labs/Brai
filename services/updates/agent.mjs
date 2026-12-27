// ABOUTME: Запускает фоновую сверку независимо от личных диалогов, с немедленной реакцией на решение.
// ABOUTME: Одновременно работает один проход. Доступ к сети и подтверждение установки — отдельные события.
import {schedule} from './decisions.mjs';
import {drive} from './executor.mjs';
import {flush} from './news.mjs';
import {requireUpdate as check} from './policy.mjs';
import {assertBinding,observe} from './state.mjs';

async function checkChannel({state,config,remote}) {
  try {
    observe(state,config,await remote.catalogue());
    state.write(tx=>tx.put('connection',{offline:false,at:new Date().toISOString()}));
    return true;
  } catch (error) {
    const blocked = ['REVOKED','FORBIDDEN'].includes(error.code);
    const previous = state.get('connection');
    if (!previous?.offline || blocked && !previous.blocked) {
      state.write(tx=>tx.put('connection',{offline:true,blocked,at:new Date().toISOString()}));
    }
    return false;
  }
}

/** Восстановить прерванный шаг без ожидания внешней сети. Контроллер всегда помнит фактическую ссылку. */
export async function recoverInterrupted(ctx) {
  assertBinding(ctx.state,ctx.config);
  const active = ctx.state.get('operation');
  if (active && !['queued','preparing','waiting','partial','help','finishing'].includes(active.phase)) {
    return drive(ctx);
  }
}

/** Создать один планировщик для установленной копии. Интервал задаёт оператор, закрытие ждёт безопасной точки. */
export function agent(context) {
  const {state,config,principal} = context;
  check(Number.isSafeInteger(config.pollMs) && config.pollMs>0 && config.pollMs<=2**31-1);
  assertBinding(state,config);
  let timer,active,query,requested=false,stopped=false;
  const ctx = {...context,wake,check:()=>{
    if (!query) query = checkChannel(context).finally(()=>{query=undefined;});
    return query;
  }};
  async function cycle() {
    assertBinding(state,config);
    const pending = state.get('operation');
    if (pending && !['partial','help'].includes(pending.phase)) {
      await drive(ctx);
    } else if (await ctx.check()) {
      const policy = state.get('policy');
      if (!pending && policy.enabled && !policy.paused) {
        const user = await principal(policy.owner);
        if (schedule(state,user,policy.revision)) await drive(ctx);
      }
    }
  }
  async function work() {
    try {
      do {
        requested=false;
        try { await cycle(); }
        catch (error) {
          if (error.code==='RECOVERY_REQUIRED') throw error;
          if (error.code!=='BUSY') console.error('UPDATE_CHECK_UNAVAILABLE');
        }
        await flush(ctx);
      } while (requested && !stopped);
    } finally {
      active=undefined;
      if (!stopped) timer=setTimeout(wake,config.pollMs);
    }
  }
  function wake() {
    if (stopped) return;
    clearTimeout(timer);
    if (active) requested=true;
    else active=work().catch(()=>console.error('UPDATE_AGENT_UNAVAILABLE'));
    return active;
  }
  return {
    ctx,wake,
    async stop() {
      stopped=true;
      clearTimeout(timer);
      await Promise.all([active,query]);
    }
  };
}
