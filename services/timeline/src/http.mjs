// ABOUTME: Публикует пять MCP-инструментов через удостоверенную интеграцию.
// ABOUTME: Полномочия профиля проверяются при каждом вызове, включая повторы.
import {createServer} from 'node:http';
import {createHash,timingSafeEqual} from 'node:crypto';
import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {ListToolsRequestSchema,CallToolRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import tools from '../contracts/tools.json' with {type:'json'};
import {Fault,requireField} from './time.mjs';
function send(res,status,value){res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(value));}
const hash=s=>createHash('sha256').update(s).digest();
export function timelineServer(cfg,{active,invoke,health,profiles=async()=>cfg}){
  return createServer(async(req,res)=>{
    try{
      if(!cfg.allowedHosts.includes(req.headers.host)||req.headers.origin&&!cfg.origins?.includes(req.headers.origin))return send(res,403,{code:'ACCESS_DENIED'});
      if(req.url==='/health'&&req.method==='GET'){await health();return send(res,200,{status:'ready'});}
      if(req.url!=='/mcp'||req.method!=='POST')return send(res,404,{code:'NOT_FOUND'});
      const supplied=hash(req.headers.authorization??'');
      const binding=(await profiles()).bindings.find(b=>timingSafeEqual(supplied,hash('Bearer '+b.token)));
      if(!binding)return send(res,401,{code:'UNAUTHORIZED'});
      const user=await active(binding);
      const mcp=new Server({name:'brai-timeline',version:'1.0.0'},{capabilities:{tools:{}}});
      mcp.setRequestHandler(ListToolsRequestSchema,async()=>({tools}));
      mcp.setRequestHandler(CallToolRequestSchema,async request=>{
        try{
          const c=request.params._meta?.brai_timeline;
          requireField(c?.private===true&&['thread','instance','turn'].every(k=>typeof c[k]==='string'&&c[k].length>0),'context');
          const diary=binding.client==='diary';
          requireField(diary?typeof c.diary_ref==='string'&&/^[0-9a-f-]{36}$/i.test(c.diary_ref):binding.client==='hermes'&&c.diary_ref===undefined,'context');
          const p={owner:user.id,profile:user.profileId,role:user.role,private:true,zone:binding.timezone,thread:c.thread,instance:c.instance,turn:c.turn,...(diary?{diaryRef:c.diary_ref}:{})};
          const value=await invoke(p,request.params.name,request.params.arguments??{});
          await active(binding);
          return {structuredContent:value,content:[{type:'text',text:JSON.stringify(value)}]};
        }catch(e){
          const value=e instanceof Fault?{code:e.code,field:e.field,max_length:e.max_length,event_id:e.event_id,...(e.code==='SOURCE_UNAVAILABLE'?{incomplete:true}:{})}:{code:'UNAVAILABLE'};
          return {isError:true,content:[{type:'text',text:JSON.stringify(value)}]};
        }
      });
      const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
      res.once('close',()=>void mcp.close().catch(()=>{}));
      await mcp.connect(transport);await transport.handleRequest(req,res);
    }catch(e){if(!res.headersSent)send(res,e.code==='ACCESS_DENIED'?403:503,{code:e.code==='ACCESS_DENIED'?e.code:'UNAVAILABLE'});else res.destroy();}
  });
}
