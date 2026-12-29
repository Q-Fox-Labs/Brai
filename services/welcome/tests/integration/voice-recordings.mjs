// ABOUTME: Проверяет реальные ошибки декодера, хвосты кодеков и предельную длительность в Welcome.
// ABOUTME: Создаёт временные синтетические записи и не подключается к другим службам.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {prepareVoice} from '../../src/audio-input.mjs';
import {AUDIO_TOO_LONG} from '../../src/domain.mjs';

const run=promisify(execFile);
const prepare=bytes=>prepareVoice(bytes,{ffprobe:'/usr/bin/ffprobe'});

async function sample(t,extension,codec,seconds,rate){
 const directory=await mkdtemp(join(tmpdir(),'welcome-voice-'));
 t.after(()=>rm(directory,{recursive:true,force:true}));
 const path=join(directory,'voice.'+extension);
 await run('/usr/bin/ffmpeg',['-v','error','-f','lavfi','-i','anullsrc=r='+rate+':cl=mono',
  '-t',String(seconds),'-c:a',codec,'-map_metadata','-1',path]);
 return readFile(path);
}

test('повреждение WAV после заголовка и неизвестный кодек не приводят к техническому отказу',async t=>{
 const wav=await sample(t,'wav','pcm_u8',1,8000);
 assert.equal((await prepare(wav)).length,32000);
 for(const length of [2048,wav.length-1])assert.equal(await prepare(wav.subarray(0,length)),null);
 wav.writeUInt16LE(65535,20);
 assert.equal(await prepare(wav),null);
});

for(const [ext,codec] of [['ogg','libopus'],['mp3','libmp3lame'],['flac','flac']]){
 test('повреждённый '+ext+' не передаётся на частичную расшифровку',async t=>{
  const original=await sample(t,ext,codec,3,16000);
  assert.equal((await prepare(original)).length,96000);
  original.fill(0,Math.floor(original.length*0.92),Math.floor(original.length*0.96));
  assert.ok(await prepare(original)===null);
 });
}

for(const [ext,codec,rate] of [['ogg','libopus',16000],['mp3','libmp3lame',16000],['m4a','aac',44100]]){
 test('граница длительности '+ext+' без служебных отсчётов',async t=>{
  const exact=await prepare(await sample(t,ext,codec,600,rate));
  assert.equal(exact?.length,600*32000);
  assert.ok(await prepare(await sample(t,ext,codec,600.001,rate))===AUDIO_TOO_LONG);
 });
}

for(const [ext,codec] of [['ogg','libopus'],['mp3','libmp3lame'],['flac','flac']]){
 test('обрыв конца '+ext+' не урезает текст незаметно',async t=>{
  const original=await sample(t,ext,codec,3,16000);
  const cut=ext==='mp3'?Math.floor(original.length/5):5;
  assert.ok(await prepare(original.subarray(0,original.length-cut))===null);
  if(ext==='ogg'){
   const finalPage=original.lastIndexOf('OggS');
   assert.ok(finalPage>0);
   assert.ok(await prepare(original.subarray(0,finalPage))===null);
   const previous=original.lastIndexOf('OggS',finalPage-1);
   assert.ok(previous>0);
   const missing=Buffer.concat([original.subarray(0,previous),original.subarray(finalPage)]);
   assert.ok(await prepare(missing)===null);
  }
 });
}
