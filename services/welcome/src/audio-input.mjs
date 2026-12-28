// ABOUTME: Проверяет звук Welcome после декодирования и делит его на части для GigaAM.
// ABOUTME: Сохраняет порядок отсчётов и передаёт только WAV без исходных метаданных.
import {execFile} from 'node:child_process';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {constants,tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {promisify} from 'node:util';
import {AUDIO_SECONDS,AUDIO_TOO_LONG} from './domain.mjs';

const execute=promisify(execFile);
const inputOptions=['-protocol_whitelist','file','-format_whitelist','ogg,wav,flac,mp3,mov,mp4,m4a,3gp,3g2,mj2'];
const rate=16000,sampleBytes=2;
const maximumBytes=AUDIO_SECONDS*rate*sampleBytes;
// AIDEV-NOTE: Один вызов GigaAM в RELEASE принимает до 180 секунд. Ввод Welcome длиннее.
const partFrames=180*rate;
const invalidData=-1094995529; // AVERROR_INVALIDDATA
const endOfFile=-541478725; // AVERROR_EOF
// AIDEV-NOTE: При потере пакета FFmpeg иногда выдаёт часть звука и завершает процесс с кодом 0.
const damaged=/invalid data found when processing input|corrupt input packet|CRC mismatch|no decoder found for:|error while decoding stream|error submitting a packet to the decoder|filesize and duration do not match|invalid new backstep/i;

/** Проверяет границы страниц и их порядок в одном потоке Ogg (RFC 3533, раздел 6). */
function completeOgg(bytes){
 let offset=0,ended=true,serial,expected;
 while(offset<bytes.length){
  if(offset+27>bytes.length||bytes.toString('latin1',offset,offset+4)!=='OggS')return false;
  const flags=bytes[offset+5],stream=bytes.readUInt32LE(offset+14),page=bytes.readUInt32LE(offset+18);
  if(ended!==Boolean(flags&2))return false;
  if(!ended&&(serial!==stream||expected!==page))return false;
  serial=stream;
  expected=(page+1)>>>0;
  ended=Boolean(flags&4);
  const sizes=offset+27,body=sizes+bytes[offset+26];
  if(body>bytes.length)return false;
  offset=body;
  for(let index=sizes;index<body;index++)offset+=bytes[index];
 }
 return ended&&offset>0&&offset===bytes.length;
}

/** Сверяет количество декодированных отсчётов с длиной записи в STREAMINFO. */
function missingFlacSamples(info,frames){
 if(info.format.format_name!=='flac')return false;
 const track=info.streams[0],hz=Number(track.sample_rate);
 if(!Number.isSafeInteger(hz)||hz<=0||track.time_base!=='1/'+hz||!Number.isSafeInteger(track.duration_ts))return false;
 return frames<Math.floor(track.duration_ts*rate/hz);
}

/** Проверяет, оборвался ли блок метаданных FLAC до его объявленной границы (RFC 9639, раздел 8.1). */
function truncatedFlacMetadata(bytes){
 if(bytes.subarray(0,4).toString('latin1')!=='fLaC')return false;
 let offset=4;
 while(offset+4<=bytes.length){
  const last=bytes[offset]&0x80;
  offset+=4+bytes.readUIntBE(offset+1,3);
  if(offset>bytes.length)return true;
  if(last)return false;
 }
 return true;
}

/** Отличает испорченную запись от недоступности программы и файловой системы. */
async function probeAudio(ffprobe,file,bytes){
 try{
  const {stdout,stderr}=await execute(ffprobe,[
   '-v','warning',...inputOptions,
   '-show_error','-show_entries','format=duration,format_name:stream=codec_type,codec_name,profile,sample_rate,duration_ts,time_base','-of','json',file
  ]);
  if(damaged.test(stderr))return null;
  return JSON.parse(stdout);
 }catch(error){
  if(!Number.isInteger(error.code)||!error.stdout)throw error;
  let code;
  try{code=JSON.parse(error.stdout)?.error?.code;}catch{throw error;}
  if([invalidData,endOfFile,-constants.errno.EINVAL].includes(code))return null;
  // Оборванный заголовок FLAC даёт EIO даже при полностью записанном файле.
  if(code===-constants.errno.EIO&&truncatedFlacMetadata(bytes))return null;
  throw error;
 }
}


/** Учитывает дополнение до целого пакета AAC LC только при известной длительности дорожки M4A. */
function aacTail(info){
 const track=info.streams[0],hz=Number(track.sample_rate),frames=track.duration_ts;
 if(!info.format.format_name?.split(',').includes('m4a')||track.codec_name!=='aac'||track.profile!=='LC'||
    !Number.isSafeInteger(hz)||hz<=0||track.time_base!=='1/'+hz||
    !Number.isSafeInteger(frames)||frames<=0||frames>AUDIO_SECONDS*hz)return null;
 const packetSamples=1024;
 const padded=Math.ceil(frames/packetSamples)*packetSamples*rate/hz;
 return {samples:Math.round(frames*rate/hz),min:Math.floor(padded),max:Math.ceil(padded)};
}

/** Ограничивает декодирование числом отсчётов, чтобы задержка кодека не сокращала доступные десять минут. */
async function decode(ffmpeg,file,info){
 const tail=aacTail(info);
 const maxBuffer=Math.max(maximumBytes,(tail?.max??0)*sampleBytes)+sampleBytes;
 try{
  const {stdout,stderr}=await execute(ffmpeg,[
   '-nostdin','-v','error','-xerror',...inputOptions,'-i',file,'-map','0:a:0','-vn','-sn','-dn',
   '-map_metadata','-1','-ac','1','-ar',String(rate),'-c:a','pcm_s16le','-f','s16le','pipe:1'
  ],{encoding:'buffer',maxBuffer});
  if(damaged.test(stderr))return null;
  if(stderr.length)throw Error('WELCOME_AUDIO_DECODE_INCOMPLETE');
  if(!stdout.length||stdout.length%sampleBytes!==0)return null;
  const frames=stdout.length/sampleBytes;
  if(missingFlacSamples(info,frames))return null;
  if(tail&&frames>=tail.min&&frames<=tail.max)return stdout.subarray(0,tail.samples*sampleBytes);
  if(stdout.length>maximumBytes)return AUDIO_TOO_LONG;
  return stdout;
 }catch(error){
  if(error.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER'&&error.stdout?.length>maximumBytes)return AUDIO_TOO_LONG;
  if(Number.isInteger(error.code)&&damaged.test(error.stderr))return null;
  throw error;
 }
}

/** Открывает только один аудиопоток в отдельном временном каталоге. */
export async function prepareVoice(bytes,config){
 if(!Buffer.isBuffer(bytes))throw Error('WELCOME_AUDIO_NOT_PREPARED');
 const scratch=await mkdtemp(join(tmpdir(),'welcome-audio-'));
 try{
  const file=join(scratch,'audio');
  await writeFile(file,bytes,{mode:0o600});
  const info=await probeAudio(config.ffprobe,file,bytes);
  const duration=Number(info?.format?.duration);
  if(!Number.isFinite(duration)||duration<=0||info.streams?.length!==1||info.streams[0].codec_type!=='audio')return null;
  if(info.format.format_name==='ogg'&&!completeOgg(bytes))return null;
  return await decode(join(dirname(config.ffprobe),'ffmpeg'),file,info);
 }finally{
  await rm(scratch,{recursive:true,force:true});
 }
}

/** Выбирает последнюю тихую паузу перед границей части по тому же правилу, что и аудиодневник. */
function partLength(pcm){
 const available=pcm.length/sampleBytes;
 if(available<=partFrames)return available;
 const width=rate/5;
 let chosen=partFrames,best=200;
 for(let start=partFrames-15*rate;start+width<=partFrames;start+=width){
  let sum=0;
  for(let n=start;n<start+width;n++)sum+=Math.abs(pcm.readInt16LE(n*sampleBytes));
  const level=sum/width;
  if(level<=best){best=level;chosen=start+width/2;}
 }
 return chosen;
}

/** Даёт каждой части свой заголовок WAV. Каждый отсчёт входит ровно в одну часть. */
export function* voiceParts(pcm){
 while(pcm.length){
  const size=partLength(pcm)*sampleBytes;
  const header=Buffer.alloc(44);
  header.write('RIFF');header.writeUInt32LE(36+size,4);header.write('WAVEfmt ',8);
  header.writeUInt32LE(16,16);header.writeUInt16LE(1,20);header.writeUInt16LE(1,22);
  header.writeUInt32LE(rate,24);header.writeUInt32LE(rate*sampleBytes,28);
  header.writeUInt16LE(sampleBytes,32);header.writeUInt16LE(16,34);
  header.write('data',36);header.writeUInt32LE(size,40);
  yield Buffer.concat([header,pcm.subarray(0,size)]);
  pcm=pcm.subarray(size);
 }
}
