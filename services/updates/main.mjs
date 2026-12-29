// ABOUTME: Подключает уже работающую установку к подписанному каналу и обслуживает локальную очередь.
// ABOUTME: Служба и системные действия запускаются независимо от диалогов и заменяемого дерева программ.
import {randomUUID} from 'node:crypto';
import {lstat} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {agent,recoverInterrupted} from './agent.mjs';
import {configuration,receipt} from './config.mjs';
import {hostAdapter} from './host.mjs';
import {requireUpdate as check} from './policy.mjs';
import {connectUpdates,dependencies,serveProfiles} from './ports.mjs';
import {backupClient,restoreClient,resumeClient} from './recovery.mjs';
import {adopt,assertBinding,binding,build,exclusive,openState} from './state.mjs';
import {transport} from './transport.mjs';
import {seed,trustedDirectory,verifyCurrent} from './trees.mjs';
import {canonical,verifyCatalogue} from './trust.mjs';
import {reconcile} from './executor.mjs';

/** Сверить независимую исходную квитанцию и запущенную программу, не устанавливая другую версию. */
export async function enroll({state,config,remote,host},proof) {
  return exclusive(state.directory,async()=>{
    check(!state.get('binding'),'ALREADY_REGISTERED');
    check(proof.channel===config.channel && proof.installationId===config.installationId &&
      Number.isSafeInteger(proof.minimumRevision) && proof.minimumRevision>0,'WRONG_INSTALLATION');
    const document = await remote.catalogue();
    const catalog = verifyCatalogue(document,config);
    check(catalog.revision>=proof.minimumRevision,'OLD_CATALOGUE');
    const current = catalog.builds.find(item=>item.digest===proof.digest);
    check(current && current.version===proof.version && current.sourceSha===proof.sourceSha &&
      current.platform===config.platform && current.recipe===config.recipe,'UNRECOGNIZED_BUILD');
    await seed(config.programRoot,proof.program,current);
    const job = {id:randomUUID(),index:0};
    for (const step of ['health','probe']) await host(step,job,current);
    await verifyCurrent(config.programRoot,current);
    return adopt(state,config,document,current.digest,proof.minimumRevision);
  });
}

function status(state,config) {
  check(canonical(state.get('binding'))===canonical(binding(config)),'WRONG_INSTALLATION');
  const current = build(state), job = state.get('operation'), policy = state.get('policy');
  const recovery = Boolean(state.get('recovery'));
  return {channel:config.channel,installationId:config.installationId,version:current.version,digest:current.digest,
    revision:state.get('catalogue').revision,withdrawn:current.withdrawn,recovery,
    automatic:!recovery && policy.enabled,paused:policy.paused,connection:state.get('connection'),
    operation:job && {id:job.id,phase:job.phase,index:job.index,reason:job.reason},
    waiting:{reports:state.all('reports').length,history:state.all('history').length,
      alerts:state.all('alerts').length,held:state.all('heldAlerts').length,
      uncertain:state.all('notices').filter(item=>item.status==='uncertain').length}};
}

async function serve(context) {
  const {config} = context;
  await recoverInterrupted(context);
  const nc = await connectUpdates(config.nats);
  const controller = agent({...context,...dependencies(nc,config.nats.timeoutMs)});
  let stop;
  const shutdown = Promise.withResolvers();
  const close = ()=>shutdown.resolve();
  process.on('SIGTERM',close);
  process.on('SIGINT',close);
  try {
    stop = await serveProfiles(controller.ctx,nc);
    controller.wake();
    await Promise.race([shutdown.promise,nc.closed().then(()=>check(false,'NATS_CLOSED'))]);
  } finally {
    process.off('SIGTERM',close);
    process.off('SIGINT',close);
    await stop?.();
    await controller.stop();
    await nc.drain();
  }
}

/** Операторский вход. Не выдавать настройки, секреты транспорта и содержимое личных оповещений в stdout. */
export async function run(command,path,arg) {
  check(['serve','enroll','status','backup','restore','resume','reconcile','checkpoint'].includes(command));
  const config = configuration(path);
  const remote = transport(config);
  if (command==='restore') return restoreClient(config,arg);
  await trustedDirectory(config.journal);
  check(!((await lstat(config.journal)).mode & 0o077),'UNSAFE_MODE');
  await trustedDirectory(config.programRoot);
  const state = openState(config.journal,{create:command==='enroll'});
  try {
    state.verify();
    const ctx = {state,config,root:config.programRoot,remote,host:hostAdapter(state,config)};
    if (command==='enroll') return await enroll(ctx,receipt(arg));
    if (command==='status') {
      if (!arg) return status(state,config);
      check(arg==='--online');
      return await exclusive(state.directory,async()=>{
        assertBinding(state,config);
        check(!state.get('operation'),'BUSY');
        await verifyCurrent(config.programRoot,build(state));
        const catalogue = verifyCatalogue(await remote.catalogue(),config,state.get('catalogue'));
        return {...status(state,config),centreRevision:catalogue.revision};
      });
    }
    if (command==='resume') return await resumeClient(ctx,receipt(arg).checkpoint);
    assertBinding(state,config);
    if (command==='backup') return await backupClient(ctx,arg);
    if (command==='checkpoint') return {checkpoint:state.checkpoint()};
    if (command==='reconcile') return await reconcile(ctx,receipt(arg).operation);
    await serve(ctx);
  } finally {state.close();}
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  process.umask(0o077);
  try {
    const result = await run(...process.argv.slice(2));
    if (result) console.log(JSON.stringify(result));
  } catch (error) {
    console.error(/^[A-Z_]+$/.test(error.code)?error.code:'UPDATE_COMMAND_FAILED');
    process.exitCode=1;
  }
}
