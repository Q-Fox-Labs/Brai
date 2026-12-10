// ABOUTME: Проверяет календарные границы, повторный час и отбор годовщин.
// ABOUTME: Использует фиксированные часы, вычисления не зависят от времени запуска.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {calendar,layers,timeFilter} from '../src/time.mjs';
const card=(id,when,importance=0)=>({event_id:id,when,title:id,description:'Подробности',source_id:1,ref:'D1',importance});
test('точные границы 48, 168 и 672 часов и значимые даты предыдущих лет',()=>{
  const clock=Date.parse('2026-12-09T20:00:00+03:00'),zone=calendar('Europe/Moscow');
  const points=[47,48,167,168,672,673].map(h=>card(String(h),{kind:'at',at:new Date(clock+h*3600000).toISOString()}));
  const view=layers([...points,card('обычное',{kind:'date',date:'2024-12-09'}),card('важное',{kind:'date',date:'2025-12-09'},1)],clock,zone);
  assert.deepEqual(view.near.map(x=>x.id),['47']);assert.deepEqual(view.week.map(x=>x.id),['48','167']);
  assert.deepEqual(view.season.map(x=>x.id),['168','672']);assert.ok(view.season.every(e=>e.start===undefined&&e.description===undefined));
  assert.deepEqual(view.on_this_day.map(x=>x.id),['важное']);
});
test('две встречи в повторённом местном часе сортируются по реальному времени',()=>{
  const zone=calendar('America/New_York'),moment=Date.parse('2026-10-31T20:00:00-04:00');
  const a={kind:'at',at:'2026-11-01T01:55:00-04:00'},b={kind:'at',at:'2026-11-01T01:05:00-05:00'};
  assert.deepEqual(layers([card('b',b),card('a',a)],moment,zone).near.map(x=>x.id),['a','b']);
  const wholeDay={kind:'date',date:'2026-11-01'};
  assert.equal(timeFilter({kind:'at',at:b.at},zone)(wholeDay),false);
  assert.equal(timeFilter({kind:'date',date:'2026-11-01'},zone)(wholeDay),true);
});
