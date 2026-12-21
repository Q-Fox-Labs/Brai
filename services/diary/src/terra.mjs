// ABOUTME: Запускает изолированный Terra xhigh с инструментами только текущей записи.
// ABOUTME: У обрыва после начала вычисления есть явный исход, подготовленные изменения приватны.
import {WebSocket} from 'ws';
import {randomUUID} from 'node:crypto';
import {DiaryFault} from './domain.mjs';
import {model,effort,editorInstructions,editorOutputSchema} from './editor.mjs';
const failure=code=>new DiaryFault(code,503);
const allowed=new Set(['agentMessage','userMessage','dynamicToolCall','reasoning','contextCompaction']);
export async function runTerra(cfg,draft,authorized){
  if(!cfg?.socketUrl||!cfg.cwd)throw failure('TERRA_NOT_CONFIGURED');
  const ws=new WebSocket(cfg.socketUrl),requests=new Map(),calls=new Map();let seq=0,thread,turn,dead,resolveDone,rejectDone,finalText;
  const done=new Promise((yes,no)=>{resolveDone=yes;rejectDone=no;});done.catch(()=>{});
  const send=m=>ws.send(JSON.stringify(m));
  const abort=e=>{dead=e;rejectDone(e);for(const r of requests.values())r.no(e);requests.clear();};
  function rpc(method,params){if(dead)return Promise.reject(dead);return new Promise((yes,no)=>{const id=++seq;requests.set(id,{yes,no});send({id,method,params});});}
  let chain=Promise.resolve();const waiting=[];
  async function handle(m){
    if(!thread||m.params?.threadId!==thread)return;
    if(!turn){waiting.push(m);return;}
    if(m.params.turnId!==turn&&m.params.turn?.id!==turn)return;
    if(m.params.item&&!allowed.has(m.params.item.type)){
      throw failure('TERRA_ISOLATION_VIOLATION');
    }
    if(m.id!==undefined){
      if(m.method!=='item/tool/call'||!draft.tools.some(t=>t.name===m.params.tool)){
        throw failure('TERRA_ISOLATION_VIOLATION');
      }
      await authorized();
      const key=m.params.callId??m.params.itemId;
      if(typeof key!=='string'||!key)throw failure('TERRA_PROTOCOL');
      const signature=JSON.stringify([m.params.tool,m.params.arguments]);
      let item=calls.get(key);
      if(item&&item.signature!==signature)throw failure('TERRA_ISOLATION_VIOLATION');
      if(!item){
        try{item={signature,ok:true,value:await draft.call(m.params.tool,m.params.arguments)};}
        catch(e){if(!(e instanceof DiaryFault)||e.status>=500||e.status===403)throw e;item={signature,ok:false,value:{code:e.code}};}
        calls.set(key,item);
      }
      send({id:m.id,result:{success:item.ok,contentItems:[{type:'inputText',text:JSON.stringify(item.value)}]}});
    }
    if(m.method==='item/completed'&&m.params.item?.type==='agentMessage'&&m.params.item.phase!=='commentary')finalText=m.params.item.text;
    if(m.method==='turn/completed'){
      if(m.params.turn.status!=='completed')throw failure('TERRA_EXECUTION_FAILED');
      finalText??=m.params.turn.items?.filter(i=>i.type==='agentMessage'&&i.phase!=='commentary').at(-1)?.text;
      resolveDone(finalText);
    }
  }
  function enqueue(m){chain=chain.then(()=>handle(m)).catch(abort);}
  ws.on('message',raw=>{try{
    const m=JSON.parse(raw);if(m.method){enqueue(m);return;}
    const r=requests.get(m.id);if(!r)return;requests.delete(m.id);m.error?r.no(failure('TERRA_RPC_REJECTED')):r.yes(m.result);
  }catch{abort(failure('TERRA_PROTOCOL'));}});
  ws.on('error',()=>abort(failure('TERRA_UNAVAILABLE')));ws.on('close',()=>abort(failure('TERRA_OUTCOME_UNKNOWN')));
  try{
    await new Promise((yes,no)=>{ws.once('open',yes);ws.once('error',no);});
    await rpc('initialize',{clientInfo:{name:'brai_diary',version:'2.0.0'},capabilities:{experimentalApi:true}});send({method:'initialized',params:{}});
    const catalog=await rpc('model/list',{});
    if(!catalog.data?.some(x=>x.model===model&&x.supportedReasoningEfforts?.some(l=>l.reasoningEffort===effort)))throw failure('TERRA_NOT_AVAILABLE');
    const {config}=await rpc('config/read',{includeLayers:false});
    const closed={project_doc_max_bytes:0,web_search:'disabled',skills:{include_instructions:false,bundled:{enabled:false}},agents:{enabled:false},apps:{_default:{enabled:false}},plugins:{_default:{enabled:false}},tools:{update_plan:{enabled:false},experimental_request_user_input:{enabled:false}},features:{shell_tool:false,code_mode:false,code_mode_host:false,multi_agent:false,multi_agent_v2:false,apps:false,memories:false,view_image:false,image_generation:false,browser_use:false,computer_use:false,skill_search:false,tool_suggest:false,goals:false,sleep_tool:false}};
    for(const k of Object.keys(config.mcp_servers??{}))closed['mcp_servers.'+k+'.enabled']=false;
    for(const k of Object.keys(config.plugins??{}))if(k!=='_default')closed['plugins.'+k+'.enabled']=false;
    const started=await rpc('thread/start',{model,allowProviderModelFallback:false,cwd:cfg.cwd,ephemeral:true,historyMode:'legacy',threadSource:'dialogues_summary',serviceName:'brai_diary',approvalPolicy:'never',sandbox:'read-only',selectedCapabilityRoots:[],environments:[],dynamicTools:draft.tools,baseInstructions:editorInstructions,developerInstructions:'Вызовы редактора ограничены материалом текущей записи. Сверь весь оригинал перед завершением.',config:closed});
    thread=started.thread.id;
    if(started.model!==model||started.thread.ephemeral!==true)throw failure('TERRA_ISOLATION_VIOLATION');
    let cursor;
    do{
      const status=await rpc('mcpServerStatus/list',{threadId:thread,...(cursor?{cursor}:{})});
      if(status.data.some(server=>Object.keys(server.tools??{}).length))throw failure('TERRA_ISOLATION_VIOLATION');
      cursor=status.nextCursor;
    }while(cursor);
    const launched=await rpc('turn/start',{threadId:thread,model,effort,environments:[],clientUserMessageId:randomUUID(),outputSchema:editorOutputSchema,input:[{type:'text',text:JSON.stringify(draft.input)}]});
    turn=launched.turn.id;for(const m of waiting.splice(0))enqueue(m);
    const output=await done;await authorized();
    let value;try{value=JSON.parse(output);}catch{throw failure('TERRA_INVALID_RESULT');}
    return draft.finish(value);
  }finally{
    if(ws.readyState===WebSocket.OPEN&&thread){
      if(turn&&!finalText)send({id:++seq,method:'turn/interrupt',params:{threadId:thread,turnId:turn}});
      send({id:++seq,method:'thread/unsubscribe',params:{threadId:thread}});
    }
    ws.close();
  }
}
