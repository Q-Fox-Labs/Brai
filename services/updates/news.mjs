// ABOUTME: Собирает личные сводки только из подтверждённых установок и разрешённых пользователю карточек.
// ABOUTME: Уведомление Alerts, отправка в личный чат и прочтение имеют разные подтверждения.
import {randomUUID} from 'node:crypto';
import {serviceDataScope} from '../auth/contracts/service-data-scope.mjs';
import {available} from './decisions.mjs';
import {manager, news, requireUpdate as check} from './policy.mjs';
import {build} from './state.mjs';
import {canonical,sha256} from './trust.mjs';

export const problems = {
  access:'Изменился доступ. Нужно новое решение администратора.',
  network:'Не удалось связаться с центром или подтвердить полномочия.',
  integrity:'Не удалось подтвердить состав или подпись.',
  compatibility:'Нужен совместимый рецепт установки.',
  space:'Для подготовки не хватает свободного места.',
  backup:'Не удалось проверить резервную копию.',
  health:'Программа не прошла проверку после запуска.',
  recovery:'Нужна проверка состояния оператором на сервере.',
  policy:'Изменились разрешение или окно обслуживания.',
  withdrawn:'Издатель снял выпуск с раздачи.',
  busy:'Ещё идут активные задачи.',
  internal:'Проверка установки не завершилась.'
};

function difference(state,event,user,how=false) {
  const before = build(state,event.before);
  const after = build(state,event.after);
  const list = news(before,after,user);
  if (!list.length && !manager(user)) return '';
  const items = list.map(item=>{
    const entry = after.changes.find(change=>change.id===item.id);
    return '• '+item.summary + (how && entry?.example ? '\n  '+entry.example : '');
  });
  const outcome = manager(user)
    ? (event.partial ? 'Переход завершён на промежуточной версии Brai ' : 'Установка проверена. Работает Brai ')
    : 'Brai обновился до ';
  return [outcome+after.version, ...items].join('\n');
}

/** Для чтения офлайн достаточно локальной квитанции. Для роли нужна текущая проверка Auth. */
export function latestNews(state,user,how=false) {
  const last = state.get('latest');
  const text = last && difference(state,last,user,how);
  if (text) return text;
  return 'Установлен Brai '+build(state).version+'. Для вашего профиля новых сообщений нет.';
}

const recipient = user=>JSON.stringify([user.id,user.profileId]);
const slot = (user,key)=>JSON.stringify([user.id,user.profileId,key]);

function nextNotice(tx,user) {
  const profile = recipient(user);
  const cursor = tx.get('newsCursor',profile) ?? tx.get('newsFloor');
  const completed = tx.get('latest')?.id===cursor ? [] : tx.all('completed');
  const start = cursor ? completed.findIndex(row=>row.id===cursor)+1 : 0;
  if (start<completed.length) {
    const last = completed.at(-1);
    const text = difference(tx,{before:completed[start].before,after:last.after,partial:last.partial},user);
    if (text) return {key:'news:'+last.id,kind:'news',text,cursor:last.id};
    tx.put('newsCursor',last.id,profile);
  }
  if (!manager(user)) return null;
  const attention = tx.get('attention');
  if (attention && !tx.get('consumed',slot(user,attention.id))) {
    const step = tx.get('operation');
    const message = attention.phase==='help' ? 'Нужна помощь. Состояние работающих программ требует проверки.'
      : attention.phase==='partial' ? 'Переход прерван. Подтвердите завершение на промежуточной версии.'
        : attention.phase==='rolled_back' ? 'Прежняя версия восстановлена.' : 'Обновление приостановлено.';
    return {key:attention.id,kind:'attention',text:[message,
      'Последняя подтверждённая версия '+build(tx).version+'.'+(step ? ' Шаг '+(step.index+1)+'.' : ''),
      problems[attention.reason]].join('\n')};
  }
  if (tx.get('operation')) return null;
  const current = build(tx);
  const {inside,upgrade} = available(tx);
  const lines = [];
  if (current.withdrawn) lines.push('Издатель отозвал '+current.version+'. '+current.warning);
  if (inside) lines.push('Доступно обновление до '+inside.at(-1).version+'.');
  if (upgrade) lines.push('Для перехода на '+upgrade.at(-1).version+' нужно отдельное подтверждение.');
  if (!lines.length) return null;
  const key = 'offer:'+sha256(canonical([current.digest,current.withdrawn,
    inside?.at(-1).digest ?? null,upgrade?.at(-1).digest ?? null]));
  if (tx.get('consumed',slot(user,key))) return null;
  return {key,kind:'offer',text:[...lines,'Напишите «Обновления», чтобы посмотреть состав.'].join('\n')};
}

/** Проверка до чтения справочной. Без разрешённых карточек не сдвигать курсор. */
export function pending(state,user) {
  const cursor = state.get('newsCursor',recipient(user)) ?? state.get('newsFloor');
  if (state.get('latest')?.id!==cursor) return true;
  return Boolean(manager(user) && nextNotice(state,user));
}

/** Выдать идентификатор сообщения одной активной привязке. Содержимое ещё не уходит в чат. */
export function pull(state,user) {
  return state.write(tx=>{
    const item = nextNotice(tx,user);
    if (!item) return {id:null};
    const recipientKey = slot(user,item.key);
    const old = tx.get('pending',recipientKey);
    if (old && old.generation===user.generation && old.role===user.role && old.text===item.text) {
      return {id:old.retryAt>Date.now() ? null : old.id};
    }
    if (old) tx.delete('noticeKeys',old.id);
    const id = randomUUID();
    const message = {...item,id,owner:user.id,profileId:user.profileId,role:user.role,generation:user.generation};
    tx.put('pending',message,recipientKey);
    tx.put('noticeKeys',recipientKey,id);
    return {id};
  });
}

/** Зарезервировать единственную отправку. Потерянный ответ остаётся неопределённым до сверки. */
export function claim(state,user,id) {
  return state.write(tx=>{
    const key = tx.get('noticeKeys',id);
    check(key,'NOT_AVAILABLE');
    const record = tx.get('pending',key);
    check(record?.id===id && record.owner===user.id && record.profileId===user.profileId &&
      record.generation===user.generation && record.role===user.role,'FORBIDDEN');
    check(!(record.retryAt>Date.now()),'NOT_AVAILABLE');
    const current = nextNotice(tx,user);
    check(current && record.key===current.key && record.text===current.text,'STALE_DECISION');
    tx.delete('pending',key);
    tx.delete('noticeKeys',id);
    tx.put('consumed',id,key);
    const previous = tx.get('newsCursor',recipient(user));
    if (record.cursor) tx.put('newsCursor',record.cursor,recipient(user));
    const at = new Date().toISOString(), attempt = (record.attempt ?? 0)+1;
    tx.put('notices',{...record,attempt,previous,at,telegramId:user.telegramId,
      status:'uncertain',retryAfterMs:undefined,retryAt:undefined},id);
    if (attempt>1) return {text:record.text,attempt};
    // Уведомление останется в Alerts при последующей смене роли, поэтому в нём нет закрытых подробностей.
    const title = record.kind==='news' ? 'Brai '+build(tx).version+' установлен'
      : record.kind==='attention' ? 'Проверьте обновление Brai' : 'Доступно обновление Brai';
    const event = {id,service_id:'service_updates',type_id:record.kind==='attention'?3:6,
      scope_type:'user',scope_id:serviceDataScope(user.profileId),title,occurred_at:at,
      text:record.kind==='news'?'Спросите агента «Что нового?».':'Напишите агенту «Обновления».'};
    tx.put('alerts',{event,owner:user.id,profileId:user.profileId,generation:user.generation,role:user.role},id);
    return {text:record.text,attempt};
  });
}

/** Зафиксировать только подтверждённый исход Telegram. Отсутствие ответа не считается отказом. */
export function acknowledge(state,user,{id,outcome,messageId,attempt=1,retryAfterMs}) {
  return state.write(tx=>{
    const record = tx.get('notices',id);
    check(record && record.owner===user.id && record.profileId===user.profileId &&
      record.telegramId===user.telegramId && record.generation===user.generation,'FORBIDDEN');
    check(record.attempt===attempt,'REPLAY_CONFLICT');
    check(outcome==='retry' && retryAfterMs>0 && Number.isSafeInteger(Date.now()+retryAfterMs) ||
      outcome==='rejected' && messageId===undefined ||
      outcome==='sent' && typeof messageId==='string' && /^[1-9]\d*$/.test(messageId));
    if (record.status!=='uncertain') {
      check(record.status===outcome && record.messageId===messageId &&
        record.retryAfterMs===retryAfterMs,'REPLAY_CONFLICT');
    } else if (outcome==='retry') {
      // Только явное ограничение Telegram до первого фрагмента. Более свежие выдачи не откатываем.
      const key = slot(user,record.key);
      const deferred = {...record,status:outcome,retryAt:Date.now()+retryAfterMs,retryAfterMs};
      tx.put('notices',deferred,id);
      if (tx.get('consumed',key)!==id || record.cursor && tx.get('newsCursor',recipient(user))!==record.cursor) {
        return {ok:true};
      }
      if (record.cursor) {
        if (record.previous) tx.put('newsCursor',record.previous,recipient(user));
        else tx.delete('newsCursor',recipient(user));
      }
      tx.delete('consumed',key);
      tx.put('pending',deferred,key);
      tx.put('noticeKeys',key,id);
    } else if (outcome==='rejected') {
      tx.put('notices',{...record,status:'rejected'},id);
    } else tx.put('notices',{...record,status:'sent',messageId},id);
    return {ok:true};
  });
}

/** Передать сохранённые факты. Независимые очереди не блокируют друг друга при недоступности получателя. */
export async function flush({state,remote,append,alert,principal}) {
  check(!state.get('recovery'),'RECOVERY_REQUIRED');
  const sinks = {
    reports:event=>remote.report(event),
    history:event=>append(event),
    alerts:async record=>{
      const user = await principal(record.owner);
      if (user?.active && user.id===record.owner && user.profileId===record.profileId &&
          user.generation===record.generation && user.role===record.role &&
          record.event.scope_id===serviceDataScope(user.profileId)) await alert(record.event);
    }
  };
  const waiting = [];
  for (const [kind,send] of Object.entries(sinks)) {
    for (const item of state.all(kind)) {
      try {
        await send(item);
        state.write(tx=>tx.delete(kind,item.sequence ?? item.id ?? item.event.id));
      } catch {
        waiting.push(kind);
        break;
      }
    }
  }
  return waiting;
}
