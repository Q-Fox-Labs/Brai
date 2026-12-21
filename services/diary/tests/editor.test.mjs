// ABOUTME: Проверяет привязку цитат, исходный текст и персональные токены Дневника.
// ABOUTME: Основание одного факта сохраняет его ID при разной длине точной цитаты.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {editorDraft,editorOutputSchema,editorInstructions} from '../src/editor.mjs';
import {profileToken,personalBinding} from '../src/timeline.mjs';
test('более длинная подтверждённая цитата использует присланную связь из Диалогов',async()=>{
  const rawText='5 декабря 2026 года я закончил курс. На следующий день я получил диплом.',part='я закончил курс',event_id='77777777-7777-4777-8777-777777777777';
  const e={ownerId:'a',profileId:'b',id:'c',source:'text',rawText,timelineLinks:[{event_id,evidence:part,offset:rawText.indexOf(part),fact:0}]};
  const d=editorDraft(e,async()=>({mode:'snapshot'}),x=>x);
  await d.call('timeline_turn',{});
  assert.equal((await d.call('diary_read',{block:0})).linkedFacts[0].evidence,part);
  await d.call('timeline_record',{block:0,evidence:rawText.split('. ')[0],link_index:0,when:{kind:'date',date:'2026-12-05'},title:'Курс',description:'Окончание'});
  const diploma={block:0,evidence:rawText,when:{kind:'date',date:'2026-12-06'},title:'Диплом',description:'Получен диплом'};
  await assert.rejects(d.call('timeline_record',diploma),/SELECT_LINK_INDEX_OR_NULL/);
  await d.call('timeline_record',{...diploma,link_index:null});
  const result=d.finish({eventDate:null,dateStatus:'needs_clarification',dateEvidence:''});
  assert.equal(result.correctedText,rawText);assert.equal(result.commands[0].linkedEvent,event_id);assert.equal(result.commands.length,2);assert.equal(result.commands[1].linkedEvent,undefined);
});
test('служебные каналы не принимают токены друг друга',()=>{
  const token=profileToken('read','пользователь','профиль');
  assert.deepEqual(personalBinding('read',token),{userId:'пользователь',profileId:'профиль'});
  assert.equal(personalBinding('writer',token),null);
});

test('ответ Terra однозначно задаёт статус подтверждённой даты и требует основание',async()=>{
  const rawText='5 декабря 2026 года я закончил курс фотографии.';
  const d=editorDraft({source:'audio',rawText},async()=>({mode:'snapshot'}),x=>x);
  await d.call('timeline_turn',{});
  await d.call('diary_read',{block:0});
  await d.call('diary_edit',{block:0,edits:[]});
  const dated={eventDate:'2026-12-05',dateStatus:'identified',dateEvidence:'5 декабря 2026 года'};
  assert.deepEqual(editorOutputSchema.required,Object.keys(dated));
  assert.equal(editorOutputSchema.additionalProperties,false);
  assert.deepEqual(editorOutputSchema.properties.dateStatus.enum,['identified','needs_clarification']);
  for(const status of editorOutputSchema.properties.dateStatus.enum) assert.ok(editorInstructions.includes(status));
  assert.equal(d.finish(dated).eventDate,dated.eventDate);
  assert.throws(()=>d.finish({...dated,dateStatus:'needs_clarification'}),/TERRA_INVALID_RESULT/);
  assert.throws(()=>d.finish({...dated,dateEvidence:''}),/TERRA_INVALID_RESULT/);
});
