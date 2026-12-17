// ABOUTME: Повторяет только проверенные тесты оператора DEV в отдельном пространстве имён.
// ABOUTME: Использует фактическое состояние службы владельца, не запуская и не останавливая её.
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import type {InstalledVersions} from "./current-review.js";

export const rebindCase="admin:synthetic:rebind-after-failure";
export const operatorCases={
 [rebindCase]:"admin",
 "functional-check:dev:compose-members":"web",
 "functional-check:dev:vector":"bug-hunt",
 "functional-check:dev:trace":"bug-hunt",
 "functional-check:dev:native-owner":"bug-hunt"
} as const;
type Case=keyof typeof operatorCases;
const names={
 [rebindCase]:"rebind",
 "functional-check:dev:compose-members":"compose",
 "functional-check:dev:vector":"vector",
 "functional-check:dev:trace":"trace",
 "functional-check:dev:native-owner":"native-owner"
} as const;
export function operatorCase(s:string):s is Case{return Object.hasOwn(operatorCases,s);}
export function operatorTool(s:string){if(operatorCase(s))return "regression."+names[s];}

const descriptions={
 rebind:"При повторной привязке в прежнем режиме после сбоя первой пробы оператор возвращается без повторной проверки модели. Испытана функция оператора Admin на синтетических данных, без обращения к установкам.",
 compose:"Оператор проверяет Web в общем проекте и отклоняет изменение состава контейнеров до захвата.",
 vector:"Файл задач подготовки vector разобран как YAML. Сообщение с двоеточием прочитано полностью. SQL не выполнялся.",
 trace:"Драйвер проверяет состояние выгруженной службы и точный ответ перед сбросом ошибки."
} as const;
const program=String.raw`
import base64,json,os,subprocess,sys,tempfile,zlib
from pathlib import Path
def run(scenario,folder):
    if not os.geteuid():raise ValueError("ROOT_NOT_ALLOWED")
    paths={
        'rebind':['release_memos_runtime.py'],
        'compose':['test_web_delivery.py','web_delivery.py','storage.py','actual_baseline.py'],
        'trace':['tests/test_verification_platform_trace.py','files/verification_platform_trace.py'],
        'vector':['vector.yml']
    }[scenario]
    files=json.loads(zlib.decompress(base64.b64decode(sys.stdin.read(),validate=True)))
    for path in paths:
        p=folder/path
        p.parent.mkdir(parents=True,exist_ok=True)
        p.write_bytes(files[p.name].encode())
    prefix=['/usr/bin/bwrap','--unshare-all','--new-session','--die-with-parent',
            '--ro-bind','/usr','/usr','--tmpfs','/usr/local','--symlink','usr/lib','/lib',
            '--symlink','usr/lib64','/lib64','--ro-bind',str(folder),'/work',
            '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--chdir','/work','--','/usr/bin/python3','-B']
    if scenario=='rebind':
        args=['-I','-S','-c',"""
import ast,types
from unittest.mock import Mock
source=open('release_memos_runtime.py').read()
[entry]=[m for m in ast.parse(source).body if isinstance(m,ast.FunctionDef) and m.name=='rebind_embeddings']
class ProbeFailed(Exception): pass
def simulate(fail):
    probe=Mock(side_effect=ProbeFailed if fail else None)
    recreate=Mock()
    observe=Mock(side_effect=[(0,True),(1,False),(1,False)])
    configure=Mock(return_value=({'services':{'embeddings':{}}},'synthetic'))
    scope=dict(configure=configure,observe=observe,probe=probe,recreate_embeddings=recreate,COMPOSE='fixture',
               os=types.SimpleNamespace(path=types.SimpleNamespace(lexists=lambda path:True)))
    exec(ast.get_source_segment(source,entry),scope)
    try:
        start=scope['rebind_embeddings']()
        assert not fail and start is True
    except ProbeFailed:
        assert fail
    probe.assert_called_once_with('synthetic',True)
    probe.side_effect=None
    retry=scope['rebind_embeddings']()
    recreate.assert_called_once_with()
    assert observe.call_count==3 and configure.call_count==2 and retry is False
    return probe.call_count
assert simulate(False)==1 and simulate(True)==1
"""]
    elif scenario=='vector':
        args=['-I','-c','import yaml; data=yaml.safe_load(open("vector.yml")); assert isinstance(data,list) and any("BUG_HUNT_VECTOR_PACKAGE_UNAVAILABLE: PostgreSQL" in str(t) for t in data)']
    elif scenario=='trace':
        args=['-m','unittest','discover','-v','-s','tests']
    else:
        args=['-m','unittest','-v','test_web_delivery.WebDeliveryTests.test_shared_project_verifies_web_without_requiring_inactive_migrations',
              'test_web_delivery.WebDeliveryTests.test_shared_project_rejects_membership_change_before_capture']
    p=subprocess.run(prefix+args,env={'PATH':'/usr/bin:/bin','LANG':'C.UTF-8','HOME':'/tmp'},umask=0o022,
                     capture_output=True,text=True)
    count={'rebind':2,'compose':2,'trace':11,'vector':1}[scenario]
    if p.returncode or (scenario not in ('rebind','vector') and not (p.stderr.strip().endswith('OK') and
        ('Ran '+str(count)+' tests in ') in p.stderr and p.stderr.count(' ... ok')==count)):
        raise ValueError('REGRESSION_FAILED')
    print(json.dumps(dict(scenario=scenario,passed=count)))
with tempfile.TemporaryDirectory() as directory:
    run(sys.argv[1],Path(directory))
`;

// Принимаем сводку состояния службы только в том проходе Ansible, который её собрал.
async function invocation(){
 const script=String.raw`import os, hashlib
from pathlib import Path
def invocation():
    """Одна опись и повтор в том же запуске Ansible. Не публиковать PID или команду."""
    pid = os.getpid()
    digest = None
    while pid > 1:
        entry = Path('/proc') / str(pid)
        name, _, rest = (entry / 'stat').read_text().rpartition(') ')
        fields = rest.split()
        if 'ansible-playboo' in name and entry.stat().st_uid == 0:
            start = fields[19]
            boot = Path('/proc/sys/kernel/random/boot_id').read_text().strip()
            digest = hashlib.sha256(f'{boot}:{pid}:{start}'.encode()).hexdigest()
        elif digest:
            break
        pid = int(fields[1])
    return digest

print(invocation() or "")
`;
 const reply=await promisify(execFile)("/usr/bin/python3",["-I","-B","-S","-c",script],{env:{}});
 return reply.stdout.trim();
}

export async function operatorReplay(scenario:Case,installed:InstalledVersions,currentInvocation=invocation){
 const name=names[scenario];
 const tool=installed.tools?.["regression."+name];
 if(installed.environment!=="DEV" || !tool || !/^[a-f0-9]{64}$/.test(tool.sha256) ||
    tool.version!==name+"@"+tool.sha256)return null;
 if(name==="native-owner"){
  const row=installed.replays?.["native-owner"];
  const when=installed.owner_checked_at;
  if(!row || !installed.owner_invocation || !/^[a-f0-9]{64}$/.test(installed.owner_invocation) ||
     installed.owner_invocation!==await currentInvocation() || !/^[a-f0-9]{64}$/.test(row.process) ||
     !when||!(Date.parse(when)<=Date.now())||!/^[a-f0-9]{64}$/.test(row.program))return null;
  const failed=row.code===1&&row.conflict===true&&row.active===false&&row.absent===true&&row.live===false;
  const passed=row.code===0&&row.conflict===false&&row.active===true&&row.absent===false&&row.live===true;
  if(!failed&&!passed)return null;
  return {verdict:failed?"confirmed" as const:"fixed" as const,observed_at:when,
   description:failed?"Проверка владельца CODEX_HOME отклонена. Служба codex-native-agent не активна, MainPID=0.":"Служба codex-native-agent активна. Проверка владельца CODEX_HOME прошла.",
   fact:JSON.stringify({program:row.program,process:row.process,command:"--require-running",code:row.code,conflict:row.conflict,active:row.active,live:row.live})};
 }
 const inputs=installed.replays?.[name];
 if(!inputs?.data)return null;
 const job=promisify(execFile)("/usr/bin/python3",["-I","-B","-S","-c",program,name],{env:{}});
 job.child.stdin!.on("error",()=>{}).end(inputs.data);
 const output=JSON.parse((await job).stdout);
 if(output.scenario!==name||output.passed!==({trace:11,vector:1,compose:2,rebind:2})[name])return null;
 return {verdict:name==="rebind"?"confirmed" as const:"fixed" as const,description:descriptions[name],
  fact:JSON.stringify({scenario:name,synthetic:true,passed:output.passed,sha256:tool.sha256})};
}
