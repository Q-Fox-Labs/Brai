// ABOUTME: Проверяет применение патча на копии файлов активной платформы Hermes.
// ABOUTME: Не запускает код пакета и не изменяет установленное дерево.
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {createHash} from "node:crypto";
import type {InstalledVersions} from "./current-review.js";
import type {Observation} from "./contracts.js";
import {reportTarget} from "./projection.js";

export const admission="hermes:sdk2:active-admission";
export function needsPlatform(scenario?:string) {
 return scenario===admission || scenario===platformOverlay;
}

/** Отпечаток отделён от времени сверки, иначе каждый цикл создавал бы новую версию. */
export function platformRevision(installed:InstalledVersions) {
 const proof=installed.native_admission;
 if(installed.environment!=="DEV" || !proof?.platform || !/^[a-f0-9]{40}$/.test(proof.commit) ||
   installed.components.hermes!==proof.commit || !/^[a-f0-9]{40}$/.test(proof.platform.engine) ||
   !Number.isFinite(Date.parse(proof.observed_at)) || Date.parse(proof.observed_at)>Date.now())return;
 const parts=[proof.receipt,proof.generation,proof.platform.key,proof.platform.receipt,proof.platform.patch];
 if(parts.every(v=>typeof v==="string" && /^[a-f0-9]{64}$/.test(v)))
  return "DEV@sdk2:"+createHash("sha256").update(JSON.stringify([...parts,proof.platform.engine])).digest("hex");
}

export const platformOverlay="hermes:sdk2:native-overlay";
export function matchesOverlay(o:Observation){
 return o.component_id==="hermes" && reportTarget(o)==="DEV" &&
  o.error_code==="GIT_APPLY_CHECK_FAILED" &&
  /^(?:Изолированная SDK2 платформа не принимает native[.]patch|DEV Hermes SDK2)$/u.test(o.title.trim()) &&
  /^(?:Подготовить общую платформу Hermes из принятого SDK и проверенного DEV компонента в отдельном временном дереве|prepare_platform)$/u.test(o.operation.trim()) &&
  /^prepare_platform завершился ошибкой git apply --check на native[.]patch(?: через *[0-9]+ *секунд)?(?:; рабочий DEV не останавливался и не переключался)?[.]?$/u.test(o.observed.trim()) &&
  /^Платформа собирается без скачивания SDK, изменения действующих профилей и установленного состава[.]?$/u.test(o.expected.trim()) &&
  !o.steps?.trim() && (!o.diagnostic_text?.trim() ||
    /^Admin platform owner [a-f0-9]{8}; engineRevision *517b5e10febd619ce30bb22580e29b160266eb43[.] Причина несовместимости patch пока не установлена[.]$/u.test(o.diagnostic_text.trim()));
}

const fixture=String.raw`
import hashlib, json, re, subprocess, sys, tempfile
from pathlib import Path
def digest(raw):
    return hashlib.sha256(raw).hexdigest()
base=Path('/opt/brai-identity/dev/software')
platform=(base/'current-platform').resolve(strict=True)
worker=(base/'current-worker').resolve(strict=True)
if platform.name!=sys.argv[2] or platform.parent!=base/'platforms' or not re.fullmatch('[0-9a-f]{64}',platform.name) or worker.parent!=base or not re.fullmatch('release-[0-9a-f]{32}',worker.name):
    raise ValueError('INVALID_GENERATION')
overlay='services/hermes/identity/native.patch'
contract='services/hermes/identity/release-contract.json'
if (worker/'runtime'/contract).read_bytes()!=(Path(sys.argv[1])/contract).read_bytes() or json.loads((worker/'runtime'/contract).read_bytes())['version']!=2:
    raise ValueError('UNQUALIFIED_SDK')
patch=(Path(sys.argv[1])/overlay).read_bytes()
if digest(patch)!=sys.argv[3] or digest(patch)!='6f4471b53ee0a7442992655ef69e673ed29e3e7e0e9cd92dc9085b7022f13635' or (worker/'runtime'/overlay).read_bytes()!=patch:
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

export async function checkOverlay(path:string,installed:InstalledVersions) {
 const proof=installed.native_admission;
 if(!proof || !platformRevision(installed) || proof.platform.engine!=="517b5e10febd619ce30bb22580e29b160266eb43")return null;
 if(!/^\/opt\/brai-components\/dev\/hermes\/[0-9a-f]{64}$/.test(path))return null;
 const {stdout}=await promisify(execFile)("/usr/bin/python3",["-I","-B","-S","-c",fixture,path,proof.platform.key,proof.platform.patch],{env:{}});
 const {platform,sha256,files,output}=JSON.parse(stdout);
 if(![platform,sha256,output].every(v=>typeof v==="string" && /^[0-9a-f]{64}$/.test(v)) || files!==59)return null;
 return {verdict:"fixed" as const,observed_at:proof.observed_at,
  description:"Патч Hermes SDK2 проходит git apply --check на временной копии установленной платформы. После снятия и повторного применения патча содержимое всех затронутых файлов совпало с рабочей версией.",
  fact:JSON.stringify({operation:"git apply --check",sdk:2,platform,engine:proof.platform.engine,receipt:proof.platform.receipt,sha256,files,output,roundtrip:true})};
}
