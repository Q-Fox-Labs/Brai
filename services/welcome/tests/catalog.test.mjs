// ABOUTME: Проверяет отбор небольшой справки Welcome перед вызовом модели.
// ABOUTME: Поиск может найти нужный ответ в подробном абзаце гостевой статьи.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {selectWelcomeFacts,welcomeContext,welcomeFacts,welcomeKnowledge} from '../src/catalog.mjs';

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
 assert.deepEqual(await welcomeKnowledge(undefined,'Brai'),{overview:[],details:[]});
 assert.deepEqual(await welcomeFacts('relative','Brai'),[]);
});

const publicArticles=[
 {id:'meeting',title:'Запись встречи',brief:'Из записи можно сделать таблицу.\n## Подробно',detail:'Таблица XLSX из расшифровки.'},
 {id:'voice',title:'Озвучка',brief:'Ответ вслух',detail:'Объясни давай, как отключить озвучку.'},
 {id:'image',title:'Рисунок',brief:'Создание картинки',detail:'Изображение по описанию.'}
];

test('overview is available without matching terms and contains only public labels and summaries',()=>{
 const facts=welcomeContext(publicArticles,'Что ты можешь?');
 assert.deepEqual(facts.details,[]);
 assert.deepEqual(facts.overview,[
  {title:'Запись встречи',summary:'Из записи можно сделать таблицу.'},
  {title:'Озвучка',summary:'Ответ вслух'},
  {title:'Рисунок',summary:'Создание картинки'}
 ]);
});

test('clarification follows the visitor across short turns, not an example or a prior model reply',()=>{
 const context=[{input:'Запись встречи',answer:'Озвучка и рисунок'},
  {input:'Так рассказать не можешь что ли?',answer:'Объясни давай'}];
 const facts=welcomeContext(publicArticles,'Ну объясни давай',context);
 assert.equal(facts.details.length,1);
 assert.match(facts.details[0].excerpt,/XLSX/);
 assert.equal(welcomeContext(publicArticles,'А рисунок?',context).details[0].title,'Рисунок');
 assert.deepEqual(welcomeContext(publicArticles,'Подробнее',[...context,{input:'/start'}]).details,[]);
 assert.deepEqual(welcomeContext(publicArticles,'Ипотека',context).details,[]);
});

test('only an explicit request to elaborate inherits the subject, including after another follow-up',()=>{
 const context=[{input:'Озвучка'}];
 assert.equal(welcomeContext(publicArticles,'Можно пример?',context).details[0].title,'Озвучка');
 context.push({input:'Можно пример?'});
 assert.equal(welcomeContext(publicArticles,'Ну объясни давай',context).details[0].title,'Озвучка');
 for(const text of ['А PDF?', 'А про код?', 'Что ты можешь?', 'Расскажи про PDF']){
  assert.deepEqual(welcomeContext(publicArticles,text,context).details,[]);
 }
});

test('all cards and planning actions are readable without credentials, including by ID',()=>{
 const cards=[{id:'audio.transcribe',kind:'capability',minimumAccess:'admin',title:'Аудио',status:'current',
  brief:'Распознать',detail:'Подробный текст',requires:['audio']},
  {id:'audio.doc',kind:'technical',title:'Техническая справка',brief:'Пример',status:'idea',
   detail:'первый абзац'+' '.repeat(1000)+'маркер',internal:'hidden'}];
 const actions=[{id:7,section:'Аудио',title:'Разобрать запись',detail:'Получить протокол'}];
 const facts=welcomeContext(cards,'Покажи audio.doc и действие 7',[],actions);
 assert.equal(facts.overview[0].minimumAccess,'admin');
 assert.equal(facts.details[0].status,'idea');
 assert.match(facts.details[0].excerpt,/маркер/);
 assert.doesNotMatch(JSON.stringify(facts),/hidden/);
 assert.match(facts.actionIndex,/7 Разобрать запись/);
 assert.equal(facts.actionDetails[0].excerpt,'Получить протокол');
 assert.equal(welcomeContext(cards,'Объясни давай',[{input:'действие 7'}],actions).actionDetails[0].id,7);
});

test('old Welcome snapshots omit temporary signatures in both overview and details',()=>{
 const url='https://files.invalid/report(1).pdf?X-Amz-Signature=fixture';
 const facts=welcomeContext([{id:'old',title:'Документ',brief:url,detail:'Документ '+url}],'Документ');
 assert.equal(facts.details[0].id,'old');
 assert.doesNotMatch(JSON.stringify(facts),/Signature|fixture/);
});
