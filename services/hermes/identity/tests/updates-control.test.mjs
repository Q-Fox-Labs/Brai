// ABOUTME: Проверяет границу Hermes с агентом обновлений через фактический приватный метод брокера.
// ABOUTME: Заголовок ошибки, поколение и аккаунт проверяются независимо от текста запроса.
import assert from 'node:assert/strict';
import test from 'node:test';
import {headers} from 'nats';
import {privateCall} from '../control.mjs';
import {updateFailure} from '../updates-control.mjs';

function setup() {
  const request = {uid:101,userId:'u',profileId:'p',generation:3,input:{op:'pull'}};
  const user = {id:'u',profileId:'p',status:'active',generation:3,appliedGeneration:3,role:'guest',telegramId:'15'};
  const active = {...user,userId:user.id};
  const calls = [];
  const runtime = {
    registry:async()=>({version:1,profiles:{101:active}}),
    authCall:async()=>({user,telegramIds:['33','34']}),
    control:{invokeTool:async(uid,name,args)=>{
      assert.equal(uid,101);
      assert.equal(name,'capabilities_list');
      assert.deepEqual(args,{kind:'capability'});
      return {entries:[{id:'chat',status:'current',available:true},
        {id:'admin',status:'current',available:false},{id:'secret',status:'idea',available:true}]};
    }},
    updates:async value=>{
      calls.push(structuredClone(value));
      return value.input.op==='pending'?{pending:true}:{id:'fresh'};
    }
  };
  return {runtime,user,calls,read:extra=>privateCall(runtime,'updates.profile',{...request,...extra})};
}

test('сводка гостя уходит действующему аккаунту с реально доступными возможностями',async()=>{
  const {read,calls} = setup();
  assert.deepEqual(await read(),{id:'fresh',telegramId:'33'});
  assert.deepEqual(calls.at(-1).context,{userId:'u',profileId:'p',generation:3,telegramId:'33',capabilities:['chat']});
  assert.equal(calls[0].input.op,'pending');
  await assert.rejects(read({telegramId:'15'}),/FORBIDDEN/);
  await assert.rejects(read({profileId:'q'}),/FORBIDDEN/);
  await assert.rejects(read({generation:4}),/FORBIDDEN/);
  await assert.rejects(read({capabilities:['admin']}),/INVALID_ARGUMENT/);
  await assert.rejects(read({input:{op:'confirm'}}),/INVALID_ARGUMENT/);
  assert.equal(calls.length,2);
});

test('после изменения прав результат не возвращается. Пустая очередь не запускает справочник',async()=>{
  const {runtime,read,user} = setup();
  runtime.updates = async()=>({pending:false});
  runtime.control.invokeTool = async()=>assert.fail('Не нужен справочник');
  assert.deepEqual(await read(),{id:null});
  runtime.updates = async()=>{
    user.generation++;
    return {ok:true};
  };
  await assert.rejects(read({input:{op:'confirm'},telegramId:'34'}),/FORBIDDEN/);
});

test('не подставляет внутреннее сообщение NATS в личный ответ',()=>{
  const msg = {headers:headers()};
  assert.equal(updateFailure(msg),undefined);
  msg.headers.set('Nats-Service-Error-Code','403');
  assert.equal(updateFailure(msg).problem,'UNAVAILABLE');
  msg.headers.set('Nats-Service-Error','FORBIDDEN');
  assert.equal(updateFailure(msg).problem,'FORBIDDEN');
  msg.headers.set('Nats-Service-Error','private details');
  assert.equal(updateFailure(msg).problem,'UNAVAILABLE');
});
