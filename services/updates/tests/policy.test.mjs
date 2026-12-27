// ABOUTME: Проверяет видимые версии, совместимость, права и новости без сети.
// ABOUTME: Порядок строк в центре не должен влиять на выбор сборки.
import test from 'node:test';
import assert from 'node:assert/strict';
import {autoAllowed, compareBuilds, inWindow, news, numbers, offers, plans} from '../policy.mjs';

const build = (version, from = [], fixes = []) =>
  ({version, from, fixes, changes: [], digest: version, withdrawn: false});
const current = build('3.4.176h5', [], ['search']);
const stable = build('3.5.181', [current.digest], ['search']);
const next = build('4.0.185', [stable.digest], ['search']);
const admin = {active: true, id: 'a', profileId: 'p', generation: 2, role: 'admin'};
const auto = {enabled: true, owner: 'a', profileId: 'p', generation: 2};

test('три числа обязательны, номера хотфиксов сравниваются как числа', () => {
  assert.deepEqual(numbers('3.0.0'), [3, 0, 0, 0]);
  assert.deepEqual(numbers('3.4.176h5'), [3, 4, 176, 5]);
  for (const bad of ['3.4', '3.4h5', '3.4.176h0', '3.4.0176', '3.4.176-h5', '3.4.176h01',
    '3.0.9007199254740992', '3.4.176h5\n', null]) assert.throws(() => numbers(bad), /INVALID_VERSION/);
  assert.ok(compareBuilds(build('3.4.176h10'), current) > 0);
  assert.ok(compareBuilds(stable, current) > 0);
});

test('прямой проверенный переход предпочтительнее, пропущенная правка блокирует путь', () => {
  const bad = build('3.4.176h6', [current.digest], ['different']);
  const direct = build('3.6.182', [current.digest, stable.digest], ['search']);
  assert.deepEqual(plans(current, [bad, stable, direct]), [[direct], [stable]]);
  assert.deepEqual(plans(current, [{...stable, withdrawn: true}, next]), []);
  assert.deepEqual(plans(current, [stable, next], item => item !== stable), []);
  assert.deepEqual(plans({...current, withdrawn: true}, [stable]), [[stable]]);
});

test('новая линия не скрывает доступный релиз текущей, авто не пересекает границу', () => {
  const future = build('5.0.198', [next.digest], ['search']);
  const {inside, upgrade} = offers(current, [next, future, stable]);
  assert.deepEqual(inside, [stable]);
  assert.deepEqual(upgrade, [stable, next]);
  assert.equal(autoAllowed(current, upgrade, auto, admin), false);
  assert.equal(autoAllowed(current, inside, auto, admin), true);
  for (const patch of [{role:'user'}, {active:false}, {generation:3}, {profileId:'q'}]) {
    assert.equal(autoAllowed(current, inside, auto, {...admin,...patch}), false);
  }
  for (const patch of [{enabled:false}, {paused:true}, {deferred:stable.digest}]) {
    assert.equal(autoAllowed(current, inside, {...auto,...patch}, admin), false);
  }
});

test('окно через полночь и исключённый конец', () => {
  const at = minute => new Date(Date.UTC(2026,11,27,0,minute));
  for (const minute of [1380,1439,0,59]) assert.equal(inWindow([1380,60],at(minute)),true);
  assert.equal(inWindow([1380,60],at(60)),false);
  assert.throws(() => inWindow([1,1],at(1)),/INVALID_WINDOW/);
});

test('в личной сводке нет прежнего хотфикса, закрытых или недоступных возможностей', () => {
  const change = {id:'search',roles:['user','admin'],summary:'Поиск'};
  const before = {...current, changes:[change]};
  const after = {...stable, changes:[change,{...change,id:'private',roles:['admin']},
    {...change,id:'hidden',capability:'x'}, {...change,id:'clip',summary:'Фрагменты',branch:'private'}]};
  assert.deepEqual(news(before, after, {...admin, role:'user'}), [{id:'clip',summary:'Фрагменты'}]);
  assert.deepEqual(news(before, after, {...admin, role:'welcome'}), []);
  assert.deepEqual(news(before, after, {...admin, active:false}), []);
});
