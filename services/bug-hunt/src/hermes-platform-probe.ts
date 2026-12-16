// ABOUTME: Проверяет применение патча на копии файлов активной платформы Hermes.
// ABOUTME: Не запускает код пакета и не изменяет установленное дерево.
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import type {Observation} from "./contracts.js";
import {reportTarget} from "./projection.js";

export const platformOverlay="hermes:sdk2:native-overlay";
export function matchesOverlay(o:Observation){
 return o.component_id==="hermes" && reportTarget(o)==="DEV" &&
  o.error_code==="GIT_APPLY_CHECK_FAILED" &&
  /^(?:Изолированная SDK2 платформа не принимает native[.]patch|DEV Hermes SDK2)$/u.test(o.title.trim()) &&
  /^(?:Подготовить общую платформу Hermes из принятого SDK и проверенного DEV компонента в отдельном временном дереве|prepare_platform)$/u.test(o.operation.trim()) &&
  /^prepare_platform завершился ошибкой git apply --check на native[.]patch(?: через *[0-9]+ *секунд)?(?:; рабочий DEV не останавливался и не переключался)?[.]?$/u.test(o.observed.trim()) &&
  /^Платформа собирается без скачивания SDK, изменения действующих профилей и установленного состава[.]?$/u.test(o.expected.trim()) &&
  !/\b(?:RELEASE|PROD)\b/iu.test([o.steps,o.diagnostic_text].join(" "));
}

const fixture=String.raw`
import hashlib, json, re, subprocess, sys, tempfile
from pathlib import Path
def digest(raw):
    return hashlib.sha256(raw).hexdigest()
base=Path('/opt/brai-identity/dev/software')
platform=(base/'current-platform').resolve(strict=True)
worker=(base/'current-worker').resolve(strict=True)
if platform.parent!=base/'platforms' or not re.fullmatch('[0-9a-f]{64}',platform.name) or worker.parent!=base or not re.fullmatch('release-[0-9a-f]{32}',worker.name):
    raise ValueError('INVALID_GENERATION')
overlay='services/hermes/identity/native.patch'
contract='services/hermes/identity/release-contract.json'
if (worker/'runtime'/contract).read_bytes()!=(Path(sys.argv[1])/contract).read_bytes() or json.loads((worker/'runtime'/contract).read_bytes())['version']!=2:
    raise ValueError('UNQUALIFIED_SDK')
patch=(Path(sys.argv[1])/overlay).read_bytes()
if digest(patch)!='6f4471b53ee0a7442992655ef69e673ed29e3e7e0e9cd92dc9085b7022f13635' or (worker/'runtime'/overlay).read_bytes()!=patch:
    raise ValueError('UNQUALIFIED_OVERLAY')
files=set(re.findall(r'^\+\+\+ b/([a-zA-Z0-9_./-]+)$',patch.decode(),re.M))
def inventory(engine,copy=None):
    hashes={}
    for name in sorted(files):
        path=engine/name
        if path.resolve(strict=True)!=path or not path.is_file():
            raise ValueError('INVALID_PLATFORM_INPUT')
        data=path.read_bytes()
        hashes[name]=digest(data)
        if copy:
            (copy/name).parent.mkdir(parents=True,exist_ok=True)
            (copy/name).write_bytes(data)
    return digest(json.dumps(hashes,sort_keys=True).encode())
with tempfile.TemporaryDirectory() as tmp:
    copy=Path(tmp).resolve()
    before=inventory(platform/'engine',copy)
    def apply(*args):
        subprocess.run(['/usr/bin/git','apply',*args,'-'],input=patch,cwd=copy,check=True,
                       env={'GIT_CEILING_DIRECTORIES':str(copy.parent),'GIT_CONFIG_NOSYSTEM':'1','HOME':tmp},capture_output=True)
    apply('--reverse','--check')
    apply('--reverse')
    apply('--check')
    apply()
    if before!=inventory(copy) or before!=inventory(platform/'engine') or platform!=(base/'current-platform').resolve() or worker!=(base/'current-worker').resolve():
        raise ValueError('GENERATION_CHANGED')
print(json.dumps(dict(platform=platform.name,sha256=digest(patch),files=len(files),output=before)))
`;

export async function checkOverlay(path:string) {
 if(!/^\/opt\/brai-components\/dev\/hermes\/[0-9a-f]{64}$/.test(path))return null;
 const {stdout}=await promisify(execFile)("/usr/bin/python3",["-I","-B","-S","-c",fixture,path],{env:{}});
 const {platform,sha256,files,output}=JSON.parse(stdout);
 if(![platform,sha256,output].every(v=>typeof v==="string" && /^[0-9a-f]{64}$/.test(v)) || files!==59)return null;
 return {verdict:"fixed" as const,
  description:"Патч Hermes SDK2 проходит git apply --check на временной копии установленной платформы. После снятия и повторного применения патча содержимое всех затронутых файлов совпало с рабочей версией.",
  fact:JSON.stringify({operation:"git apply --check",sdk:2,platform,sha256,files,output,roundtrip:true})};
}
