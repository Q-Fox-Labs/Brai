// ABOUTME: Обрабатывает узкие команды личного канала. Право и поколение берёт из Auth на каждом вызове.
// ABOUTME: Агенту доступны текстовые сведения о выпуске и решения человека, без команд машины и секретов.
import Ajv from 'ajv';
import schema from './schemas/messages.schema.json' with {type:'json'};
import {available,confirm,propose} from './decisions.mjs';
import {acknowledge,claim,latestNews,pending,problems,pull} from './news.mjs';
import {manager, news, requireUpdate as check} from './policy.mjs';
import {assertBinding,build} from './state.mjs';

const ajv = new Ajv({strict:true});
ajv.addSchema(schema);
const valid = ajv.getSchema(schema.$id+'#/definitions/request');

function preview(source,path,user) {
  const target = path.at(-1);
  const description = news(source,target,user);
  const lines = ['Переход '+[source,...path].map(item=>item.version).join(' → ')];
  for (const card of description) lines.push('• '+card.summary);
  for (const step of path) {
    lines.push(...[step.summary,step.admin,step.downtime && 'Перерыв — '+step.downtime,
      step.requirements && 'Условия — '+step.requirements].filter(Boolean));
  }
  return lines.join('\n');
}

const minute = n=>[Math.floor(n/60),n%60].map(value=>String(value).padStart(2,'0')).join(':');
const windowName = w=>w?minute(w[0])+'–'+minute(w[1])+' UTC':'без ограничения по времени';
const labels = {
  enable:'Включить автообновление в пределах текущей основной версии',
  disable:'Выключить автообновление',pause:'Приостановить автообновление',
  resume:'Возобновить автообновление',allow:'Снять отсрочку',finish:'Завершить на текущей версии',
  install:'Установить обновление',upgrade:'Перейти на новую основную версию',
  defer:'Отложить обновление',window:'Изменить окно обслуживания'
};

function question(state,user,grant) {
  if (grant.existing) return 'Этот переход уже начат. Напишите «Обновления», чтобы узнать состояние.';
  const source = build(state,grant.source);
  const path = grant.path.map(digest=>build(state,digest));
  const lines = [labels[grant.action]+'?'];
  if (path.length) lines.push(preview(source,path,user));
  if (grant.action==='upgrade') lines.push('Автообновление не даёт разрешения на смену основной версии.');
  if (grant.action==='finish') lines.push('Итоговая версия '+source.version+'.');
  if (grant.action==='window') lines.push(windowName(grant.window));
  if (['install','upgrade'].includes(grant.action)) {
    lines.push('На время установки вход может быть закрыт. При сбое агент проверит возможность возврата.');
  }
  lines.push('Ответьте «Подтверждаю» на это сообщение.','Решение Brai '+grant.ticket);
  return lines.join('\n\n');
}

function status(state,user) {
  const source = build(state);
  if (!manager(user)) return 'Установлен Brai '+source.version+'. Напишите «Что нового?» или «Как попробовать?».';
  const {channel} = state.get('binding');
  const policy = state.get('policy'), op = state.get('operation');
  const {inside,upgrade} = available(state);
  const lines = ['Brai '+source.version+' · '+channel];
  lines.push('Автообновление '+(!policy.enabled ? 'выключено' : policy.paused ? 'приостановлено' : 'включено')+
    ' · '+windowName(policy.window));
  if (policy.deferred) lines.push('Отложена версия '+build(state,policy.deferred).version+'.');
  if (source.withdrawn) lines.push('Установленная версия отозвана. '+source.warning);
  if (op) {
    lines.push('Цель '+build(state,op.path.at(-1)).version+'. Шаг '+(op.index+1)+' из '+op.path.length+'.');
    if (op.phase==='help') lines.push('Состояние не подтверждено. Нужна помощь оператора.');
    else if (op.phase==='partial') lines.push('Подтверждён промежуточный выпуск. Напишите «Завершить на текущей версии».');
    else if (op.phase==='waiting') lines.push('Ожидание. '+(problems[op.reason] ?? ''));
    else lines.push('Идёт обновление.');
  }
  const attention = state.get('attention');
  if (attention) lines.push(problems[attention.reason]);
  if (state.get('connection')?.offline) lines.push('Центр недоступен. Показаны последние проверенные сведения.');
  if (Date.parse(state.get('catalogue').expires)<=Date.now()) lines.push('Срок действия каталога истёк.');
  else if (!op) {
    if (inside) lines.push(preview(source,inside,user)+'\n«Установить '+inside.at(-1).version+'»');
    if (upgrade) lines.push(preview(source,upgrade,user)+'\nТолько с отдельным согласием. «Перейти на '+upgrade.at(-1).version+'»');
    if (inside || upgrade) lines.push('Для отсрочки напишите «Отложить '+(inside ?? upgrade).at(-1).version+'».');
    else lines.push('Подходящих обновлений в каталоге нет.');
  }
  lines.push('Команды для этой копии',
    '«Проверить обновления»',
    policy.enabled?'«Выключить автообновление»':'«Включить автообновление»',
    policy.enabled && (policy.paused?'«Возобновить автообновление»':'«Приостановить автообновление»'),
    policy.deferred && '«Снять отсрочку»','«Окно обновлений ЧЧ:ММ–ЧЧ:ММ UTC»','«Снять окно обновлений»');
  return lines.filter(Boolean).join('\n\n');
}

async function owner(ctx,context) {
  const user = await ctx.principal(context.userId);
  check(user?.active && user.id===context.userId && user.profileId===context.profileId &&
    user.generation===context.generation && user.telegramIds?.includes(context.telegramId) &&
    ['creator','admin','user','guest'].includes(user.role),'FORBIDDEN');
  return {...user,telegramId:context.telegramId,capabilities:context.capabilities};
}

/** Обслужить только запрос доверенного ingress с проверенной личной привязкой. */
export async function profile(ctx,request) {
  assertBinding(ctx.state,ctx.config);
  check(valid(request));
  const {context,input} = request;
  const {state} = ctx;
  let user = await owner(ctx,context);
  switch (input.op) {
    case 'news':
    case 'how': return {text:latestNews(state,user,input.op==='how')};
    case 'status': return {text:status(state,user)};
    case 'pending': return {pending:pending(state,user)};
    case 'pull': return pull(state,user);
    case 'claim': return claim(state,user,input.id);
    case 'ack': return acknowledge(state,user,input);
  }
  check(manager(user),'FORBIDDEN');
  if (input.op==='check') {
    await ctx.check();
    user = await owner(ctx,context);
    check(manager(user),'FORBIDDEN');
    return {text:status(state,user)};
  }
  const id = JSON.stringify([user.id,user.telegramId,input.requestId]);
  if (input.op==='propose') {
    const grant = propose(state,user,id,input.choice,ctx.config.confirmationTtlMs);
    return {text:question(state,user,grant)};
  }
  if (input.op==='bind') {
    return state.write(tx=>{
      const grant = tx.get('tickets',input.ticket);
      check(grant && grant.epoch===tx.get('epoch') && grant.expires>Date.now(),'EXPIRED_CONFIRMATION');
      check(grant.actor.owner===user.id && grant.actor.telegramId===user.telegramId &&
        grant.actor.profileId===user.profileId && grant.actor.generation===user.generation,'FORBIDDEN');
      check(grant.requestId===id,'WRONG_CONFIRMATION');
      const old = tx.get('prompts',input.ticket);
      check(!old || old===input.promptId,'REPLAY_CONFLICT');
      tx.put('prompts',input.promptId,input.ticket);
      return {ok:true};
    });
  }
  check(state.get('prompts',input.ticket)===input.promptId,'WRONG_CONFIRMATION');
  const receipt = confirm(state,user,id,input.ticket);
  ctx.wake();
  return {text:receipt.operation ?
    'Решение принято. Работа продолжится в фоне. Напишите «Обновления», чтобы узнать результат.' :
    'Сохранено решение «'+labels[receipt.action]+'». Напишите «Обновления», чтобы проверить настройки.'};
}
