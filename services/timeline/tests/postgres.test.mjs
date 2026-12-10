// ABOUTME: Сквозная проверка двух профилей, границ, повторной записи и восстановления дельты.
// ABOUTME: Принимает явно заданную изолированную тестовую БД, использует вымышленные данные.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {createTimeline} from '../src/store.mjs';
import {migrate} from '../src/migrate.mjs';
test('PostgreSQL: idempotent mutations, stable views, search and independent recipients',{skip:!process.env.TIMELINE_TEST_APP},async()=>{
  const app=new pg.Pool({connectionString:process.env.TIMELINE_TEST_APP});
  const owner=new pg.Client({connectionString:process.env.TIMELINE_TEST_OWNER});
  await owner.connect();
  try {
    await migrate(owner,'timeline_app');await migrate(owner,'timeline_app');
    let now=Date.parse('2026-12-09T20:00:00+03:00');
    const denied=new Set(), r=createTimeline(app,{sourceAccess:async(_,s,ref)=>!denied.has(ref),pageSize:2,cursorKey:'synthetic',clock:()=>now});
    const p={owner:randomUUID(),profile:'profile',private:true,role:'user',thread:'A',turn:'1',instance:'one',zone:'Europe/Moscow'};
    const call=(name,a,more={})=>r({...p,...more},'timeline_'+name,a);
    const create=(n,when,extra={})=>({op:'create',request_id:'r'+n,when,title:'Встреча по смете',description:'Согласовать расчёт',source_id:1,ref:'D1',mention_id:'M1/'+n,...extra});
    const near=create(1,{kind:'at',at:'2026-12-11T19:59:59+03:00'});
    const [one,again]=await Promise.all([call('record',near),call('record',near)]);assert.deepEqual(again,one);
    assert.equal((await call('record',{...near,request_id:'again'})).event_id,one.event_id);
    const week=await call('record',create(2,{kind:'interval',start:'2026-12-11T20:00:00+03:00',end:'2026-12-12T01:00:00+03:00'}));
    const snap=await call('turn',{});assert.equal(snap.mode,'snapshot');assert.deepEqual(snap.layers.near.map(x=>x.id),[one.event_id]);assert.deepEqual(snap.layers.week.map(x=>x.id),[week.event_id]);assert.equal(snap.layers.week[0].description,undefined);
    assert.deepEqual(await call('turn',{}),snap);
    assert.equal((await call('turn',{receipt:snap.delivery_id},{turn:'2'})).mode,'unchanged');
    assert.equal((await call('turn',{},{thread:'B'})).mode,'snapshot');
    assert.equal((await call('turn',{},{instance:'two'})).mode,'snapshot');
    now+=60000;
    const moved=await call('turn',{receipt:snap.delivery_id},{turn:'3'});
    assert.equal(moved.changes[0].from,'week');assert.equal(moved.changes[0].event.description,near.description);
    await call('record',create(3,{kind:'date',date:'2025-12-09'}));
    await call('record',create(4,{kind:'date',date:'2027-12-09'},{ref:'D2'}));
    const result=await call('search',{query:'смета'});assert.equal(result.items.length,2);
    const rest=await call('search',{query:'смета',cursor:result.next_cursor});assert.equal(rest.items.length,2);
    assert.equal((await call('search_time',{time:{kind:'date',date:'2026-12-12'}})).items[0].event_id,week.event_id);
    assert.equal((await call('search_time',{time:{kind:'at',at:'2026-12-12T01:00:00+03:00'}})).items.length,0);
    assert.equal((await call('search',{source_id:1},{owner:'else'})).items.length,0);
    await assert.rejects(call('get',{event_id:one.event_id},{role:'guest'}),/ACCESS_DENIED/);
    await assert.rejects(call('get',{event_id:one.event_id},{private:false}),/ACCESS_DENIED/);
    await call('record',{op:'withdraw',request_id:'withdraw',event_id:one.event_id,expected_revision:1});
    const removed=await call('turn',{receipt:moved.delivery_id},{turn:'4'});
    assert.ok(removed.changes.some(c=>c.op==='remove'&&c.id===one.event_id));
    const revised=await call('record',{op:'update',request_id:'adjust',event_id:week.event_id,expected_revision:1,title:'Уточнённая встреча'});
    assert.equal(revised.revision,2);
    await assert.rejects(call('record',{op:'update',request_id:'stale',event_id:week.event_id,expected_revision:1,title:'Другая встреча'}),/REVISION_CONFLICT/);
    const historicalRef=randomUUID();
    await call('record',create(6,{kind:'date',date:'2000-01-01'},{source_id:2,ref:historicalRef}));
    const restricted=createTimeline(app,{sourceAccess:async(_,s)=>{if(s===2)throw Error('SOURCE_UNAVAILABLE');return true;},clock:()=>now,cursorKey:'synthetic'});
    assert.ok((await restricted(p,'timeline_search',{source_id:1,ref:'D1'})).items.length);
    assert.equal((await restricted({...p,thread:'fresh'},'timeline_turn',{})).mode,'snapshot');
    denied.add('D1');
    const replay=await call('turn',{});assert.equal(replay.mode,'snapshot');assert.deepEqual(replay.layers.near,[]);
    await assert.rejects(call('record',near),/NOT_FOUND/);
  }finally{await owner.end();await app.end();}
});
