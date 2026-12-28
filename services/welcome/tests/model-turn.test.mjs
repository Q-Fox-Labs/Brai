// ABOUTME: Проверяет границу оценки анкеты и доступа к справочному контексту.
// ABOUTME: Подменяет только исполнитель модели и проверяет реальные запросы и ответы порта.
import test from 'node:test';
import assert from 'node:assert/strict';
import {QUESTIONS,applicationClarification,applicationQuestion,decision,isApplicationExample} from '../src/domain.mjs';
import {respondToTurn} from '../src/model-turn.mjs';

const question=QUESTIONS.occupation;
const context=[{input:'Хочу подать заявку',answer:question}];
const request={text:'Преподаю историю в старших классах школы',context,question,hasIntroducedItself:true};
const help='Справка Брая';
const info={action:'answer',text:'Так мы узнаем, для каких задач вам нужен агент.',valid:true};
function fixture(...replies){
 const calls=[];
 const generator={async structured(raw,prompt){
  calls.push({input:JSON.parse(raw),...prompt});
  assert.ok(replies.length,'Лишний вызов модели');
  return JSON.stringify(replies.shift());
 }};
 const run=async input=>decision(await respondToTurn(generator,input,null,help),input.question);
 return {calls,run};
}

test('Ответ оценивается только по вопросу и реплике, без справочника или чужого примера из истории',async()=>{
 for(const [topic,text] of [[question,request.text],[QUESTIONS.purpose,'Хочу составлять планы уроков']]){
  const f=fixture({next:'accept',text:'Не подставлять текст модели'});
  assert.deepEqual(await f.run({...request,question:topic,text}),{action:'question',valid:true,text:''});
  assert.deepEqual(f.calls.map(call=>call.input),[{question:topic,text}]);
 }
});

test('Сервис выбирает уточнение сам и не показывает готовый ответ от модели',async()=>{
 for(const [field,input,pattern] of [['occupation','Я студент',/Что именно делаете/u],['purpose','Для работы',/Одной задачи достаточно/u]]){
  const f=fixture({next:'clarify',text:'Пример ответа — «Веду кружок шахмат».'});
  const reply=await f.run({...request,question:QUESTIONS[field],text:input});
  assert.deepEqual(reply,{action:'question',valid:false,text:''});
  assert.deepEqual(f.calls[0].schema.required,['next']);
  assert.equal(f.calls.length,1);
  const hint=applicationClarification(field,reply.text,input);
  assert.match(hint,pattern);
  assert.doesNotMatch(hint,/кружок шахмат/u);
  const shown=applicationQuestion(field).match(/«([^»]+)»/u)[1];
  assert.ok(isApplicationExample(field,shown));
 }
});

test('При повторе показанного в справке примера сохраняется защита от копирования',async()=>{
 const example='Веду кружок шахмат';
 const f=fixture({next:'other'},{...info,text:'Например, „'+example+'“.'});
 const reply=await f.run({...request,text:'Можно пример?'});
 assert.ok(isApplicationExample('occupation',example,[{answer:reply.text}]));
});

test('Встречный вопрос, запрос действия и повторное открытие анкеты получают контекст во втором вызове',async()=>{
 for(const [text,result] of [['Зачем?',info],['Только текст',{action:'voice-off',text:'',valid:false}],
  ['Покажи анкету',{action:'apply',text:'',valid:false}]]){
  const f=fixture({next:'other'},result);
  assert.deepEqual(await f.run({...request,text}),result);
  assert.equal(f.calls.length,2);
  const call=f.calls[1];
  assert.equal(call.instructions,help);
  assert.deepEqual(call.input,{...request,text,capabilities:{overview:[],details:[]}});
  assert.ok(call.schema.properties.action.enum.includes(result.action));
  assert.ok(!call.schema.properties.action.enum.includes('question'));
 }
});

test('Вне анкеты остаётся один вызов справочной',async()=>{
 const f=fixture(info);
 assert.deepEqual(await f.run({...request,question:null,text:'Что умеет Брай?'}),info);
 assert.equal(f.calls.length,1);
 assert.equal(f.calls[0].instructions,help);
});

test('Неверное решение и попытка записать встречный вопрос через справку отклонены',async()=>{
 for(const value of [null,{next:'approve'},{next:true},{}]){
  const f=fixture(value);
  await assert.rejects(f.run(request),/WELCOME_MODEL_RESPONSE_INVALID/);
  assert.equal(f.calls.length,1);
 }
 const f=fixture({next:'other',text:''},{action:'question',valid:true,text:''});
 await assert.rejects(f.run({...request,text:'Зачем?'}),/WELCOME_MODEL_RESPONSE_INVALID/);
});
