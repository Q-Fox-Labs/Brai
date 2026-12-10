// ABOUTME: Проверяет реальный закрытый канал Terra xhigh на вымышленном аудиодневнике.
// ABOUTME: Нет пользовательских записей, временные команды остаются внутри испытания.
import assert from 'node:assert/strict';
import {editorDraft} from '../src/editor.mjs';
import {runTerra} from '../src/terra.mjs';
import {normalizeWhen} from '../../timeline/src/time.mjs';
const paragraph='Мы проверяли вымышленный маршрут и считали повороты. В журнале оставили наблюдения о дорожном покрытии. ';
const long=process.argv.includes('--long');
const repetitions=process.argv.includes('--maximum')?Math.floor((1048576-32768)/Buffer.byteLength(paragraph)):long?95:0;
const beginning='В начале записи была синяя тетрадь. ',wrong='На 11 декабря 2026 назначили встречу в три. ';
const room=8192-beginning.length-wrong.length;
const lead=long||repetitions?beginning+paragraph.repeat(Math.ceil(room/paragraph.length)).slice(0,room-1)+' ':beginning;
const rawText=lead+wrong+'Поправка, на самом деле в 16:00 по Москве. '+paragraph.repeat(repetitions)+'Второе событие — 23 декабря 2026 выставка. Поездка пока только идея. Конец записи — медная закладка.';
const draft=editorDraft({source:'audio',id:'8cdd2224-c03b-4172-a432-b91c43932a71',ownerId:'synthetic',profileId:'synthetic',rawText,audioInput:{recordedAt:null,timezone:'Europe/Moscow'}},async()=>({mode:'snapshot',layers:{near:[],week:[],season:[],on_this_day:[]}}),w=>normalizeWhen(w,Date.now()));
const start=Date.now();
const result=await runTerra({socketUrl:process.env.DIARY_TERRA_TEST_SOCKET,cwd:'/tmp'},draft,async()=>{});
assert.match(result.correctedText,/синяя тетрадь/i);assert.match(result.correctedText,/медная закладка/i);
assert.equal((result.correctedText.match(/дорожно[мге]+ покрыти/gi)??[]).length,(rawText.match(/дорожно[мге]+ покрыти/gi)??[]).length);
assert.equal(result.commands.length,2);
assert.ok(result.commands.some(c=>Date.parse(c.args.when.at)===Date.parse('2026-12-11T16:00:00+03:00')));
assert.ok(result.commands.some(c=>c.args.when.date==='2026-12-23'));
console.log(JSON.stringify({bytes:Buffer.byteLength(rawText),blocks:draft.input.blocks,events:result.commands.length,seconds:(Date.now()-start)/1000,model:result.model,effort:result.effort}));
