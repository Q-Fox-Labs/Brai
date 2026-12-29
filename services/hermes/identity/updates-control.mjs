// ABOUTME: Связывает запрос обновлений с установленным профилем, его текущим поколением и каналами Auth.
// ABOUTME: Использует доступные возможности справочника и возвращает только безопасные причины отказа.

const known = new Set(['FORBIDDEN','ACCESS_CHANGED','NOT_AVAILABLE','AUTO_DISABLED','NO_PARTIAL_UPDATE',
  'REPLAY_CONFLICT','BUSY','WRONG_CONFIRMATION','STALE_DECISION','EXPIRED_CONFIRMATION',
  'UPGRADE_REQUIRED','UNSUPPORTED_MAJOR','EXPIRED','INVALID_ARGUMENT']);

/** Не использовать тело с ошибкой NATS как успешный ответ. */
export function updateFailure(msg) {
  if (msg.headers?.has('Nats-Service-Error') || msg.headers?.has('Nats-Service-Error-Code')) {
    const code = msg.headers.get('Nats-Service-Error');
    return {problem:known.has(code)?code:'UNAVAILABLE'};
  }
}

/** Запросить личную сводку или решение только после проверки профиля в доверенном процессе. */
export async function profileUpdates(runtime,params,authorize) {
  const {uid,userId,profileId,generation,input} = params;
  if (!Number.isSafeInteger(uid) || uid<=0 || !input || typeof input!=='object' || Array.isArray(input) ||
      typeof userId!=='string' || !userId || typeof profileId!=='string' || !profileId ||
      !Number.isSafeInteger(generation) || generation<0 ||
      Object.keys(params).some(key=>!['uid','userId','profileId','generation','telegramId','input'].includes(key)) ||
      (params.telegramId===undefined && input.op!=='pull')) throw new Error('INVALID_ARGUMENT');
  const verify = async ()=>{
    const active = await authorize(uid);
    if (active.userId!==userId || active.profileId!==profileId || active.generation!==generation)
      throw new Error('FORBIDDEN');
  };
  await verify();
  const {telegramIds:ids} = await runtime.authCall('identity-get',{userId});
  if (!Array.isArray(ids) || ids.some(id=>typeof id!=='string' || !/^[1-9][0-9]{0,19}$/.test(id)))
    throw new Error('FORBIDDEN');
  if (params.telegramId===undefined && !ids.length) return {id:null};
  const telegramId = params.telegramId ?? ids[0];
  if (!ids.includes(telegramId)) throw new Error('FORBIDDEN');
  const context = {userId,profileId,generation,telegramId,capabilities:[]};
  if (input.op==='pull') {
    const result = await runtime.updates({context,input:{op:'pending'}});
    if (result.pending!==true) return {id:null};
  }
  if (['how','news','status','check','propose','pull','claim'].includes(input.op)) {
    const {entries} = await runtime.control.invokeTool(uid,'capabilities_list',{kind:'capability'});
    if (!Array.isArray(entries)) throw new Error('SOURCE_UNAVAILABLE');
    context.capabilities = entries.filter(item=>item.available===true && item.status==='current').map(item=>item.id);
  }
  const answer = await runtime.updates({context,input});
  await verify();
  return input.op==='pull' && answer.id ? {id:answer.id,telegramId} : answer;
}
