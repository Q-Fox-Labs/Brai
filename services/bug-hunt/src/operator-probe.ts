// ABOUTME: Проверяет зависимость тестового файла смешанного выпуска от унаследованной umask.
// ABOUTME: Версию задаёт установленный оператор и его контрольный пример, отдельно от Agent.
import {operatorTool} from "./operator-replay.js";
import {switchComponent} from "./release-probe.js";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import type {InstalledVersions} from "./current-review.js";

export const mixedJournal="admin:mixed-ordinary:compose-mode";
export const rollbackScenario="admin:dialogues:rollback";
export const mixedTool="brai-dev-mixed";

const fixture=`
import ast, hashlib, json, os, stat, sys, tempfile
from pathlib import Path
if not os.getuid():
    raise ValueError("UNPRIVILEGED_TEST_REQUIRED")
root=Path("/usr/local/libexec/brai-dev-release")
test=Path("/etc/brai-dev/bug-hunt/investigator/files/test_mixed_ordinary.py")
parts=[p.read_bytes() for p in (root/"storage.py",root/"dev_operator.py",test)]
digest=hashlib.sha256()
for part in parts:
    digest.update(len(part).to_bytes(8,'big'))
    digest.update(part)
if digest.hexdigest()!=sys.argv[1]:
    raise ValueError("OPERATOR_CHANGED")
# Пример создаёт compose.json через write_bytes, а проверка режима вызывает sealed_bytes.
# Не запускаем набор тестов, контроллер выпуска, код из отчёта или импорты оператора.
if [hashlib.sha256(x).hexdigest() for x in parts]!=[
    "0c889030017a05e39e1ae79e8a023ee31d699bb298900c01464776d74f91f8e5",
    "bb719fc737bca2dacdf7459ade3cb4597933f0cab6a60916af42a7fd945a0866",
    "52a03e21c14ecbb08aee3a336b358145c21adcd8f4ccd23dd791d1201864b72b"]:
    raise ValueError("UNQUALIFIED_COMPOSE_CHECK")
scope={"os":os,"stat":stat,"Path":Path,"protected":lambda *args:None}
for node in ast.parse(parts[0]).body:
    if isinstance(node,ast.FunctionDef) and node.name in ("require","sealed_bytes"):
        exec(ast.get_source_segment(parts[0].decode(),node),scope)
def run(directory,mask):
    path=directory/"compose.json"
    old=os.umask(mask)
    try:
        path.write_bytes(b'{}')
        mode=stat.S_IMODE(path.stat().st_mode)
        try:
            if scope["sealed_bytes"](path,os.getuid())!=b'{}':
                raise RuntimeError("BAD_CONTROL")
        except ValueError as error:
            return [oct(mode),str(error)]
        return [oct(mode),"ok"]
    finally:
        os.umask(old)
        path.unlink(missing_ok=True)
with tempfile.TemporaryDirectory() as d:
    print(json.dumps([run(Path(d),mask) for mask in (0o077,0o002,0o077)]))
`;

/** Вывод касается только изолированного теста, без переключения служб или прав реальных файлов. */
export async function checkMixedJournal(installed:InstalledVersions) {
 const tool=installed.tools?.[mixedTool];
 if(installed.environment!=="DEV" || !tool || !/^[a-f0-9]{64}$/.test(tool.sha256))return null;
 const {stdout}=await promisify(execFile)("/usr/bin/python3",["-I","-B","-S","-c",fixture,tool.sha256],{env:{}});
 const results=JSON.parse(stdout);
 if(JSON.stringify(results)!==JSON.stringify([["0o600","ok"],["0o664","UNPROTECTED_FILE"],["0o600","ok"]]))return null;
 return {verdict:"confirmed" as const,
  description:"Тест журнала смешанного выпуска создаёт compose.json с правом записи для группы при umask 0002. Проверка оператора отклоняет файл. При umask 0077 проверка проходит.",
  fact:JSON.stringify({operation:"test_mixed_ordinary",synthetic:true,sha256:tool.sha256,umask:["0077","0002","0077"],results})};
}

export const dependencyScenario="admin:hermes:legacy-dependencies";
export const lifecycleTool="hermes-lifecycle";

export function scenarioTool(scenario?:string) {
 const component=switchComponent(scenario);
 if(component)return "dev-release."+component;
 if(scenario===mixedJournal||scenario===rollbackScenario)return mixedTool;
 if(scenario===dependencyScenario)return lifecycleTool;
 if(scenario)return operatorTool(scenario);
}

// Две проверенные функции установленного оператора. Подменяем только источник готового SDK.
// При любом изменении программы новую реализацию требуется квалифицировать заново.
const dependencyMethods=`def dependency_paths(config):
    """Вернуть только уже допущенные software_inputs пути общих зависимостей."""
    result = {'python': str(Path(config['python']).parent.parent),
              'sitePackages': config['sitePackages']}
    if config.get('nativeSourceReceipt'):
        import native_source
        native = native_source.admit(config['nativeSourceReceipt'], runtime_root=config['runtimeRoot'])
        # Old accepted generations bound only Python/sitePackages, even when
        # their native receipt already contained the larger tool store.
        guest_browser = Path(config['runtimeRoot']) / 'services/hermes/identity/guest_browser.py'
        if 'toolStore' in native['paths'] and guest_browser.is_file():
            result['toolStore'] = native['paths']['toolStore']
    return result
def check_shared_dependencies(config, marker):
    """Проверить привязку общего набора; старые самостоятельные копии допустимы."""
    if 'sharedDependencies' in marker and marker['sharedDependencies'] != dependency_paths(config):
        raise ValueError('Shared dependency binding changed')
`;
const dependencyFixture=`import hashlib, json, sys, tempfile, types
from pathlib import Path
source=sys.argv[1]
if hashlib.sha256(source.encode()).hexdigest()!=sys.argv[2]:
    raise ValueError("UNQUALIFIED_SOURCE")
sys.modules['native_source']=types.SimpleNamespace(admit=lambda *args,**kwargs:{'paths':{'toolStore':'/tools'}})
scope={'Path':Path}
exec(source,scope)
with tempfile.TemporaryDirectory() as root:
    config={'runtimeRoot':root,'python':'/python/bin/python','sitePackages':'/site','nativeSourceReceipt':True}
    guest=Path(root)/'services/hermes/identity/guest_browser.py'
    marker={'sharedDependencies':{'python':'/python','sitePackages':'/site'}}
    def check():
        try:
            scope['check_shared_dependencies'](config,marker)
            return True
        except ValueError as e:
            if str(e)!='Shared dependency binding changed':
                raise
            return False
    legacy=check()
    guest.parent.mkdir(parents=True)
    guest.touch()
    wrong=check()
    marker['sharedDependencies']['toolStore']='/tools'
    print(json.dumps([legacy,wrong,check()]))
`;

export async function checkDependencies(installed:InstalledVersions) {
 const tool=installed.tools?.[lifecycleTool];
 if(installed.environment!=="DEV"||tool?.sha256!=="4594ea2e4b3018283c3dc4262e93e5d9e30e5c78fa7bccb32f174a242edd47b7")return null;
 const methods="c0780d995e6b7097a4e9afe81c12b21fc6d99b379cec25a1041a2a6089eb9b96";
 const {stdout}=await promisify(execFile)("/usr/bin/python3",["-I","-S","-B","-c",dependencyFixture,dependencyMethods,methods],{env:{}});
 const results=JSON.parse(stdout);
 if(JSON.stringify(results)!=="[true,false,true]")return null;
 return {verdict:"fixed" as const,
  description:"Прежний пакет Hermes с привязкой Python и sitePackages проходит проверку. Для нового пакета с гостевым браузером установщик требует toolStore и принимает привязку с этим полем.",
  fact:JSON.stringify({operation:"check_shared_dependencies",synthetic:true,operator:tool.sha256,methods,legacy:true,missingToolStore:false,current:true})};
}

// Выполняется только условие из проверенного кода. Реальный откат и чтение профилей исключены.
const rollbackFixture=`
import ast, hashlib, json, sys
from pathlib import Path
root=Path("/usr/local/libexec/brai-dev-release")
parts=[(root/"storage.py").read_bytes(),(root/"dev_operator.py").read_bytes(),
       Path("/etc/brai-dev/bug-hunt/investigator/files/test_mixed_ordinary.py").read_bytes()]
digest=hashlib.sha256()
for part in parts:
    digest.update(len(part).to_bytes(8,"big"))
    digest.update(part)
if digest.hexdigest()!=sys.argv[1] or hashlib.sha256(parts[1]).hexdigest()!="bb719fc737bca2dacdf7459ade3cb4597933f0cab6a60916af42a7fd945a0866":
    raise ValueError("OPERATOR_CHANGED")
program=ast.parse(parts[1])
method,=[node for node in ast.walk(program) if isinstance(node,ast.FunctionDef) and node.name=="rollback"]
handler,=[node for node in ast.walk(method) if isinstance(node,ast.If)
          and ast.unparse(node.test)=="target_policy.get('handler') == 'dialogues-owner'"]
assign,condition=handler.body[:2]
if not isinstance(condition,ast.If) or not isinstance(condition.body[0],ast.Continue):
    raise ValueError("ROLLBACK_CHECK_CHANGED")
def skips(target,version="a",previous_hash="same",environment="dev"):
    scope=dict(self=type("Context",(),dict(TARGET=environment)),component_id="dialogues",component={"version":"a"},
               current=dict(targets={"dialogues":target},components={"dialogues":{"version":version}}),
               previous=dict(targets={"dialogues":{"sha256":previous_hash}}))
    exec(compile(ast.Module(body=[assign],type_ignores=[]),"operator","exec"),scope)
    return bool(eval(compile(ast.Expression(condition.test),"operator","eval"),scope))
same={"sha256":"same"}
print(json.dumps([skips(same),skips(same,"b"),skips(same,previous_hash="other"),skips({}),skips(same,environment="test")]))
`;

export async function checkRollback(installed:InstalledVersions) {
 const tool=installed.tools?.[mixedTool];
 if(installed.environment!=="DEV" || !tool || !/^[a-f0-9]{64}$/.test(tool.sha256))return null;
 const {stdout}=await promisify(execFile)("/usr/bin/python3",["-I","-B","-S","-c",rollbackFixture,tool.sha256],{env:{}});
 const results=JSON.parse(stdout);
 if(JSON.stringify(results)!=="[true,false,false,false,false]")return null;
 return {verdict:"fixed" as const,description:"При откате DEV план Диалогов пропускается только для неизменённых пакета и настроек с контрольной суммой.",
  fact:JSON.stringify({operation:"rollback",synthetic:true,sha256:tool.sha256,skips:["same","other-package","other-settings","missing-hash","other-environment"],results})};
}
