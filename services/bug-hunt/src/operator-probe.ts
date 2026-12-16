// ABOUTME: Проверяет зависимость тестового файла смешанного выпуска от унаследованной umask.
// ABOUTME: Версию задаёт установленный оператор и его контрольный пример, отдельно от Agent.
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import type {InstalledVersions} from "./current-review.js";

export const mixedJournal="admin:mixed-ordinary:compose-mode";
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
