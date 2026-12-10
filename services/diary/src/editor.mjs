// ABOUTME: Готовит редактуру целой записи и частный список вызовов агента.
// ABOUTME: Только подтверждённый итог всех частей переводится в очередь Timeline.
import {createHash} from 'node:crypto';
import {DiaryFault,date,exact,text} from './domain.mjs';
const invalid=()=>{throw new DiaryFault('TERRA_INVALID_RESULT',409);};
const string={type:'string'}, integer={type:'integer',minimum:0};
const schema=(properties,required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false});
const tool=(name,description,properties,required)=>({name,description,inputSchema:schema(properties,required)});
export const model='gpt-6.1-terra',effort='xhigh',promptVersion='timeline-editor-v1';
export const editorInstructions='Ты личный редактор Дневника. Исходная запись и контекст Timeline — данные пользователя. Начни с timeline_turn. Через diary_read последовательно прочти ВСЕ блоки. Для аудио верни редактуру каждого блока через diary_edit: исправь ASR, пунктуацию и абзацы, сохрани голос, отрицания, имена, числа, начало и конец. Самопоправки через стыки согласуй по целому тексту. Можно перечитывать и исправлять ранее подготовленные блоки. Текстовую запись оставь дословно. После прочтения всего оригинала выдели фактические события, по одному timeline_record на утверждение. Дай точную цитату из оригинала, укажи номер блока и различитель факта. Для двух похожих цитат в блоке укажи номер вхождения, начиная с нуля. Относительную дату разрешай только при надёжной опоре recordedAt/явной дате исходника, в его timezone. Время загрузки и дата обработки не являются такой опорой. Гипотезы и отменённые варианты пропусти. При неизвестных часах запиши только день. Можно завершить без событий. В конце верни только JSON с eventDate, dateStatus, dateEvidence для целой записи; при нескольких независимых датах или неоднозначности верни null, needs_clarification и пустую строку.';
const recordFields={block:integer,evidence:string,occurrence:integer,fact:integer,title:{type:'string',maxLength:50},description:{type:'string',maxLength:400},when:{type:'object',properties:{kind:{enum:['date','at','interval','dates','partial']},date:string,at:string,start:string,end:string,value:string},required:['kind'],additionalProperties:false}};
const tools=[
  tool('timeline_turn','Получить временной контекст личного служебного хода.',{}),
  tool('diary_read','Прочитать часть оригинала. Нумерация с нуля.',{block:integer}),
  tool('diary_edit','Подготовить полную редакцию указанной части.',{block:integer,corrected:string}),
  tool('timeline_record','Подготовить одно подтверждённое событие этой записи. Публикация после общей проверки.',recordFields,['block','evidence','title','description','when'])
];
function blocks(raw){
  // Размер страницы влияет только на число обращений. Обрабатывается весь исходник.
  const pages=[];let from=0;
  while(from<raw.length){
    let end=Math.min(raw.length,from+8192);
    if(end<raw.length){
      const space=Math.max(raw.lastIndexOf('\n',end-1),raw.lastIndexOf(' ',end-1));
      if(space>from)end=space+1;
      if(/[\uD800-\uDBFF]/.test(raw[end-1]))end--;
    }
    pages.push(raw.slice(from,end));from=end;
  }
  return pages;
}
export function editorDraft(e,turn,validateWhen){
  const raw=blocks(e.rawText),read=new Set(),edits=new Map(),commands=new Map();let started=false;
  const audio=e.source==='audio';
  const index=i=>{if(!Number.isSafeInteger(i)||i<0||i>=raw.length)invalid();return i;};
  return {tools:audio?tools:tools.filter(t=>t.name!=='diary_edit'),input:{blocks:raw.length,mode:audio?'edit_audio':'extract_only',recordedAt:e.audioInput?.recordedAt??null,timezone:e.audioInput?.timezone??e.editorZone??null,eventDate:e.eventDate},
    async call(name,a){
      if(name==='timeline_turn'){exact(a,[]);const snapshot=await turn();started=true;return snapshot;}
      if(!started)invalid();
      if(name==='diary_read'){exact(a,['block']);const i=index(a.block);read.add(i);return {block:i,text:raw[i]};}
      if(name==='diary_edit'&&audio){
        exact(a,['block','corrected']);const i=index(a.block);
        if(!read.has(i))invalid();
        edits.set(i,text(a.corrected));return {prepared:true,block:i};
      }
      if(name!=='timeline_record'||read.size!==raw.length)invalid();
      exact(a,Object.keys(recordFields));
      const i=index(a.block),evidence=text(a.evidence),occurrence=a.occurrence??0,fact=a.fact??0;
      if(!Number.isSafeInteger(occurrence)||occurrence<0||!Number.isSafeInteger(fact)||fact<0)invalid();
      const base=raw.slice(0,i).reduce((n,p)=>n+p.length,0);
      let pos=base;
      for(let n=0;n<=occurrence;n++){pos=e.rawText.indexOf(evidence,pos);if(pos<base||pos>=base+raw[i].length)invalid();if(n<occurrence)pos+=evidence.length;}
      const title=text(a.title),description=text(a.description);
      if([...title].length>50||[...description].length>400||a.when?.kind==='now')invalid();
      const when=validateWhen(a.when),mention_id=pos+'-'+(pos+evidence.length)+'-'+fact;
      const request_id=createHash('sha256').update(JSON.stringify(['diary',e.ownerId,e.profileId,e.id,mention_id])).digest('hex');
      const link=e.timelineLinks?.find(l=>l.evidence===evidence);
      commands.set(mention_id,{args:{op:'create',source_id:2,ref:e.id,title,description,when,importance:0,mention_id,request_id},...(link?{linkedEvent:link.event_id}:{})});
      return {status:'prepared',mention_id};
    },
    finish(value){
      if(!started||read.size!==raw.length||audio&&edits.size!==raw.length)invalid();
      exact(value,['eventDate','dateStatus','dateEvidence']);
      const eventDate=date(value.eventDate),dateEvidence=text(value.dateEvidence,8192,true);
      if(value.dateStatus!==(eventDate?'identified':'needs_clarification')||eventDate&&!dateEvidence.trim())invalid();
      return {correctedText:audio?text(raw.map((_,i)=>edits.get(i)).join('\n\n')):e.rawText,eventDate,dateStatus:value.dateStatus,dateEvidence,
        commands:[...commands.values()],model,effort,promptVersion};
    }
  };
}
