// ABOUTME: Сравнивает моменты и календарные дни, сохраняя исходную точность.
// ABOUTME: Скользящие окна измеряются часами, календарный поиск использует зону профиля.
export class Fault extends Error {
  constructor(code, field) { super(code); this.code = code; this.field = field; }
}
export function requireField(condition, field) {
  if (!condition) throw new Fault('INVALID_ARGUMENT', field);
}
export function keys(value, allowed, field = 'arguments') {
  requireField(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(k => allowed.includes(k)), field);
}
function day(value, field) {
  requireField(typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value, field);
  return value;
}
function instant(value, field) {
  requireField(typeof value === 'string' &&
    /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value) &&
    Number.isFinite(Date.parse(value)), field);
  day(value.slice(0,10), field);
  return Date.parse(value);
}
export function calendar(zone) {
  let format;
  try { format = new Intl.DateTimeFormat('sv-SE', {timeZone:zone, year:'numeric',month:'2-digit',day:'2-digit',hourCycle:'h23',hour:'2-digit',minute:'2-digit',second:'2-digit',timeZoneName:'longOffset'}); }
  catch { throw new Fault('INVALID_ARGUMENT','timezone'); }
  const parts = ms => Object.fromEntries(format.formatToParts(ms).map(p=>[p.type,p.value]));
  const date = ms => { const p=parts(ms); return [p.year.padStart(4,'0'),p.month,p.day].join('-'); };
  // Начало местной даты может приходиться на смену смещения или пропущенную полночь.
  const midnight = d => {
    let lo=Date.parse(d)-86400000, hi=Date.parse(d)+86400000;
    while (lo<hi) { const mid=Math.floor((lo+hi)/2); if (date(mid)<d) lo=mid+1; else hi=mid; }
    return lo;
  };
  return {date, midnight, clock(ms) {const p=parts(ms);return p.hour+':'+p.minute+':'+p.second+new Date(ms).toISOString().slice(19,23)+(p.timeZoneName.slice(3)||'+00:00');}};
}
const tomorrow = d => new Date(Date.parse(d)+86400000).toISOString().slice(0,10);
export function normalizeWhen(value, now) {
  keys(value,['kind','at','date','start','end','value'],'when');
  const allowed={now:[],at:['at'],date:['date'],interval:['start','end'],dates:['start','end'],partial:['value']};
  requireField(Object.hasOwn(allowed,value.kind),'when.kind');
  keys(value,['kind',...allowed[value.kind]],'when');
  switch(value.kind) {
    case 'now': return {kind:'at',at:new Date(now).toISOString()};
    case 'at': instant(value.at,'when.at'); break;
    case 'date': day(value.date,'when.date'); break;
    case 'interval': requireField(instant(value.start,'when.start')<instant(value.end,'when.end'),'when.end'); break;
    case 'dates': requireField(day(value.start,'when.start')<=day(value.end,'when.end'),'when.end'); break;
    case 'partial': requireField(typeof value.value==='string' && value.value.trim(),'when.value'); break;
  }
  return {...value};
}
function span(w,cal) {
  if(w.kind==='partial')return null;
  if(w.kind==='at')return {a:Date.parse(w.at),b:Date.parse(w.at),point:true,timed:true};
  if(w.kind==='interval')return {a:Date.parse(w.start),b:Date.parse(w.end),timed:true};
  return {a:cal.midnight(w.date??w.start),b:cal.midnight(tomorrow(w.date??w.end)),timed:false};
}
/** Создаёт предикат точного момента, полуоткрытого интервала или целых местных дней. */
export function timeFilter(t,cal) {
  const names={at:['at'],range:['from','until'],date:['date'],dates:['first','last']};
  requireField(t && Object.hasOwn(names,t.kind),'time.kind');keys(t,['kind',...names[t.kind]],'time');
  let a,b;
  const timed=t.kind==='at'||t.kind==='range';
  if(t.kind==='at')a=b=instant(t.at,'time.at');
  if(t.kind==='range'){a=t.from===undefined?-Infinity:instant(t.from,'time.from');b=t.until===undefined?Infinity:instant(t.until,'time.until');}
  if(!timed){
    const first=t.kind==='date'?day(t.date,'time.date'):t.first,last=t.kind==='date'?first:t.last;
    a=first===undefined?-Infinity:cal.midnight(day(first,'time.first'));
    b=last===undefined?Infinity:cal.midnight(tomorrow(day(last,'time.last')));
  }
  requireField(t.kind==='at'||a<b && (Number.isFinite(a)||Number.isFinite(b)),'time');
  return w=>{const s=span(w,cal);if(!s||timed&&!s.timed)return false;
    if(t.kind==='at')return s.point?s.a===a:s.a<=a&&a<s.b;
    return s.point?s.a>=a&&s.a<b:s.a<b&&a<s.b;};
}
const compare=(a,b)=>a<b?-1:a>b?1:0;
export function chronological(w,cal) {return span(w,cal)?.a??null;}
/** Рассчитывает единственную, полностью отсортированную проекцию каждого события. */
export function layers(events,now,cal) {
  const result={near:[],week:[],season:[],on_this_day:[]},today=cal.date(now);
  for(const e of events){
    const w=e.when,s=span(w,cal);if(!s)continue;
    const ongoing=!s.point&&s.a<=now&&now<s.b;
    const delta=(s.a-now)/3600000;
    const date=s.timed?cal.date(s.a):w.date??w.start;
    const row={id:e.event_id,date,title:e.title,source_id:e.source_id,ref:e.ref};
    let layer;
    if(ongoing||delta>=0&&delta<48)layer='near';
    else if(delta>=48&&delta<168)layer='week';
    else if(delta>=168&&delta<=672)layer='season';
    else if(date<today&&date.slice(5)===today.slice(5)&&e.importance>0)layer='on_this_day';
    else continue;
    if(layer==='on_this_day')row.importance=e.importance;
    else {
      if(w.end){const endDate=s.timed?cal.date(s.b):w.end;if(endDate!==date)row.end_date=endDate;}
      if(layer!=='season'&&s.timed){row.start=cal.clock(s.a);if(w.end)row.end=cal.clock(s.b);}
      if(layer==='near'){row.description=e.description;if(ongoing&&(s.timed||w.kind==='dates'))row.ongoing=true;}
    }
    result[layer].push(row);
  }
  for(const [key,rows] of Object.entries(result))rows.sort((a,b)=>
    Number(!!b.ongoing)-Number(!!a.ongoing)||(key==='on_this_day'?-1:1)*compare(a.date,b.date)||
    (a.start&&b.start?compare(Date.parse(a.date+'T'+a.start),Date.parse(b.date+'T'+b.start)):compare(a.start??'',b.start??''))||compare(a.id,b.id));
  return result;
}
export function changes(previous,current) {
  const index=layers=>new Map(Object.entries(layers).flatMap(([layer,rows])=>rows.map(event=>[event.id,{layer,event}])));
  const before=index(previous),after=index(current),delta=[];
  for(const [id,{layer}] of before)if(!after.has(id))delta.push({op:'remove',layer,id});
  for(const [id,{layer,event}] of after){
    const old=before.get(id);
    if(!old||old.layer!==layer||Object.keys(event).length!==Object.keys(old.event).length||Object.keys(event).some(k=>old.event[k]!==event[k]))
      delta.push({op:'upsert',...(old&&old.layer!==layer?{from:old.layer}:{}),layer,event});
  }
  return delta;
}
