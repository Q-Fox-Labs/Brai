// ABOUTME: Проверяет подготовку полного голосового ответа и вход Silero.
// ABOUTME: Смешанный текст проверяется через порт подготовки без реальной модели.
import assert from 'node:assert/strict';
import test from 'node:test';
import {speechInstructions,speechParts} from '../src/speech.mjs';

const settings={model:'gpt-6-luna',reasoning:'low'};

test('использует штатные правила и сохраняет иностранные слова и число при озвучке',async()=>{
 const instructions=await speechInstructions();
 assert.match(instructions,/casual → кэжуал/u);
 assert.match(instructions,/12 — двенадцать, 5% — пять процентов/u);
 assert.doesNotMatch(instructions,/твэлв|файв/u);
 assert.doesNotMatch(instructions,/синтезируй одну выжимку/u);
 const text='Стиль casual, уровень 12, скидка 5% до 30 ноября, в 12:30.';
 const expected='Стиль кэжуал, уровень двенадцать, скидка пять процентов до тридцатого ноября, в двенадцать тридцать.';
 const parts=await speechParts(text,settings,async input=>{
  assert.deepEqual(input,{text,settings});
  return {text:expected};
 });
 assert.deepEqual(parts,[expected]);
});

test('отклоняет результат подготовки с латиницей, цифрами, эмодзи или без букв',async()=>{
 for(const text of ['Стиль casual','Уровень 12','Привет 👋','...']){
  await assert.rejects(speechParts('Привет, Brai!',settings,async()=>({text})),/WELCOME_SPEECH_INVALID/u);
 }
});

test('сохраняет готовую кириллицу и режет длинный ответ по границе слова',async()=>{
 const text='Привет, как дела? '.repeat(65).trim();
 const parts=await speechParts(text,settings,async input=>{
  assert.equal(input.text,text);
  return {text};
 });
 assert(parts.length>1);
 assert(parts.every(part=>part.length<=900));
 assert.equal(parts.join(' '),text);
 assert(parts.every(part=>/^Привет|^как|^дела/u.test(part)));
});
