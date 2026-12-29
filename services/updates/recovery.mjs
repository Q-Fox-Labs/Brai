// ABOUTME: Сохраняет отдельно локальный журнал с запретом пуска и точное дерево работающих программ.
// ABOUTME: После восстановления не возобновляет старые подтверждения, автоматические решения и рассылки.
import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {chmod,copyFile,cp,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {requireUpdate as check} from './policy.mjs';
import {assertBinding,binding,build,exclusive,history,manual,openState} from './state.mjs';
import {seed,trustedDirectory,verifyCurrent,verifyTree} from './trees.mjs';
import {canonical,verifyCatalogue} from './trust.mjs';

function closed(state,config) {
  state.verify();
  check(state.get('recovery') && !state.get('operation'),'RECOVERY_REQUIRED');
  check(canonical(state.get('binding'))===canonical(binding(config)),'WRONG_INSTALLATION');
  return build(state);
}

/** Сделать снимок после приёмки, без токенов, настроек узла, пользовательских данных и личных профилей. */
export async function backupClient({state,config},output) {
  return exclusive(state.directory,async()=>{
    assertBinding(state,config);
    state.verify();
    check(!state.get('operation'),'BUSY');
    const current = build(state);
    await verifyCurrent(config.programRoot,current);
    await mkdir(output,{mode:0o700});
    await trustedDirectory(output);
    await state.snapshot(join(output,'updates.sqlite'));
    const copy = openState(output);
    try {
      check(!copy.get('operation') && build(copy).digest===current.digest,'BUSY');
      copy.write(tx=>tx.put('recovery',true));
      closed(copy,config);
      const program = join(output,'program');
      await cp(join(config.programRoot,'releases',current.digest),program,{recursive:true,force:false,errorOnExist:true});
      await verifyTree(program,current);
      return {checkpoint:copy.checkpoint(),version:current.version};
    } finally {copy.close();}
  });
}

/** Вернуть только в новые каталоги. Подключение агента требует отдельного решения после сверки. */
export async function restoreClient(config,input) {
  await trustedDirectory(input);
  const copy = openState(input);
  try {
    const current = closed(copy,config);
    const program = join(input,'program');
    await verifyTree(program,current);
    await mkdir(config.journal,{mode:0o700});
    await trustedDirectory(config.journal);
    await copyFile(join(input,'updates.sqlite'),join(config.journal,'updates.sqlite'),constants.COPYFILE_EXCL);
    await mkdir(config.programRoot,{mode:0o755});
    await chmod(config.programRoot,0o755);
    await seed(config.programRoot,program,current);
    return {recovery:true,version:current.version};
  } finally {copy.close();}
}

/** Проверить независимую запись оператора, машину, живой каталог и работу программы, затем сменить поколение. */
export async function resumeClient({state,config,host,remote},expected) {
  return exclusive(state.directory,async()=>{
    const current = closed(state,config);
    check(state.checkpoint()===expected,'RECONCILIATION_REQUIRED');
    await verifyCurrent(config.programRoot,current);
    const catalog = verifyCatalogue(await remote.catalogue(),config,state.get('catalogue'));
    const job = {id:randomUUID(),index:0};
    for (const step of ['health','probe']) await host(step,job,current);
    await verifyCurrent(config.programRoot,current);
    return state.write(tx=>{
      check(tx.get('recovery') && state.checkpoint()===expected,'RECONCILIATION_REQUIRED');
      tx.put('catalogue',catalog);
      tx.put('connection',{offline:false,at:new Date().toISOString()});
      tx.put('epoch',randomUUID());
      const old = tx.get('policy');
      tx.put('policy',{...manual(old.revision+1),window:old.window,deferred:old.deferred});
      for (const record of tx.all('alerts')) tx.put('heldAlerts',record,record.event.id);
      for (const kind of ['tickets','prompts','pending','noticeKeys','alerts']) tx.clear(kind);
      if (tx.get('latest')) tx.put('newsFloor',tx.get('latest').id);
      tx.clear('newsCursor');
      tx.delete('recovery');
      history(tx,1301,tx.get('binding').installationId,{action:'recovery',revision:old.revision+1});
      return {recovery:false,version:current.version,automatic:false};
    },{recover:true});
  });
}
