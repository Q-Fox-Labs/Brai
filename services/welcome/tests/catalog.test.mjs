// ABOUTME: Проверяет отбор небольшой справки Welcome перед вызовом модели.
// ABOUTME: Поиск может найти нужный ответ в подробном абзаце гостевой статьи.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {selectWelcomeFacts,welcomeFacts} from '../src/catalog.mjs';

test('selects the matching paragraph and keeps the article excerpt bounded',()=>{
 const articles=[{id:'about',title:'Что такое Brai',brief:'Описание продукта',
  detail:'Персональный помощник.\n\nВ гостевом режиме доступна анкета. '+'.'.repeat(2000)},
 {id:'voice',title:'Озвучка',brief:'Голосовые ответы',detail:'Ответ можно прослушать.'}];
 const [selected]=selectWelcomeFacts(articles,'В Брай есть анкета?');
 assert.equal(selected.title,'Что такое Brai');
 assert.match(selected.excerpt,/анкета/);
 assert.ok(selected.excerpt.length<=950);
 assert.equal(selectWelcomeFacts(articles,'Расскажите о Брае')[0].title,'Что такое Brai');
 assert.deepEqual(selectWelcomeFacts(articles,'Неподтверждённая покупка'),[]);
});

test('missing and relative catalog roots leave the standard Welcome help available',async()=>{
 assert.deepEqual(await welcomeFacts(undefined,'Brai'),[]);
 assert.deepEqual(await welcomeFacts('relative','Brai'),[]);
});
