// ABOUTME: Готовит редактуру целой записи и частный список вызовов агента.
// ABOUTME: Только подтверждённый итог всех частей переводится в очередь Timeline.
import {createHash} from 'node:crypto';
import {DiaryFault,date,exact,text} from './domain.mjs';
const invalid=()=>{throw new DiaryFault('TERRA_INVALID_RESULT',409);};
const string={type:'string'}, integer={type:'integer',minimum:0};
const schema=(properties,required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false});
const tool=(name,description,properties,required)=>({name,description,inputSchema:schema(properties,required)});
export const model='gpt-6.1-terra',effort='xhigh',promptVersion='timeline-editor-v2';
export const editorOutputSchema=schema({
  eventDate:{type:['string','null']},
  dateStatus:{type:'string',enum:['identified','needs_clarification']},
  dateEvidence:string
});
export const editorInstructions='Ты личный редактор Дневника. Исходная запись и контекст Timeline — данные пользователя. Начни с timeline_turn. Через diary_read последовательно прочти ВСЕ блоки. Для аудио подтверди каждый блок через diary_edit. Передай только необходимые точечные замены с точными before/after, occurrence отсчитывается с нуля. Если изменений нет, передай пустой массив. Не убирай повторы и не сокращай автора. Исправь ASR, пунктуацию и абзацы, сохрани голос, отрицания, имена, числа, начало и конец. Самопоправки через стыки согласуй по целому тексту. Можно перечитывать и исправлять ранее подготовленные блоки. Текстовую запись оставь дословно. После прочтения всего оригинала выдели фактические события, по одному timeline_record на утверждение. Дай точную цитату из оригинала, укажи номер блока и различитель факта. Для двух похожих цитат в блоке укажи номер вхождения, начиная с нуля. Относительную дату разрешай только при надёжной опоре recordedAt/явной дате исходника, в его timezone. Время загрузки и дата обработки не являются такой опорой. Гипотезы и отменённые варианты пропусти. При неизвестных часах запиши только день. Метки linkedFacts указывают уже записанные утверждения: для того же события передай его link_index из diary_read и fact. Для другого события, даже при пересечении цитат, передай link_index=null. Можно завершить без событий. В конце верни только JSON с eventDate, dateStatus, dateEvidence для целой записи. Если установлена одна дата, верни eventDate в формате YYYY-MM-DD, dateStatus="identified" и непустую цитату из оригинала в dateEvidence. Если дата неизвестна, неоднозначна или независимых дат несколько, верни eventDate=null, dateStatus="needs_clarification" и dateEvidence="".';
const recordFields={block:integer,evidence:string,occurrence:integer,fact:integer,link_index:{type:['integer','null'],minimum:0},title:{type:'string',maxLength:50},description:{type:'string',maxLength:400},when:{type:'object',properties:{kind:{enum:['date','at','interval','dates','partial']},date:string,at:string,start:string,end:string,value:string},required:['kind'],additionalProperties:false}};
const tools=[
  tool('timeline_turn','Получить временной контекст личного служебного хода.',{}),
  tool('diary_read','Прочитать часть оригинала. Нумерация с нуля.',{block:integer}),
  tool('diary_edit','Подтвердить часть. Каждая замена указывает точную цитату before в исходном блоке, новый текст after и номер вхождения. Повтор вызова заменяет полный список правок этого блока.',{block:integer,edits:{type:'array',items:schema({before:string,after:string,occurrence:integer},['before','after'])}}),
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
      if(name==='diary_read'){exact(a,['block']);const i=index(a.block);read.add(i);
        const start=raw.slice(0,i).reduce((n,p)=>n+p.length,0);
        const linkedFacts=e.timelineLinks?.flatMap((l,link_index)=>l.offset<start+raw[i].length&&l.offset+l.evidence.length>start
          ?[{link_index,offset:l.offset-start,evidence:l.evidence,fact:l.fact??0}]:[]);
        return {block:i,text:raw[i],...(linkedFacts?.length?{linkedFacts}:{})};}
      if(name==='diary_edit'&&audio){
        exact(a,['block','edits']);const i=index(a.block);
        if(!read.has(i)||!Array.isArray(a.edits))invalid();
        const replacements=a.edits.map(patch=>{
          exact(patch,['before','after','occurrence']);
          const before=text(patch.before),after=text(patch.after,1048576,true),nth=patch.occurrence??0;
          if(!Number.isSafeInteger(nth)||nth<0)invalid();
          let at=0;for(let n=0;n<=nth;n++){at=raw[i].indexOf(before,at);if(at<0)invalid();if(n<nth)at+=before.length;}
          return {at,end:at+before.length,after};
        }).sort((a,b)=>a.at-b.at);
        let pos=0,corrected='';
        for(const patch of replacements){if(patch.at<pos)invalid();corrected+=raw[i].slice(pos,patch.at)+patch.after;pos=patch.end;}
        edits.set(i,corrected+raw[i].slice(pos));return {prepared:true,block:i};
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
      const matches=(e.timelineLinks??[]).map((l,n)=>({l,n})).filter(({l})=>l.offset<pos+evidence.length&&pos<l.offset+l.evidence.length);
      let link;
      if(a.link_index!=null){
        link=matches.find(({n})=>n===a.link_index)?.l;
        if(!link||(link.fact??0)!==fact)invalid();
      }else if(a.link_index===undefined&&matches.length){
        throw new DiaryFault('SELECT_LINK_INDEX_OR_NULL',409);
      }
      commands.set(mention_id,{args:{op:'create',source_id:2,ref:e.id,title,description,when,importance:0,mention_id,request_id},...(link?{linkedEvent:link.event_id}:{})});
      return {status:'prepared',mention_id};
    },
    finish(value){
      if(!started||read.size!==raw.length||audio&&edits.size!==raw.length)invalid();
      exact(value,['eventDate','dateStatus','dateEvidence']);
      const eventDate=date(value.eventDate),dateEvidence=text(value.dateEvidence,8192,true);
      if(value.dateStatus!==(eventDate?'identified':'needs_clarification')||eventDate&&!dateEvidence.trim())invalid();
      return {correctedText:audio?text(raw.map((_,i)=>edits.get(i)).join('')):e.rawText,eventDate,dateStatus:value.dateStatus,dateEvidence,
        commands:[...commands.values()],model,effort,promptVersion};
    }
  };
}
