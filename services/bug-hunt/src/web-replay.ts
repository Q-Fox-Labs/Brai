// ABOUTME: Перепроверяет сценарии из истории текущей заявки на принятом исходном коде Web.
// ABOUTME: Воспроизведение не использует рабочее дерево, сеть, токены или сообщения владельца.
import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {acceptedSwitch} from "./release-probe.js";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import type {InstalledVersions} from "./current-review.js";

const webCases={
 "functional-check:dev:large-history":["history","В большой истории дошёл последний кадр из 80. Промежуточные обновления объединены."],
 "functional-check:dev:chat-status":["status","При ошибке обновления переписки выбранного чата Web показывает «Нет связи» и скрывает сообщение о пустой истории. Сбой обновления списка чатов проверяется отдельно."],
 "functional-check:dev:chat-media":["media","Компонент Web отобразил голосовые и документы с отдельными ссылками для скачивания. Проверено представление переданных вложений."]
} as const;
export type WebCase=keyof typeof webCases;
export function webCase(s:string):s is WebCase{return Object.hasOwn(webCases,s);}

// Список входов и тесты задаёт программа. При изменении тестов требуется повторная проверка условий.
// Из git читаются только blob принятого коммита, в sandbox передаются только перечисленные файлы.
const program=String.raw`
import base64,hashlib,json,os,re,subprocess,sys,tempfile,zlib
from pathlib import Path
def require(valid):
    if not valid: raise ValueError("UNVERIFIED_REGRESSION_INPUT")
def sha(data):
    return hashlib.sha256(data).hexdigest()
def trusted(path):
    st=path.lstat()
    require(path.resolve(strict=True)==path and st.st_uid==0 and not st.st_mode&0o022)
def replay(commit,root):
    require(os.geteuid()!=0 and re.fullmatch('[a-f0-9]{40}',commit))
    receipt=Path('/usr/local/share/brai-dev-release/dependency-generation.json')
    trusted(receipt)
    proof=json.loads(receipt.read_bytes())
    deps=Path(proof['root'])
    require(re.fullmatch('[a-f0-9]{64}',proof['contentSha256']) and
            deps==Path('/opt/brai-shared/immutable-files-v1')/('npm-'+proof['contentSha256']))
    trusted(deps)
    files=json.loads(zlib.decompress(base64.b64decode(sys.stdin.read(),validate=True)))
    require(files['lock']==proof['lockSha256'])
    folder=root/'files'
    tests={'agent-client':'94eff2fe2df5f28a2b3e585033181a6f878c3bd599e97e700b1dbffd430d5636',
           'admin-chat-client':'af049a72d1947fe7bb9b5f1769162d8b63daa43dfc676e5b1b08b663ff92524a',
           'admin-chats-render':'69ce55e5332548a91de5a5bc38c1330ebc0a19edef5854849d82a4ed8607a883'}
    inputs={'apps/web/tests/'+k+'.test.ts':v for k,v in tests.items()}
    sources=['apps/web/package.json','apps/web/lib/agent/stream.ts','apps/web/lib/agent/client.ts',
        'apps/web/app/agent/telegram-entities.tsx','apps/web/app/agent/telegram-rich.tsx',
        'apps/web/app/agent/admin-chats.tsx','apps/web/app/agent/admin-chat-client.ts',
        'services/agent/package.json','services/agent/contracts/index.mjs','services/artifacts/schemas/messages.schema.json']
    for name in [*sources,*inputs]:
        data=files[name].encode()
        if name in inputs:require(sha(data)==inputs[name])
        dest=folder/name
        dest.parent.mkdir(exist_ok=True,parents=True)
        dest.write_bytes(data)
    (folder/'apps/web/tests/conversation.test.ts').write_text(r"""
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import {test} from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import React from "react";
import {renderToStaticMarkup} from "react-dom/server";
import * as client from "../app/agent/admin-chat-client.ts";
const require=createRequire(import.meta.url);
const chat={id:"sample",title:"Example",owner:{id:"target",name:"User"}};
function render(state) {
 const code=readFileSync(new URL("../app/agent/admin-chats.tsx",import.meta.url),"utf8");
 const matched=new Set();
 const inputs={chats:[chat],selected:chat,listReady:true,loading:false,connected:true,...state};
 const out=ts.transpileModule(code,{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX},
  transformers:{before:[ctx=>root=>{
   function visit(node){
    if(ts.isVariableDeclaration(node)&&ts.isArrayBindingPattern(node.name)&&node.initializer&&
       ts.isCallExpression(node.initializer)&&node.initializer.expression.getText()==="useState"){
     const key=node.name.elements[0].name.text;
     if(Object.hasOwn(inputs,key)){
      assert.ok(!matched.has(key));matched.add(key);
      const init=ctx.factory.createElementAccessExpression(ctx.factory.createIdentifier("fixture"),ctx.factory.createStringLiteral(key));
      return ctx.factory.updateVariableDeclaration(node,node.name,node.exclamationToken,node.type,
       ctx.factory.updateCallExpression(node.initializer,node.initializer.expression,undefined,[init]));
     }
    }
    return ts.visitEachChild(node,visit,ctx);
   }
   return ts.visitNode(root,visit);
  }]}
 });
 for(const key in inputs)assert.ok(matched.has(key));
 const mod={exports:{}};
 new Function("require","module","exports","fixture",out.outputText)(path=>{
  if(path==="./admin-chat-client")return client;
  if(path==="../shell/workspace-frame")return {default:p=>React.createElement("div",null,p.railStatus,p.rail,p.children)};
  if(path.endsWith(".css")||path.startsWith("./telegram-"))return {};
  return require(path);
 },mod,mod.exports,inputs);
 return renderToStaticMarkup(React.createElement(mod.exports.default,{userId:"test",active:true,onUnauthorized:()=>{}}));
}
test("conversation read failure renders offline and hides empty history",()=>{
 const empty="Точная копия прежней переписки отсутствует";
 const good=render({});
 assert.ok(good.includes(empty)&&good.includes("В эфире"));
 const failure=render({messageError:"fixture read failed",connected:false});
 assert.ok(failure.includes("fixture read failed")&&failure.includes("Нет связи")&&!failure.includes(empty)&&!failure.includes("Подключение"));
 const retained=render({messageError:"fixture read failed",connected:true});
 assert.ok(retained.includes("Нет связи")&&!retained.includes(empty));
 const list=render({listError:"fixture list failed"});
 assert.ok(list.includes("fixture list failed")&&list.includes("Нет связи"));
 console.log(list.includes(empty)?"LIST_FAILURE_WITH_EMPTY":"LIST_FAILURE_NO_EMPTY");
});
""")
    argv=['/usr/bin/bwrap','--unshare-all','--new-session','--die-with-parent','--ro-bind','/usr','/usr',
        '--tmpfs','/usr/local','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
        '--ro-bind',str(deps/'.brai-check-tools'),'/tools','--proc','/proc','--dev','/dev','--tmpfs','/tmp',
        '--ro-bind',str(folder/'apps'),'/work/apps','--ro-bind',str(folder/'services'),'/work/services','--ro-bind',str(deps/'node_modules'),'/node_modules',
        '--tmpfs','/work/node_modules/@brai','--symlink','/work/services/agent','/work/node_modules/@brai/agent',
        '--chdir','/work/apps/web','--','/tools/bin/node','--experimental-strip-types','--test',
        '--test-reporter=spec','--test-isolation=none','tests/conversation.test.ts',*['tests/'+k+'.test.ts' for k in tests]]
    run=subprocess.run(argv,env={'PATH':'/tools/bin:/usr/bin','LANG':'C.UTF-8','HOME':'/tmp','NO_COLOR':'1'},
                       stdout=subprocess.PIPE,text=True)
    if run.returncode: raise ValueError("WEB_REPLAY_RUN_FAILED")
    lines=run.stdout.splitlines()
    require(lines.count('ℹ tests 29')==1 and lines.count('ℹ pass 29')==1)
    require(all('ℹ '+field+' 0' in lines for field in ('fail','skipped','cancelled','todo')))
    def passed(text):
        return sum(line.startswith('✔ '+text+' (') for line in lines)==1
    require(sum(lines.count(s) for s in ('LIST_FAILURE_WITH_EMPTY','LIST_FAILURE_NO_EMPTY'))==1)
    return dict(commit=commit,lock=proof['lockSha256'],suite=sha(run.stdout.encode()),
        history=passed('480 KB history preserves a burst of intermediate text without obsolete prefixes'),
        media=passed('image audio video and document refs use MIME and preserve an empty caption') and
              passed('every attachment has a named direct download card and a readable size') and
              passed('voice metadata and unsupported media retain a download without fake players'),
        status=passed('all owners and Telegram pages stay distinct; one failed profile keeps its previous chats') and
              passed('conversation read failure renders offline and hides empty history'),
        listEmpty='LIST_FAILURE_WITH_EMPTY' in lines)
with tempfile.TemporaryDirectory() as directory:
    print(json.dumps(replay(sys.argv[1],Path(directory))))
`;

type Results={commit:string;lock:string;suite:string;history:boolean;media:boolean;status:boolean;listEmpty:boolean};
export async function replayWeb(installed:InstalledVersions) {
 const commit=installed.components.web;
 if(installed.environment!=="DEV"||!/^[a-f0-9]{40}$/.test(commit??""))return null;
 const source=installed.replays?.web;
 if(!source || source.commit!==commit || !source.data)return null;
 const job=promisify(execFile)("/usr/bin/python3",["-I","-B","-S","-c",program,commit],{env:{}});
 job.child.stdin!.on("error",()=>{}).end(source.data);
 const {stdout}=await job.catch(error=>{
  if(typeof error.stderr==="string" && error.stderr.trim().endsWith("ValueError: UNVERIFIED_REGRESSION_INPUT"))
   throw Error("WEB_REPLAY_INPUT_INVALID");
  throw Error("WEB_REPLAY_RUN_FAILED");
 });
 return JSON.parse(stdout) as Results;
}

export function webResult(name:WebCase,installed:InstalledVersions,row:Results|null) {
 const [assertion,description]=webCases[name];
 if(installed.environment!=="DEV"||!row||row.commit!==installed.components.web||
    !/^[a-f0-9]{40}$/.test(row.commit)||!(/^[a-f0-9]{64}$/.test(row.lock)&&/^[a-f0-9]{64}$/.test(row.suite))||
    row[assertion]!==true)return null;
 if(assertion==="status" && typeof row.listEmpty!=="boolean")return null;
 const detail=assertion==="status"&&row.listEmpty?" При сбое одного лишь списка Web всё ещё показывает пустую историю рядом с «Нет связи».":"";
 return {verdict:"fixed" as const,description:description+detail,
  fact:JSON.stringify({assertion,...(assertion==="status"?{listEmpty:row.listEmpty}:{}),commit:row.commit,lock:row.lock,suite:row.suite,synthetic:true,tests:29})};
}

export const webBuild="web:dev:prepared-bundle";

// Квитанция переключения сама по себе не подтверждает состав принятого пакета.
export async function preparedWeb(installed:InstalledVersions,read:(path:string)=>Promise<Buffer>=readFile) {
 const path=installed.payloads?.web;
 const expected=installed.web_manifest;
 const receipt=acceptedSwitch(installed,"web");
 if(!receipt||!path||!/^\/opt\/brai-components\/dev\/web\/[a-f0-9]{64}$/.test(path)||
    !expected||!/^[a-f0-9]{64}$/.test(expected))return null;
 const hash=(buffer:Buffer)=>createHash("sha256").update(buffer).digest("hex");
 const bytes=await read(path+"/artifact-manifest.json");
 if(hash(bytes)!==expected)return null;
 const manifest=JSON.parse(bytes.toString());
 if(manifest.componentId!=="web"||manifest.payloadHash!==path.split("/").at(-1)||
    manifest.format!=="brai-component-runtime-v1"||!Array.isArray(manifest.files))return null;
 const digests:Record<string,string>={};
 for(const file of ["apps/web/.next/BUILD_ID","apps/web/server.js"]){
  const rows=manifest.files.filter((r:{path:string})=>r.path===file);
  if(rows.length!==1)return null;
  const data=await read(path+"/"+file);
  if(!data.length||rows[0].size!==data.length||rows[0].sha256!==hash(data))return null;
  digests[file]=rows[0].sha256;
 }
 return {...receipt,description:"Принятый Web содержит идентификатор сборки и программу сервера. Размеры и контрольные суммы обоих файлов совпадают с манифестом. Причина прежней нехватки памяти не установлена.",
  fact:JSON.stringify({release:installed.operations!.web.release,manifest:expected,digests})};
}
