// ABOUTME: Запускает только закреплённые владельцем машины этапы обслуживания вне заменяемой сборки.
// ABOUTME: Для Compose меняется только образ известной службы. Конфигурация, монтирования и данные остаются локальными.
import {spawn} from 'node:child_process';
import {lstat, readFile, realpath} from 'node:fs/promises';
import {isAbsolute, join, resolve, sep} from 'node:path';
import {requireUpdate as check} from './policy.mjs';
import {build} from './state.mjs';
import {verifyCurrent, verifyTree} from './trees.mjs';

const codes = new Map([
  ['preflight','INCOMPATIBLE'],['hold','GATE_BUSY'],['snapshot','BACKUP_FAILED'],
  ['verify-backup','BACKUP_FAILED'],['activate','ACTIVATION_FAILED'],['restore','ACTIVATION_FAILED'],
  ['rollback-safe','UNSAFE_RETURN'],['health','HEALTH_FAILED'],['open','HEALTH_FAILED'],['probe','PROBE_FAILED']
]);
const baseEnv = {PATH:'/usr/sbin:/usr/bin:/sbin:/bin',LANG:'C.UTF-8'};

async function fixed(path,executable) {
  check(isAbsolute(path) && resolve(path)===path && await realpath(path)===path,'UNSAFE_HOOK');
  const stat = await lstat(path);
  check((stat.uid===process.getuid() || stat.uid===0) && !(stat.mode & 0o022) &&
    (executable ? stat.isFile() && stat.mode & 0o100 : stat.isDirectory()),'UNSAFE_HOOK');
}

function run(path,args,{input,env=baseEnv,read=false}={}) {
  return new Promise((done,fail)=>{
    const proc = spawn(path,args,{cwd:'/',env,shell:false,stdio:[input?'pipe':'ignore',read?'pipe':'ignore','ignore']});
    const output = [];
    proc.on('error',fail);
    proc.stdout?.on('data',bytes=>output.push(bytes));
    proc.on('close',code=>code===0 ? done(Buffer.concat(output).toString('utf8').trim()) : fail(new Error('COMMAND_FAILED')));
    if (input) {
      proc.stdin.on('error',fail);
      proc.stdin.end(input);
    }
  });
}

function docker(args,options) {
  return run('/usr/bin/docker',args,{...options,env:{...baseEnv,HOME:'/root'}});
}

const validName = name=>typeof name==='string' && /^[a-z0-9][a-z0-9_.-]*$/.test(name);

/** Связать каждую запись с локально разрешённой парой проект-служба и точным репозиторием. */
export function composeImages(policy,document) {
  check(Array.isArray(document) && Array.isArray(policy) && policy.length && policy.length===document.length,
    'INCOMPATIBLE');
  const names = new Set();
  return policy.map(({project,service,repository})=>{
    check(validName(project) && validName(service) &&
      typeof repository==='string' && /^[a-z0-9][a-z0-9./_-]*$/.test(repository) &&
      !repository.includes('..') && !names.has(project+'/'+service),'INCOMPATIBLE');
    names.add(project+'/'+service);
    const image = document.find(row=>row.project===project && row.service===service);
    check(image && Object.keys(image).sort().join(',')==='digest,project,repository,service' &&
      image.repository===repository && typeof image.digest==='string' &&
      /^sha256:[a-f0-9]{64}$/.test(image.digest),'INCOMPATIBLE');
    return {project,service,image:repository+'@'+image.digest};
  });
}

async function images(config,target) {
  const path = join(config.programRoot,'releases',target.digest);
  check(target.files.length===1 && target.files[0].path==='programs.json' && !target.files[0].executable,
    'INCOMPATIBLE');
  await verifyTree(path,target);
  return composeImages(config.programs,JSON.parse(await readFile(join(path,'programs.json'),'utf8')));
}

async function compose(config,target,effect,invoke) {
  for (const {project,service,image} of await images(config,target)) {
    const file = join(config.projects,project+'.json');
    const args = ['compose','--project-name',project,'--file',file,'--profile','*'];
    if (effect==='prepare') {
      await invoke(['image','pull','--quiet',image]);
      continue;
    }
    if (effect==='apply') {
      const input = JSON.stringify({services:{[service]:{image}}});
      await invoke([...args,'--file','-','up','--detach','--force-recreate','--no-deps','--no-build',
        '--pull','never',service],{input});
    }
    const read = {read:true};
    const container = await invoke([...args,'ps','--quiet',service],read);
    check(/^[a-f0-9]{64}$/.test(container),'HEALTH_FAILED');
    const expected = await invoke(['image','inspect','--format','{{.Id}}',image],read);
    const actual = await invoke(['inspect','--format','{{.Image}} {{.State.Running}}',container],read);
    check(/^sha256:[a-f0-9]{64}$/.test(expected) && actual===expected+' true','HEALTH_FAILED');
  }
}

/** Применять только локальную политику. Содержимое пакета не задаёт абсолютные пути или команды. */
export function hostAdapter(state,config,invoke=docker) {
  const {programRoot:root,hooks,recipe} = config;
  check(['tree-v1','compose-v1'].includes(recipe) && resolve(hooks)!==resolve(root) &&
    !resolve(hooks).startsWith(resolve(root)+sep),'INCOMPATIBLE');
  return async function perform(action,job,target) {
    check(codes.has(action) && target.recipe===recipe && target.platform===process.platform+'-'+process.arch,
      'INCOMPATIBLE');
    const dir = join(root,'releases',target.digest);
    const command = join(hooks,action);
    await fixed(hooks,false);
    await fixed(command,true);
    if (action==='preflight') {
      for (const name of codes.keys()) await fixed(join(hooks,name),true);
      await verifyCurrent(root,build(state));
      await verifyTree(dir,target);
      if (recipe==='compose-v1') {
        await fixed(config.projects,false);
        await compose(config,build(state),'check',invoke);
        await compose(config,target,'prepare',invoke);
      }
    }
    const env = {...baseEnv,BRAI_STEP:String(job.index),BRAI_OPERATION:job.id,BRAI_VERSION:target.version,
      BRAI_DIGEST:target.digest,BRAI_PROGRAM:dir,BRAI_CURRENT:join(root,'current')};
    try {
      if (recipe==='compose-v1' && ['activate','restore'].includes(action)) {
        await compose(config,target,'apply',invoke);
      }
      await run(command,[],{env});
      if (recipe==='compose-v1' && ['probe','health'].includes(action)) await compose(config,target,'check',invoke);
    } catch {
      check(false,codes.get(action));
    }
  };
}
