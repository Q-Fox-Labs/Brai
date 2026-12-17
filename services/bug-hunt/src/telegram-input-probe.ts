// ABOUTME: Воспроизводит поведение очереди входящих сообщений на принятом коде Hermes.
// ABOUTME: Вместо сети и личных профилей использует локальный транспорт и два синтетических журнала.
import type {InstalledVersions} from "./current-review.js";
import {execFile} from "node:child_process";
import {createHash} from "node:crypto";
import {promisify} from "node:util";

export const delayedSnapshot="hermes:telegram:delayed-snapshot";
export const duplicateRecovery="hermes:telegram:duplicate-recovery";
export const savedCommands="hermes:telegram:saved-commands";

const hashes=[
 "e965e11fd34b977ccfe298eae6837b5deafc442678d07a9d7e6ba0f0bf8357cd",
 "63ecff982c0f477cf819d74112de6a8cb030d380be4c13bc13e3414e77811686",
];

// Только проверенные реализации. Python получает те же байты, для которых сверены отпечатки.
// Входные данные заявки, пути, конфигурация и окружение пользователя сюда не передаются.
const fixture=`
import ast, asyncio, json, re, sys
from types import ModuleType, SimpleNamespace as NS
from unittest.mock import AsyncMock
source,queue=json.load(sys.stdin)
def module(name):
    mod=ModuleType(name)
    sys.modules[name]=mod
    return mod
admission=module("fixture.ordinary_admission")
admission.re=re
tree=ast.parse(source)
def load(node):
    exec(compile(ast.Module(body=[node],type_ignores=[]),"accepted","exec"),vars(admission))
for node in tree.body:
    if isinstance(node,ast.FunctionDef) and node.name in {"command_name","start_command","disabled_command","group_chat_id","group_message","message_thread"}:
        load(node)
    if isinstance(node,ast.ClassDef) and node.name=="Mirror":
        node.body=[f for f in node.body if isinstance(f,(ast.FunctionDef,ast.AsyncFunctionDef)) and
                   f.name in {"register_snapshot","_release_snapshot","snapshot","release_pending_snapshots","duplicate"}]
        load(node)
module("fixture.update_inbox").ignored_reaction=lambda update: False
module("telegram").Update=NS(de_json=lambda data,bot:NS(update_id=1,message=NS(text=data["text"]),
    effective_chat=NS(type="private"),effective_message=NS(),to_dict=lambda:data))
scope=dict(message_thread=admission.message_thread,__package__="fixture",json=json,asyncio=asyncio)
[pump]=[f for f in ast.parse(queue).body if isinstance(f,ast.AsyncFunctionDef) and f.name=="pump"]
exec(compile(ast.Module(body=[pump],type_ignores=[]),"accepted","exec"),scope)
snapshot={"state":"known","profile":{"uid":1,"telegramId":"42","generation":1}}
def mirror():
    m=admission.Mirror()
    m.snapshots={};m.snapshot_refs={};m.pending_snapshots=set();m.input_routes={}
    m.terminal_inputs=set();m.auto_inputs=set();m.service_updates={}
    m.tracker=NS(counts={},changed=asyncio.Event())
    m.bot_id=123;m.hydrated=True;m.pump_lock=asyncio.Lock()
    m.app=NS(bot=NS(id=123),update_queue=asyncio.Queue())
    m.resolve=AsyncMock(return_value=snapshot)
    m.reconcile_delivery=AsyncMock(return_value={"state":"not_received"})
    m.input_ready=AsyncMock(return_value=True)
    m.pending_input=lambda key:False
    return m
async def replay(text,seen=False):
    row=dict(state="captured",chat="42",thread="",chat_generation=1)
    entry=dict(state="captured",actor_id="42",bot_id="123",update_id=1,
               binding=json.dumps(snapshot),payload=json.dumps({"text":text}))
    m=mirror()
    m.transport=NS(pending=lambda:[entry.copy()],transition=lambda bot,i,old,state:entry.update(state=state))
    m.inbox=NS(observe=lambda *args:row.copy(),capture=lambda *args:None,
        journal=NS(chat_state=lambda *args:dict(paused=False,generation=1)),
        markblocked=lambda *args:row.update(state="blocked"),delivery_for=lambda *args:None,
        disposition=lambda profile,bot,i,state:row.update(state=state))
    if seen:
        m.register_snapshot("123:1",snapshot)
        await m.duplicate(NS(update_id=1),"123:1","seen")
        restart=mirror()
        restart.transport=m.transport;restart.inbox=m.inbox
        m=restart
    for _ in range(2):
        await scope["pump"](m)
    return [row["state"],entry["state"],m.app.update_queue.qsize(),m.reconcile_delivery.await_count,m.resolve.await_count]
async def run():
    m=mirror()
    m.register_snapshot("123:1",snapshot)
    m.pending_input=lambda key:True
    m._release_snapshot("123:1")
    retained=m.snapshot("123:1")==snapshot
    m.pending_input=lambda key:False
    m.release_pending_snapshots()
    return dict(delayed=[retained,len(m.snapshots)],text=await replay("hello"),
        duplicate=await replay("hello",True),commands=[await replay("/commands"),await replay("/help")])
print(json.dumps(asyncio.run(run())))
`;

export function needsTelegramProbe(scenario?:string) {
 return scenario===delayedSnapshot||scenario===duplicateRecovery||scenario===savedCommands;
}

/** Версия проверки включает данные пакета, сценарий и алгоритм оценки его результатов. */
export function telegramRevision(installed:InstalledVersions) {
 const payload=installed.payloads?.hermes;
 if(installed.environment!=="DEV" || !payload || !/^\/opt\/brai-components\/dev\/hermes\/[a-f0-9]{64}$/.test(payload))return;
 return "DEV@telegram:"+createHash("sha256").update(JSON.stringify([payload,hashes,fixture,
  delayedSnapshot,duplicateRecovery,savedCommands,checkTelegramInputs.toString()])).digest("hex");
}

export async function checkTelegramInputs(admission:Buffer,pump:Buffer) {
 const inputs=[admission,pump];
 if(inputs.some((data,i)=>createHash("sha256").update(data).digest("hex")!==hashes[i]))return null;
 const result=promisify(execFile)("/usr/bin/python3",["-I","-B","-S","-c",fixture],{env:{}});
 result.child.stdin!.end(JSON.stringify(inputs.map(data=>data.toString())));
 const {stdout,stderr}=await result;
 if(stderr)return null;
 const facts=JSON.parse(stdout);
 // Обычный ввод должен пройти ровно один раз. Исключение внутри pump не считается подтверждением.
 if(JSON.stringify(facts.text)!=='["captured","captured",1,0,1]')return null;
 const proof=(scenario:string,description:string,verdict:"confirmed"|"fixed"|"expected_behavior",observed:unknown)=>
  ({verdict,description,fact:JSON.stringify({scenario,synthetic:true,sha256:hashes,observed,control:facts.text})});
 const blocked=["blocked","blocked",0,0,0];
 return {
  [delayedSnapshot]:JSON.stringify(facts.delayed)==='[true,0]'?
   proof(delayedSnapshot,"Данные допуска доступны отложенному обработчику и освобождаются после его завершения.","fixed",facts.delayed):null,
  [duplicateRecovery]:JSON.stringify(facts.duplicate)==='["native_duplicate","captured",0,0,2]'?
   proof(duplicateRecovery,"После отметки native_duplicate два прохода очереди не передают сообщение и не сверяют получение исполнителем.","confirmed",facts.duplicate):null,
  [savedCommands]:JSON.stringify(facts.commands)===JSON.stringify([blocked,blocked])?
   proof(savedCommands,"Сохранённые команды /commands и /help отключены до маршрутизации. Обычный текст проходит один раз.","expected_behavior",facts.commands):null,
 };
}
