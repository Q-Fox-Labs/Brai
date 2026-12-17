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
 "functional-check:dev:chat-status":["status","При ошибке чтения чатов сохраняется прежняя переписка. Ошибка связи исключает состояние пустой истории."],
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
    argv=['/usr/bin/bwrap','--unshare-all','--new-session','--die-with-parent','--ro-bind','/usr','/usr',
        '--tmpfs','/usr/local','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
        '--ro-bind',str(deps/'.brai-check-tools'),'/tools','--proc','/proc','--dev','/dev','--tmpfs','/tmp',
        '--ro-bind',str(folder/'apps'),'/work/apps','--ro-bind',str(folder/'services'),'/work/services','--ro-bind',str(deps/'node_modules'),'/node_modules',
        '--tmpfs','/work/node_modules/@brai','--symlink','/work/services/agent','/work/node_modules/@brai/agent',
        '--chdir','/work/apps/web','--','/tools/bin/node','--experimental-strip-types','--test',
        '--test-reporter=spec','--test-isolation=none',*['tests/'+k+'.test.ts' for k in tests]]
    run=subprocess.run(argv,env={'PATH':'/tools/bin:/usr/bin','LANG':'C.UTF-8','HOME':'/tmp','NO_COLOR':'1'},
                       stdout=subprocess.PIPE,text=True)
    require(run.returncode==0)
    lines=run.stdout.splitlines()
    require(lines.count('ℹ tests 28')==1 and lines.count('ℹ pass 28')==1)
    require(all('ℹ '+field+' 0' in lines for field in ('fail','skipped','cancelled','todo')))
    def passed(text):
        return sum(line.startswith('✔ '+text+' (') for line in lines)==1
    html=(folder/'apps/web/app/agent/admin-chats.tsx').read_text()
    return dict(commit=commit,lock=proof['lockSha256'],suite=sha(run.stdout.encode()),
        history=passed('480 KB history preserves a burst of intermediate text without obsolete prefixes'),
        media=passed('every attachment has a named direct download card and a readable size') and
              passed('voice metadata and unsupported media retain a download without fake players'),
        status=passed('all owners and Telegram pages stay distinct; one failed profile keeps its previous chats') and
              all(s in html for s in ('!loading && connected && !messageError && !shown.messages.length',
                 'offline ? "Нет связи"','const offline = !!messageError')))
with tempfile.TemporaryDirectory() as directory:
    print(json.dumps(replay(sys.argv[1],Path(directory))))
`;

type Results={commit:string;lock:string;suite:string;history:boolean;media:boolean;status:boolean};
export async function replayWeb(installed:InstalledVersions) {
 const commit=installed.components.web;
 if(installed.environment!=="DEV"||!/^[a-f0-9]{40}$/.test(commit??""))return null;
 const source=installed.replays?.web;
 if(!source || source.commit!==commit || !source.data)return null;
 const job=promisify(execFile)("/usr/bin/python3",["-I","-B","-S","-c",program,commit],{env:{}});
 job.child.stdin!.on("error",()=>{}).end(source.data);
 const {stdout}=await job;
 return JSON.parse(stdout) as Results;
}

export function webResult(name:WebCase,installed:InstalledVersions,row:Results|null) {
 const [assertion,description]=webCases[name];
 if(installed.environment!=="DEV"||!row||row.commit!==installed.components.web||
    !/^[a-f0-9]{40}$/.test(row.commit)||!(/^[a-f0-9]{64}$/.test(row.lock)&&/^[a-f0-9]{64}$/.test(row.suite))||
    row[assertion]!==true)return null;
 return {verdict:"fixed" as const,description,
  fact:JSON.stringify({assertion,commit:row.commit,lock:row.lock,suite:row.suite,synthetic:true,tests:28})};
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
