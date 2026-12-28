// ABOUTME: Проверяет серверные решения Welcome и скользящее окно квот.
// ABOUTME: Навык модели, Telegram и внешние сервисы не требуются для этих проверок.
import test from 'node:test';
import assert from 'node:assert/strict';
import {applicationClarification,applicationQuestion,charges,decision,hasApplicationAnswer,isApplicationExample,nextQuestion,nextSlot,QUESTIONNAIRE_VERSION,QUESTIONS,referralCode,withoutRepeatedGreeting} from '../src/domain.mjs';
import {dialogueId} from '../src/service.mjs';

test('после знакомства убирается только приветствие в начале ответа',()=>{
 assert.equal(withoutRepeatedGreeting('**Привет!**\n\nОтвет справочной.'),'Ответ справочной.');
 assert.equal(withoutRepeatedGreeting('👋 Здравствуйте — это справочная.'),'это справочная.');
 assert.equal(withoutRepeatedGreeting('**Привет**'),'');
 assert.equal(withoutRepeatedGreeting('Приветственный режим доступен.'),'Приветственный режим доступен.');
 assert.equal(withoutRepeatedGreeting('«Привет!» — обычное приветствие.'),'«Привет!» — обычное приветствие.');
 assert.equal(withoutRepeatedGreeting('Привет: так называется команда.'),'Привет: так называется команда.');
 assert.equal(withoutRepeatedGreeting('Привет\nПодать заявку можно в этом чате.'),'Подать заявку можно в этом чате.');
 assert.equal(withoutRepeatedGreeting('Hello! 👋 You can apply here.'),'You can apply here.');
 assert.equal(withoutRepeatedGreeting('**Привет! Подать заявку можно здесь.**'),'**Подать заявку можно здесь.**');
 assert.equal(withoutRepeatedGreeting('*Приветствую!* Подать заявку можно здесь.'),'Подать заявку можно здесь.');
});

test('выбывание квоты происходит отдельно для каждого из последних 24 часов',()=>{
 const now=Date.parse('2026-11-28T12:00:00Z');
 const day=86400000;
 assert.deepEqual(nextSlot([now-day,now-day+60000,now-5000],2,now),{denied:true,at:'2026-11-28T12:01:00.000Z'});
 assert.deepEqual(nextSlot([now-day,now-day+60000,now-5000],1,now),{denied:true,at:'2026-11-29T11:59:55.000Z'});
 assert.deepEqual(nextSlot([now-day,now-5000],2,now),{denied:false,at:null});
 assert.deepEqual(nextSlot([],0,now),{denied:true,at:null});
});
test('анкета, переключатели и рефералы не списываются как прямые запросы',()=>{
 for(const action of ['apply','question','voice-on','voice-off','referral'])assert.deepEqual(charges(action),{request:false,image:false});
 assert.deepEqual(charges('image'),{request:true,image:true});
 assert.deepEqual(charges('answer'),{request:true,image:false});
 assert.equal(nextQuestion({}),'occupation');
 assert.equal(nextQuestion({version:QUESTIONNAIRE_VERSION,occupation:'Работаю врачом в поликлинике'}),'purpose');
 assert.equal(nextQuestion({version:QUESTIONNAIRE_VERSION,occupation:'Работаю врачом в поликлинике',purpose:'Ведение личного дневника'}),null);
 assert.equal(decision({action:'question',text:'',valid:true},null).action,'answer');
 assert.throws(()=>decision({action:'shell',text:'df',valid:true},null));
});
test('реферальный параметр отделён от приглашений и ключ чата устойчив',()=>{
 assert.equal(referralCode('/start ref_woRj-z_2'),'woRj-z_2');
 assert.equal(referralCode('/start@brai_ai_test_bot invite_abcdef'),null);
 assert.equal(dialogueId({botId:'123',telegramId:'456'}),'telegram:123:456:0');
 assert.equal(dialogueId({botId:'123',telegramId:'456',threadId:'7'}),'telegram:123:456:7');
});

test('анкета отклоняет пустые реплики и принимает короткие ответы по делу',()=>{
 for(const input of ['Ничем, сплю!','Я ничем не занимаюсь, сплю','Я сплю','...', 'хз','просто','Студент','Я студент','Учусь'])assert.equal(hasApplicationAnswer('occupation',input),false);
 assert.equal(hasApplicationAnswer('occupation','Я студент медицинского колледжа'),true);
 for(const input of ['просто','Просто так!','интересно','42','Для учёбы','Планирование'])assert.equal(hasApplicationAnswer('purpose',input),false);
 assert.equal(hasApplicationAnswer('occupation','Учусь на архитектора и делаю курсовой проект'),true);
 assert.equal(hasApplicationAnswer('purpose','Хочу разбирать рабочие письма'),true);
 assert.equal(hasApplicationAnswer('purpose','Хочу подготовиться к экзамену с помощью карточек'),true);
 assert.equal(nextQuestion({occupation:'ничем, сплю',purpose:'просто так'}),'occupation');
 assert.equal(nextQuestion({version:1,occupation:'Студент',purpose:'Пишу конспекты к экзамену'}),'occupation');
 assert.equal(nextQuestion({version:QUESTIONNAIRE_VERSION,occupation:'Студент',purpose:'Пишу конспекты к экзамену'}),'occupation');
 assert.equal(nextQuestion({version:QUESTIONNAIRE_VERSION,occupation:'Работаю врачом в поликлинике',purpose:'просто так'}),'purpose');
});
test('пример из вопроса или уточнения нельзя отправить как ответ на анкету',()=>{
 const example='УЧУСЬ на архитектора и сейчас делаю проект общественного здания.';
 assert.equal(hasApplicationAnswer('occupation',example),false);
 assert.equal(nextQuestion({version:QUESTIONNAIRE_VERSION,occupation:example}),'occupation');
 const context=[{answer:'Расскажите подробнее. Например, «Работаю стоматологом в детской поликлинике».'}];
 assert.equal(isApplicationExample('occupation','Работаю стоматологом в детской поликлинике!',context),true);
 assert.equal(isApplicationExample('occupation','Работаю стоматологом в детской поликлинике и учусь ортодонтии',context),false);
 const oldContext=[{answer:'Назовите занятие. Например, можно написать: веду кружок робототехники для школьников. Готовлю команду к соревнованиям.'}];
 assert.equal(isApplicationExample('occupation','Веду кружок робототехники для школьников!',oldContext),true);
 assert.equal(isApplicationExample('occupation','Веду кружок робототехники для школьников. Готовлю команду к соревнованиям.',oldContext),true);
});
test('отказ объясняет, чего не хватает, даже когда модель повторяет вопрос',()=>{
 const question=QUESTIONS.purpose;
 const hint=applicationClarification('purpose',question+' '+question,'просто');
 assert.match(hint,/Одной задачи достаточно/u);
 assert.doesNotMatch(hint,/Для чего вам нужен/u);
 assert.match(applicationClarification('occupation','',''),/Что именно делаете/u);
 assert.match(applicationQuestion('occupation'),/одном-двух предложениях/u);
 assert.match(applicationQuestion('purpose'),/с какой задачей.*Например/u);
 const explanation='Одной фразы хватит. Какую задачу вы бы поручили агенту первой?';
 assert.equal(applicationClarification('purpose',explanation,'пока не знаю'),explanation);
});
