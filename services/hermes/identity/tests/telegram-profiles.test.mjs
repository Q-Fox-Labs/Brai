// ABOUTME: Проверяет постоянный кэш миниатюр без настоящего Telegram и пользовательских данных.
// ABOUTME: Рестарт, конкуренция, закрытое фото и сетевые ошибки не вызывают бесконечных загрузок.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createTelegramProfiles, telegramAvatarPhoto, telegramPhotoFailure, telegramPhotoDownload } from '../telegram-profiles.mjs';
function fixture() {
  const root=mkdtempSync(join(tmpdir(),'telegram-profile-'));
  chmodSync(root,0o700);
  return root;
}
test('profile is fetched once, survives restart and keeps two accounts separate', async () => {
  const root=fixture(); let calls=0, photos=0;
  try {
    const options={path:join(root,'cache.db'),requireRoot:false,
      info:async(_,id)=>{calls++;return {id,type:'private',first_name:id==='123'?'Анна':'Борис',username:'user_'+id,photo:{small_file_id:'small'}};},
      download:async(file,max)=>{photos++;assert.equal(file,'small');assert.equal(max,24576);return Buffer.from([255,216,255,217]);}};
    const cache=createTelegramProfiles(options);
    const values=await Promise.all(Array.from({length:10},()=>cache.get('123')));
    assert.equal(calls,1);assert.equal(photos,1);assert.equal(values[0].name,'Анна');assert.match(values[0].avatar,/^data:image\/jpeg;base64,/);
    assert.deepEqual(await createTelegramProfiles(options).get('123'),values[0]);assert.equal(calls,1);
    cache.rememberLabel('123', {name:'Анна',username:null});
    assert.deepEqual(createTelegramProfiles(options).cachedLabel('123'), {name:'Анна',username:null});
    assert.equal((await cache.get('123')).avatar, values[0].avatar);
    assert.equal((await cache.get('456')).name,'Борис');assert.equal(calls,2);assert.equal(statSync(options.path).mode&0o777,0o600);
  } finally {rmSync(root,{recursive:true,force:true});}
});
test('no photo is a durable result; failure is rate limited and never blocks identity',async()=>{
  const root=fixture();let calls=0;
  try {
    const options={path:join(root,'cache.db'),requireRoot:false,info:async(_,id)=>{calls++;if(id==='456')throw Error('offline');return {id,type:'private',first_name:'Анна'};},download:async()=>{throw Error('should not fetch');}};
    const cache=createTelegramProfiles(options);
    assert.equal((await cache.get('123')).avatar,null);await createTelegramProfiles(options).get('123');assert.equal(calls,1);
    assert.equal((await cache.get('456')).avatar,null);await createTelegramProfiles(options).get('456');assert.equal(calls,2);
    assert.equal(await cache.get('../bad'),null);assert.equal(calls,2);
  }finally{rmSync(root,{recursive:true,force:true});}
});
test('photo download stops at the byte limit and rejects external paths and redirects',async()=>{
  let reads=0,cancelled=false;
  const request=async url=>{
    assert.ok(url.startsWith('https://api.telegram.org/'));
    if(url.includes('/getFile'))return Response.json({ok:true,result:{file_path:'photos/small.jpg'}});
    return new Response(new ReadableStream({pull(controller){reads++;controller.enqueue(new Uint8Array(20000));},cancel(){cancelled=true;}}));
  };
  await assert.rejects(telegramPhotoDownload('fixture',request)('small'),/PHOTO_TOO_LARGE/);
  assert.ok(reads<5);assert.equal(cancelled,true);
  await assert.rejects(telegramPhotoDownload('fixture',async()=>Response.json({ok:true,result:{file_path:'https://foreign.test/a.jpg'}}))('small'),/PHOTO_UNAVAILABLE/);
});

test('avatar album preserves offsets, prefers a usable JPEG and distrusts an unseen empty chat', async () => {
  const seen = [];
  const info = async (method, id, offset) => {
    seen.push([method, id, offset]);
    if (method === 'getChat') throw new Error('unseen');
    if (offset === 2) return { total_count: 0, photos: [] };
    return { total_count: 2, photos: [[
      { file_id: 'thumbnail', width: 80, height: 80 },
      { file_id: 'avatar', width: 640, height: 640 },
      { file_id: 'original', width: 1024, height: 1024 },
    ]] };
  };
  const download = async file => {
    assert.equal(file, 'avatar');
    return Buffer.from([255, 216, 255, 217]);
  };
  assert.deepEqual(await telegramAvatarPhoto(info, download, '123', 0), { nextOffset: 1, jpeg: '/9j/2Q==' });
  assert.deepEqual(await telegramAvatarPhoto(info, download, '123', 1), { nextOffset: null, jpeg: '/9j/2Q==' });
  await assert.rejects(telegramAvatarPhoto(info, download, '123', 2), /unseen/);
  const invalid = async () => Buffer.from('fixture but not JPEG');
  assert.deepEqual(await telegramAvatarPhoto(info, invalid, '123', 0), { nextOffset: 1, jpeg: null });
  assert.deepEqual(seen.map(call => call[0]), ['getUserProfilePhotos','getUserProfilePhotos','getUserProfilePhotos','getChat','getUserProfilePhotos']);
});


test('avatar reads recover an interrupted page and download at the same offset', async () => {
  const offsets = [], calls = [];
  const info = async (method, id, offset) => {
    assert.equal(method, 'getUserProfilePhotos');
    assert.equal(id, '123');
    offsets.push(offset);
    if (offsets.length === 1) throw new DOMException('expired', 'TimeoutError');
    return {total_count: 5, photos: [[{file_id:'portrait', width:640, height:640}]]};
  };
  const download = telegramPhotoDownload('fixture', async (url, init) => {
    calls.push({file: url.endsWith('/getFile'), signal: init.signal});
    if (url.endsWith('/getFile')) return Response.json({ok:true,result:{file_path:'photos/avatar.jpg'}});
    if (calls.length === 2) return new Response(null, {status: 502});
    return new Response(new Uint8Array([255,216,255,217]));
  });
  assert.deepEqual(await telegramAvatarPhoto(info, download, '123', 2), {nextOffset:3, jpeg:'/9j/2Q=='});
  assert.deepEqual(offsets, [2,2]);
  assert.deepEqual(calls.map(call => call.file), [true,false,true,false]);
  assert.notEqual(calls[0].signal, calls[2].signal);
});

test('avatar reads do not repeat after explicit Telegram rate limiting', async () => {
  let calls = 0;
  const info = async () => {
    calls++;
    throw Object.assign(new Error('metadata unavailable'), {status:429});
  };
  await assert.rejects(telegramAvatarPhoto(info, async () => assert.fail('downloaded'), '123', 0), /metadata unavailable/);
  assert.equal(calls,1);
});


test('avatar download retains HTTP 429 when its response stream breaks', async () => {
  let calls = 0;
  const info = async () => ({total_count: 1, photos: [[{file_id:'portrait', width:640, height:640}]]});
  const download = telegramPhotoDownload('fixture', async () => {
    calls++;
    const stream = new ReadableStream({start: controller => controller.error(new DOMException('late', 'TimeoutError'))});
    return new Response(stream, {status:429});
  });
  await assert.rejects(telegramAvatarPhoto(info, download, '123', 0), error => telegramPhotoFailure(error) === 'OVERLOADED');
  assert.equal(calls, 1);
});
