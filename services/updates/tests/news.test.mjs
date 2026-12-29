// ABOUTME: Проверяет личный доступ, содержание сводки и отдельные подтверждения доставки.
// ABOUTME: Проверяет работу расписания независимо от диалога и при восстановлении связи.
import test from 'node:test';
import assert from 'node:assert/strict';
import {serviceDataScope} from '../../auth/contracts/service-data-scope.mjs';
import {machine} from './machine.mjs';
import {profile} from '../profile.mjs';
import {agent} from '../agent.mjs';
import {drive} from '../executor.mjs';
import {flush} from '../news.mjs';
import {build} from '../state.mjs';

const ask = (m,role,input,more={})=>{
  const {id,profileId,generation,telegramId} = m.credentials[role];
  return profile(m,{context:{userId:id,profileId,generation,telegramId,capabilities:[],...more},input});
};
const change = (action,version)=>({op:'propose',requestId:'31',choice:{action,...(version?{version}:{})}});
const confirm = ticket=>({op:'confirm',ticket,promptId:'5:0:123',requestId:'32'});

test('личный канал сверяет человека, профиль и поколение. Публикацию видит только администратор',async t=>{
  const m = await machine(t);
  for (const role of ['guest','user']) {
    assert.equal((await ask(m,role,{op:'pull'})).id,null);
    assert.doesNotMatch((await ask(m,role,{op:'status'})).text,/PROD|4\.0\.185|автообновление/i);
    await assert.rejects(ask(m,role,change('enable')),/FORBIDDEN/);
    await assert.rejects(ask(m,role,{op:'check'}),/FORBIDDEN/);
  }
  for (const wrong of [{generation:2},{telegramId:'13'},{profileId:'profile-user'}]) {
    await assert.rejects(ask(m,'admin',change('enable'),wrong),/FORBIDDEN/);
  }
  await assert.rejects(ask(m,'admin',change('enable'),{role:'admin'}),/INVALID_ARGUMENT/);
  const status = (await ask(m,'admin',{op:'status'})).text;
  assert.match(status,/3\.4\.176h5 → 3\.5\.181 → 3\.6\.182/);
  assert.match(status,/Перейти на 4\.0\.185/);
  const {id} = await ask(m,'admin',{op:'pull'});
  await assert.rejects(ask(m,'user',{op:'claim',id}),/FORBIDDEN/);
  m.credentials.admin.role='user';
  await assert.rejects(ask(m,'admin',{op:'claim',id}),/FORBIDDEN/);
  assert.equal(m.state.all('notices').length,0);
});

test('подтверждение большой версии привязано к точному выбору и личному аккаунту',async t=>{
  const m = await machine(t);
  await assert.rejects(ask(m,'admin',change('install',m.next.version)),/UPGRADE_REQUIRED/);
  const question = (await ask(m,'admin',change('upgrade',m.next.version))).text;
  assert.match(question,/Проверить результат/);
  const [,ticket] = question.match(/Решение Brai ([0-9a-f]{32})$/);
  await assert.rejects(ask(m,'admin',confirm(ticket)),/WRONG_CONFIRMATION/);
  const bind = {...confirm(ticket),op:'bind',requestId:'31'};
  await ask(m,'admin',bind);
  await assert.rejects(ask(m,'admin',{...bind,promptId:'5:0:125'}),/REPLAY_CONFLICT/);
  await assert.rejects(ask(m,'admin',{...confirm(ticket),promptId:'5:0:125'}),/WRONG_CONFIRMATION/);
  m.credentials.admin.telegramIds.push('22');
  await assert.rejects(ask(m,'admin',confirm(ticket),{telegramId:'22'}),/FORBIDDEN/);
  await assert.rejects(ask(m,'creator',confirm(ticket)),/FORBIDDEN/);
  m.wake=()=>{};
  assert.match((await ask(m,'admin',confirm(ticket))).text,/принято/);
  assert.equal((await drive(m)).version,'4.0.185');
  assert.match((await ask(m,'admin',confirm(ticket))).text,/принято/);
  assert.equal(m.state.all('completed').length,1);
});

test('итог нескольких шагов учитывает доступ и уже полученный хотфикс. Потеря ответа не повторяет отправку',async t=>{
  const m = await machine(t);
  m.apply({action:'install',version:m.stable.version});
  await drive(m);
  const {id} = await ask(m,'user',{op:'pull'});
  m.credentials.user.telegramIds.push('23');
  assert.equal((await ask(m,'user',{op:'pull'},{telegramId:'23'})).id,id);
  const {text} = await ask(m,'user',{op:'claim',id});
  assert.match(text,/library/);
  assert.doesNotMatch(text,/removed|private|h1|search|Проверить результат/);
  assert.equal(m.state.get('notices',id).status,'uncertain');
  await assert.rejects(ask(m,'user',{op:'claim',id}),/NOT_AVAILABLE/);
  assert.equal((await ask(m,'user',{op:'pull'})).id,null);
  const ack = {op:'ack',id,outcome:'sent',messageId:'123'};
  await assert.rejects(ask(m,'user',ack,{telegramId:'23'}),/FORBIDDEN/);
  await ask(m,'user',ack);
  await ask(m,'user',ack);
  await assert.rejects(ask(m,'user',{...ack,messageId:'456'}),/REPLAY_CONFLICT/);
  assert.equal(m.state.get('notices',id).status,'sent');
  assert.match((await ask(m,'user',{op:'how'},{capabilities:['search']})).text,/Попробуйте search/);
  assert.match((await ask(m,'admin',{op:'news'})).text,/private/);
  const elevated = {capabilities:['search']};
  const guest = await ask(m,'guest',{op:'pull'},elevated);
  await assert.rejects(ask(m,'guest',{op:'claim',id:guest.id}),/STALE_DECISION/);
  const actual = await ask(m,'guest',{op:'pull'});
  assert.notEqual(guest.id,actual.id);
  await ask(m,'guest',{op:'claim',id:actual.id});
  await ask(m,'guest',{op:'ack',id:actual.id,outcome:'rejected'});
  assert.equal(m.state.get('notices',actual.id).status,'rejected');
  assert.equal((await ask(m,'guest',{op:'pull'})).id,null);
});

test('временный отказ Telegram до первой части сохраняет ID и откладывает повтор без второго Alerts',async t=>{
  const m = await machine(t);
  m.apply({action:'install',version:m.stable.version});
  await drive(m);
  let time = Date.now();
  t.mock.method(Date,'now',()=>time);
  for (const role of ['user','admin']) {
    const {id} = await ask(m,role,{op:'pull'});
    const first = await ask(m,role,{op:'claim',id});
    assert.equal(first.attempt,1);
    const retry = {op:'ack',id,attempt:1,outcome:'retry',retryAfterMs:5000};
    await ask(m,role,retry);
    await ask(m,role,retry);
    assert.equal((await ask(m,role,{op:'pull'})).id,null);
    await assert.rejects(ask(m,role,{op:'claim',id}),/NOT_AVAILABLE/);
    m.state.write(tx=>tx.delete('alerts',id));
    time+=5000;
    assert.equal((await ask(m,role,{op:'pull'})).id,id);
    assert.deepEqual(await ask(m,role,{op:'claim',id}),{text:first.text,attempt:2});
    assert.equal(m.state.get('alerts',id),undefined);
    await assert.rejects(ask(m,role,retry),/REPLAY_CONFLICT/);
    await ask(m,role,{op:'ack',id,attempt:2,outcome:'sent',messageId:'121'});
    assert.notEqual((await ask(m,role,{op:'pull'})).id,id);
  }
});

test('новое предложение после временного отказа повторно проверяет права',async t=>{
  const m = await machine(t);
  let time = Date.now();
  t.mock.method(Date,'now',()=>time);
  const {id} = await ask(m,'admin',{op:'pull'});
  const {attempt} = await ask(m,'admin',{op:'claim',id});
  await ask(m,'admin',{op:'ack',id,outcome:'retry',attempt,retryAfterMs:1000});
  time+=1000;
  assert.equal((await ask(m,'admin',{op:'pull'})).id,id);
  m.credentials.admin.role = 'user';
  await assert.rejects(ask(m,'admin',{op:'claim',id}),/FORBIDDEN/);
});

test('рассылка, отчёты и история восстанавливаются по отдельности и не переносят права',async t=>{
  const m = await machine(t);
  m.apply({action:'install',version:m.stable.version});
  await drive(m);
  const {id} = await ask(m,'user',{op:'pull'});
  await ask(m,'user',{op:'claim',id});
  const events = [],history=[],alerts=[];
  const first = m.state.all('history')[0].id;
  m.remote.report = event=>events.push(event);
  assert.deepEqual(await flush(m),['history','alerts']);
  m.credentials.user.generation++;
  m.append = event=>history.push(event);
  m.alert = event=>alerts.push(event);
  assert.deepEqual(await flush(m),[]);
  assert.deepEqual(await flush(m),[]);
  assert.equal(history[0].id,first);
  assert.deepEqual(events.map(event=>event.sequence),events.map((_,i)=>i+1));
  assert.ok(events.length>1);
  assert.equal(alerts.length,0);
  assert.equal(m.state.get('notices',id).status,'uncertain');
});

test('уведомление видит только свой профиль, Auth проверяется по каноническому аккаунту',async t=>{
  const m = await machine(t);
  const {admin,user} = m.credentials;
  const {id} = await ask(m,'admin',{op:'pull'});
  await ask(m,'admin',{op:'claim',id});
  const events = [], checked = [];
  const principal = async key=>{checked.push(key);return m.credentials[key];};
  assert.deepEqual(await flush({...m,principal,alert:alert=>events.push(alert),remote:{report:async()=>{}}}),[]);
  assert.deepEqual(checked,[admin.id]);
  const visible = profile=>events.filter(event=>event.scope_type==='user' &&
    event.scope_id===serviceDataScope(profile.profileId));
  assert.deepEqual(visible(user),[]);
  assert.deepEqual(visible(admin).map(item=>item.id),[id]);
  assert.ok(!JSON.stringify(events).includes(admin.profileId));
});

test('планировщик после потери сети догоняет только свою линию. При смене прав ждёт нового решения',async t=>{
  const m = await machine(t);
  const service = agent(m);
  t.after(()=>service.stop());
  const original = m.remote.catalogue;
  m.remote.catalogue=async()=>{throw Error('offline');};
  m.apply({action:'enable'});
  await service.wake();
  assert.equal(build(m.state).version,m.base.version);
  assert.match((await ask(service.ctx,'admin',{op:'status'})).text,/недоступен/);
  m.remote.catalogue=original;
  await service.wake();
  await service.wake();
  assert.equal(build(m.state).version,m.stable.version);
  m.credentials.admin.active=false;
  await service.wake();
  assert.equal(m.state.get('policy').paused,true);
  assert.equal(m.state.get('attention').reason,'access');
  await service.stop();
});

test('итог технической установки получает администратор даже без открытых новостей',async t=>{
  const m = await machine(t,{technical:true});
  m.apply({action:'install',version:m.stable.version});
  await drive(m);
  for (const role of ['guest','user']) {
    assert.equal((await ask(m,role,{op:'pull'})).id,null);
    assert.doesNotMatch((await ask(m,role,{op:'news'})).text,/проверена|проверен|PROD|private/i);
  }
  for (const role of ['admin','creator']) {
    const {id} = await ask(m,role,{op:'pull'});
    assert.ok(id);
    const {text} = await ask(m,role,{op:'claim',id});
    assert.match(text,/Установка проверена.*3\.6\.182/);
    assert.doesNotMatch(text,/removed|private|search|h1/);
    const next = await ask(m,role,{op:'pull'});
    if (next.id) assert.doesNotMatch((await ask(m,role,{op:'claim',id:next.id})).text,/Установка проверена/);
  }
});
