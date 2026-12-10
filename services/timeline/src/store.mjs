// ABOUTME: Обслуживает изменения, поиски и квитанции Timeline в транзакции владельца.
// ABOUTME: Чтение проверяет источники заново, включая сохранённые снимки.
import {randomUUID,createHash,createHmac,timingSafeEqual} from 'node:crypto';
import {Fault,keys,requireField,normalizeWhen,timeFilter,calendar,chronological,layers,changes} from './time.mjs';
const usage='На каждом личном ходе вызови timeline_turn. Новые факты с датой или метку сейчас запиши через timeline_record. Поиск: timeline_search и timeline_search_time. Карточка: timeline_get. Источники: 1 — dialogues_exchange(action=dialogue_get) по ref, 2 — diary_get по ref.';
const stable=v=>JSON.stringify(v,(_,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x);
const digest=v=>createHash('sha256').update(stable(v)).digest('hex');
const uuid=/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const nonempty=v=>typeof v==='string'&&v.trim().length>0&&!v.includes('\0')&&v.isWellFormed();
function fields(a){
  for(const [key,max] of [['title',50],['description',400]]){if(!nonempty(a[key])||Array.from(a[key]).length>max)throw Object.assign(new Fault('INVALID_ARGUMENT',key),{max_length:max});}
  requireField(Number.isInteger(a.importance)&&a.importance>=0&&a.importance<=3,'importance');
}
function card(row){return {...row.document,event_id:row.event_id,revision:row.revision,source_id:row.source_id,ref:row.ref};}
function ref(source,ref){return source===1?/^D[1-9]\d*$/.test(ref):source===2&&uuid.test(ref);}
function encode(key,v){const data=Buffer.from(JSON.stringify(v)).toString('base64url');return data+'.'+createHmac('sha256',key).update(data).digest('base64url');}
function decode(key,token){
  requireField(typeof token==='string','cursor');const [data,mac,...extra]=token.split('.');
  const expected=createHmac('sha256',key).update(data).digest();
  requireField(!extra.length&&typeof mac==='string'&&Buffer.from(mac,'base64url').length===expected.length&&timingSafeEqual(expected,Buffer.from(mac,'base64url')),'cursor');
  try{return JSON.parse(Buffer.from(data,'base64url').toString());}catch{throw new Fault('INVALID_ARGUMENT','cursor');}
}
/** pageSize может уменьшить страницу поиска. Клиент продолжает до пустого next_cursor. */
export function createTimeline(pool,{sourceAccess,cursorKey,clock=Date.now,pageSize=50}){
  return async function invoke(p,name,a={}){
    if(!p?.owner||!p.profile||!p.thread||!p.instance||!p.turn||p.private!==true||!['user','admin','creator'].includes(p.role))throw new Fault('ACCESS_DENIED');
    if(a?.source_id===2&&typeof a.ref==='string')a={...a,ref:a.ref.toLowerCase()};
    const db=await pool.connect(),owner=JSON.stringify([p.owner,p.profile]), now=clock();
    const seen=new Map(),q=(sql,params=[])=>db.query(sql,params);
    const access=async(s,r)=>{const k=s+':'+r;if(!seen.has(k))seen.set(k,await sourceAccess(p,s,r));return seen.get(k);};
    const accessible=async(s,r)=>{if(!await access(s,r))throw new Fault('NOT_FOUND');};
    const find=async id=>{requireField(uuid.test(id),'event_id');const row=(await q('SELECT * FROM timeline.events WHERE event_id=$1 AND owner=$2',[id,owner])).rows[0];if(!row)throw new Fault('NOT_FOUND');await accessible(row.source_id,row.ref);return row;};
    async function record(){
      const op=a.op;
      requireField(['create','update','withdraw'].includes(op),'op');
      const editable=['when','title','description','importance'];
      const base=['op','request_id'];
      keys(a,op==='create'?[...base,...editable,'source_id','ref','mention_id']:[...base,'event_id','expected_revision',...(op==='update'?editable:[])]);
      requireField(nonempty(a.request_id),'request_id');
      if(p.diaryRef && (op!=='create'||a.source_id!==2||a.ref!==p.diaryRef))throw new Fault('ACCESS_DENIED');
      const commandKey=JSON.stringify([op,a.request_id]);
      const hash=digest(a),old=(await q('SELECT * FROM timeline.commands WHERE owner=$1 AND request_id=$2',[owner,commandKey])).rows[0];
      if(old){if(old.hash!==hash)throw new Fault('IDEMPOTENCY_CONFLICT');await find(old.receipt.event_id);return old.receipt;}
      let receipt;
      if(op==='create'){
        requireField(ref(a.source_id,a.ref),'ref');requireField(nonempty(a.mention_id),'mention_id');
        await accessible(a.source_id,a.ref);
        const value={title:a.title,description:a.description,importance:a.importance??0,when:normalizeWhen(a.when,now)};
        fields(value);
        const h=digest({...value,when:a.when}),same=(await q('SELECT * FROM timeline.events WHERE owner=$1 AND source_id=$2 AND ref=$3 AND mention=$4',[owner,a.source_id,a.ref,a.mention_id])).rows[0];
        if(same){
          if(same.creation_hash!==h)throw Object.assign(new Fault('MENTION_CONFLICT'),{event_id:same.event_id});
          receipt={event_id:same.event_id,revision:same.revision,status:same.withdrawn?'withdrawn':'existing'};
        }else{
          const event_id=randomUUID();
          await q('INSERT INTO timeline.events(owner,event_id,source_id,ref,mention,creation_hash,revision,document) VALUES($1,$2,$3,$4,$5,$6,1,$7)',[owner,event_id,a.source_id,a.ref,a.mention_id,h,value]);
          receipt={event_id,revision:1,status:'created'};
        }
      }else{
        const row=await find(a.event_id);
        requireField(Number.isSafeInteger(a.expected_revision)&&a.expected_revision>0,'expected_revision');
        if(row.withdrawn||row.revision!==a.expected_revision)throw new Fault('REVISION_CONFLICT');
        const value={...row.document};
        if(op==='update'){requireField(editable.some(k=>Object.hasOwn(a,k)),'op');for(const k of editable)if(Object.hasOwn(a,k))value[k]=k==='when'?normalizeWhen(a.when,now):a[k];fields(value);}
        await q('UPDATE timeline.events SET document=$3,withdrawn=$4,revision=revision+1,updated_at=now() WHERE owner=$1 AND event_id=$2',[owner,row.event_id,value,op==='withdraw']);
        receipt={event_id:row.event_id,revision:row.revision+1,status:op==='withdraw'?'withdrawn':'updated'};
      }
      await q('INSERT INTO timeline.commands VALUES($1,$2,$3,$4)',[owner,commandKey,hash,receipt]);return receipt;
    }
    async function candidates(query){
      const sql="SELECT * FROM timeline.events WHERE owner=$1 AND NOT withdrawn"+(query?" AND NOT EXISTS (SELECT 1 FROM unnest(tsvector_to_array(to_tsvector('simple',$2))) word WHERE NOT (CASE WHEN numnode(plainto_tsquery('russian',word))>0 THEN to_tsvector('russian',(document->>'title')||' '||(document->>'description')) @@ plainto_tsquery('russian',word) ELSE to_tsvector('simple',(document->>'title')||' '||(document->>'description')) @@ plainto_tsquery('simple',word) END))":"");
      return (await q(sql,query?[owner,query]:[owner])).rows.map(card);
    }
    async function visible(items){
      const result=[];
      for(const e of items)if(await access(e.source_id,e.ref))result.push(e);
      return result;
    }
    async function search(byTime){
      keys(a,['query','source_id','ref','min_importance','max_importance','order','cursor','timezone',...(byTime?['time']:[])]);
      requireField(!Object.hasOwn(a,'query')||nonempty(a.query),'query');
      requireField(a.source_id===undefined||[1,2].includes(a.source_id),'source_id');
      requireField(a.ref===undefined||ref(a.source_id,a.ref),'ref');
      const min=a.min_importance??0,max=a.max_importance??3;
      requireField(Number.isInteger(min)&&Number.isInteger(max)&&min>=0&&max<=3&&min<=max,'importance');
      requireField(byTime||a.query||a.source_id||a.min_importance!==undefined||a.max_importance!==undefined,'query');
      requireField(a.order===undefined||['asc','desc'].includes(a.order),'order');
      const zone=a.timezone??p.zone,cal=calendar(zone),matches=byTime?timeFilter(a.time,cal):()=>true;
      const filtered=(await candidates(a.query)).filter(e=>(!a.source_id||a.source_id===e.source_id)&&(!a.ref||a.ref===e.ref)&&
        e.importance>=min&&e.importance<=max&&matches(e.when));
      const items=(await visible(filtered)).map(e=>{const {description,...item}=e;return item;});
      items.sort((x,y)=>{const l=chronological(x.when,cal),r=chronological(y.when,cal);if((l===null)!==(r===null))return l===null?1:-1;return ((l??0)-(r??0)||x.event_id.localeCompare(y.event_id))*(a.order==='desc'?-1:1);});
      const {cursor,...args}=a, stamp=digest([owner,name,zone,args,items.map(e=>[e.event_id,e.revision])]);
      let offset=0;if(cursor){const c=decode(cursorKey,cursor);if(c.stamp!==stamp)throw new Fault('RESTART_SEARCH');offset=c.offset;}
      return {items:items.slice(offset,offset+pageSize),timezone:zone,next_cursor:offset+pageSize<items.length?encode(cursorKey,{stamp,offset:offset+pageSize}):null};
    }
    async function turn(){
      keys(a,['request_id','receipt','cursor']);const request=a.request_id??p.turn;
      requireField(nonempty(request),'request_id');
      const scope=[owner,p.thread,p.instance],scopeSQL='owner=$1 AND thread=$2 AND instance=$3';
      await q('INSERT INTO timeline.recipients(owner,thread,instance) VALUES($1,$2,$3) ON CONFLICT(owner,thread,instance) DO UPDATE SET last_seen=now()',scope);
      const lookup=async(column,value)=>(await q('SELECT * FROM timeline.deliveries WHERE '+scopeSQL+' AND '+column+'=$4',[...scope,value])).rows[0];
      let previous;
      if(a.receipt){requireField(uuid.test(a.receipt),'receipt');previous=await lookup('delivery_id',a.receipt);}
      const recipient=(await q('SELECT accepted FROM timeline.recipients WHERE '+scopeSQL,scope)).rows[0];
      if(previous&&BigInt(previous.seq)<BigInt(recipient.accepted))previous=undefined;
      if(previous)await q('UPDATE timeline.recipients SET accepted=$4 WHERE '+scopeSQL,[...scope,previous.seq]);
      const saved=await lookup('request_id',request);
      const requestHash=digest([p.turn,p.zone,a.receipt??null]);
      if(saved&&saved.reply.requestHash!==requestHash)throw new Fault('IDEMPOTENCY_CONFLICT');
      if(a.cursor&&!saved)throw new Fault('RESTART_TURN');
      let reply=saved?.reply,version=saved?.seq;
      if(saved){
        for(const rows of Object.values(saved.snapshot))for(const e of rows)if(!await access(e.source_id,e.ref))reply=undefined;
      }
      if(!reply){
        const snapshot=layers(await candidates(),now,calendar(p.zone));
        for(const [key,rows] of Object.entries(snapshot))snapshot[key]=await visible(rows);
        const delta=previous&&!saved&&previous.reply.timezone===p.zone?changes(previous.snapshot,snapshot):null;
        reply={requestHash,mode:delta===null?'snapshot':delta.length?'delta':'unchanged',as_of:new Date(now).toISOString(),timezone:p.zone,usage,delivery_id:randomUUID(),base_id:delta===null?null:previous.delivery_id,base_version:delta===null?null:previous.seq,...(delta===null?{layers:snapshot}:delta.length?{changes:delta}:{})};
        if(saved)await q('DELETE FROM timeline.deliveries WHERE '+scopeSQL+' AND request_id=$4',[...scope,request]);
        version=(await q('INSERT INTO timeline.deliveries(owner,thread,instance,turn_id,request_id,delivery_id,snapshot,reply) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING seq',[...scope,p.turn,request,reply.delivery_id,snapshot,reply])).rows[0].seq;
      }
      const {requestHash:_,...out}=reply;out.version=version;
      const rows=out.layers?Object.entries(out.layers).flatMap(([layer,entries])=>entries.map(event=>({layer,event}))):out.changes??[];
      let offset=0;if(a.cursor){const c=decode(cursorKey,a.cursor);if(c.id!==out.delivery_id)throw new Fault('RESTART_TURN');offset=c.offset;}
      if(rows.length>pageSize){
        const part=rows.slice(offset,offset+pageSize);
        if(out.layers){out.layers={near:[],week:[],season:[],on_this_day:[]};for(const {layer,event} of part)out.layers[layer].push(event);}
        else out.changes=part;
        out.next_cursor=offset+part.length<rows.length?encode(cursorKey,{id:out.delivery_id,offset:offset+part.length}):null;
      }
      return out;
    }
    try{
      await q('BEGIN');await q("SELECT set_config('timeline.owner',$1,true),pg_advisory_xact_lock(hashtextextended($1,0))",[owner]);
      let value;
      if(name==='timeline_record')value=await record();
      else if(name==='timeline_get'){keys(a,['event_id']);const row=await find(a.event_id);if(row.withdrawn)throw new Fault('NOT_FOUND');value=card(row);}
      else if(name==='timeline_turn')value=await turn();
      else if(['timeline_search','timeline_search_time'].includes(name))value=await search(name==='timeline_search_time');
      else throw new Fault('UNKNOWN_TOOL');
      await q('COMMIT');return value;
    }catch(error){await q('ROLLBACK').catch(()=>{});throw error;}finally{db.release();}
  };
}
