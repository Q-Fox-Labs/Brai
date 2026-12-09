// ABOUTME: Регистрирует события и передаёт ответственность выбранному исполнителю.
// ABOUTME: Не содержит очередей повторов; успех разрешает подтверждение входного события.
import { inputHash, isJobReceipt, isJobSuccess, needsAgentRepresentation } from './contracts.js';
import { Fault, type Binding, type Delivery, type Event, type Data, type ScopedBinding, type Packet, type Ports, type Store } from './types.js';
/** Обрабатывает одно доставленное событие с доверенной идентичностью subject. */
export async function ingest(store: Store, ports: Ports, bindings: Record<string, Binding>, event: Event, delivery: Delivery): Promise<void> {
 const sourceBinding = Object.hasOwn(bindings,delivery.source) ? bindings[delivery.source] : undefined;
 const ownerId = eventOwner(sourceBinding,event,delivery.source);
 if (!sourceBinding || !ownerId) throw new Fault('FORBIDDEN');
 const binding: ScopedBinding = {...sourceBinding,ownerId};
 if (binding.trustedOwner && event.type==='message.incoming') {
  const sourceRef=event.data.sourceRef as Data;
  const auth=sourceRef?.auth as Data|undefined;
  const author=event.data.author as Data;
  if(!auth || auth.userId!==ownerId || auth.actorTelegramId!==author.id || !Number.isSafeInteger(sourceRef.chatGeneration)) throw new Fault('INVALID_TELEGRAM_AUTH_SCOPE');
 }
 if (binding.trustedOwner && event.type==='message.outgoing') await checkTrustedReply(store,event,ownerId);
 if (event.type === 'operation.result' || event.type === 'processing.resume') { await control(store, ports, binding, event); return; }
 if (event.type === 'event.recorded' && !binding.recipients.includes(String(event.data.recipient))) throw new Fault('FORBIDDEN');
 const packet = await store.register(event, binding, inputHash(event), delivery.receivedAt);
 if (packet.mode === 'temporal') {
  // AIDEV-NOTE: После COMMIT вход остаётся в JetStream до подтверждённого запуска.
  if (packet.state !== 'completed') await ports.startWorkflow(packet);
  return;
 }
 const recipient = String(event.data.recipient);
 if (!Object.hasOwn(packet.dispatch,recipient) || packet.dispatch[recipient] !== true) {
  await ports.publish('brai.intake.v1.dispatch.' + recipient, event, packet.id + '/' + recipient, packet.ownerId);
  await store.update(packet.id, p => { p.dispatch[recipient] = true; p.state = 'forwarded'; });
 }
}
/** Определяет владельца по конфигурации доверенного subject до записи данных. */
export function eventOwner(binding: Binding|undefined, event: Event, source: string): string|undefined {
 if (!binding || event.source!==source || !binding.types.includes(event.type)) return undefined;
 if (binding.trustedOwner===true) return event.ownerId;
 return Object.hasOwn(event,'ownerId') ? undefined : binding.ownerId;
}

async function checkTrustedReply(store: Store, event: Event, ownerId: string): Promise<void> {
 const parent=event.causationId ? await store.get(event.causationId) : null;
 if(!parent || parent.ownerId!==ownerId || parent.original.type!=='message.incoming') throw new Fault('INVALID_REPLY_LINK');
 if(!Object.values(parent.jobs).some(job=>job.kind==='hermes' && (job.expectedOutputSource??job.expectedSource)===event.source)) throw new Fault('FORBIDDEN');
 if(!parent.context || !parent.inboxRef) throw new Fault('REPLY_CONTEXT_NOT_READY',true);
 const source=event.data.sourceRef as Data;
 const initial=parent.original.data.sourceRef as Data;
 const address=parent.context.destination as Data;
 if(!source || !source.auth || !initial?.auth || !address || inputHash(source.auth)!==inputHash(initial.auth) ||
    source.chatGeneration!==initial.chatGeneration || source.botId!==address.botId || source.chatId!==address.chatId ||
    (source.threadId??null)!==address.threadId || event.data.replyToMessageId!==parent.inboxRef.messageId ||
    event.data.conversationId!==parent.original.data.conversationId || event.correlationId!==parent.original.correlationId) {
  throw new Fault('INVALID_REPLY_LINK');
 }
}

async function checkHermesOutputs(store: Store, packet: Packet, result: Data, expectedSource: string): Promise<void> {
 for(const output of result.outputs as {source:string;eventId:string}[]) {
  if(output.source!==expectedSource) throw new Fault('INVALID_JOB_RESULT');
  const child=await store.find(output.source,output.eventId);
  // AIDEV-NOTE: PubAck ответа может прийти раньше регистрации его параллельным consumer.
  if(!child) throw new Fault('HERMES_OUTPUT_NOT_REGISTERED',true);
  if(child.ownerId!==packet.ownerId || child.original.type!=='message.outgoing' || child.original.causationId!==packet.id ||
     child.original.data.replyToMessageId!==packet.inboxRef?.messageId ||
     child.original.data.conversationId!==packet.original.data.conversationId || child.original.correlationId!==packet.original.correlationId) {
   throw new Fault('INVALID_JOB_RESULT');
  }
 }
}

/** Проверяет право и ожидаемый результат перед сигналом существующему workflow. */
async function control(store: Store, ports: Ports, binding: ScopedBinding, event: Event): Promise<void> {
 const id = String(event.data.packetId);
 const packet = await store.get(id);
 if (!packet || packet.ownerId !== binding.ownerId) throw new Fault('NOT_FOUND');
 if (event.type === 'processing.resume') {
  if (!binding.resume) throw new Fault('FORBIDDEN');
  const version = Number(event.data.expectedResumeVersion);
  await store.update(id, p => {
   if (p.resumeVersion >= version + 1) return;
   if (p.resumeVersion !== version || p.state !== 'needs_attention') throw new Fault('CONFLICT');
   p.resumeVersion++;
  }, {source:event.source,eventId:event.eventId,inputHash:inputHash(event),ownerId:binding.ownerId});
 } else {
  const operationId = String(event.data.operationId);
  const state = event.data.outcome as 'succeeded' | 'failed' | 'unknown' | 'ready';
  const result = (event.data.result ?? {}) as Data;
  const assigned=Object.hasOwn(packet.jobs,operationId) ? packet.jobs[operationId] : undefined;
  if(!assigned || assigned.expectedSource!==event.source) throw new Fault('FORBIDDEN');
  if(state==='succeeded' && assigned.kind==='hermes' && assigned.state!=='succeeded' && assigned.state!=='failed') {
   if(!isJobSuccess(packet,assigned,result)) throw new Fault('INVALID_JOB_RESULT');
   await checkHermesOutputs(store,packet,result,assigned.expectedOutputSource??assigned.expectedSource);
  }
  await store.update(id, p => {
   const job = p.jobs[operationId];
   if (!job || job.expectedSource !== event.source) throw new Fault('FORBIDDEN');
   if(state==='ready') {
    if(p.workflowVersion!==2 || job.kind!=='understand' || !needsAgentRepresentation(p) || !isJobSuccess(p,job,result)) throw new Fault('INVALID_JOB_RESULT');
    if(!job.receipt) throw new Fault('JOB_RECEIPT_NOT_RECORDED',true);
    if(!isJobReceipt(p,job,job.receipt)) throw new Fault('INVALID_JOB_RECEIPT');
    if((job.agentInput && inputHash(job.agentInput)!==inputHash(result)) ||
       (job.state==='succeeded' && (!job.result || job.result.resultRef!==result.resultRef || Number(job.result.version)<Number(result.version)))) throw new Fault('RESULT_CONFLICT');
    if(!job.agentInput) {
     job.agentInput=result;
     if(job.attempt===(p.attempts.understand??0)) p.agentInput??=result;
     job.resultVersion=(job.resultVersion??0)+1;
    }
    return;
   }
   if (job.state === 'succeeded' || job.state === 'failed') {
    if (job.state !== state || inputHash(job.result ?? {}) !== inputHash(result)) throw new Fault('RESULT_CONFLICT');
    return;
   }
   if (state==='succeeded' && !isJobSuccess(p,job,result)) throw new Fault('INVALID_JOB_RESULT');
   if(p.workflowVersion===2) {
    if(!job.receipt) throw new Fault('JOB_RECEIPT_NOT_RECORDED',true);
    if(!isJobReceipt(p,job,job.receipt)) throw new Fault('INVALID_JOB_RECEIPT');
   }
   if(state==='succeeded' && job.agentInput && (job.agentInput.resultRef!==result.resultRef || Number(result.version)<Number(job.agentInput.version))) throw new Fault('RESULT_CONFLICT');
   if (job.state !== state || inputHash(job.result ?? {}) !== inputHash(result)) {
    if(state==='succeeded' && job.kind==='understand' && result.agentReady===true && job.attempt===(p.attempts.understand??0)) p.agentInput??=result;
    job.state = state; job.result = result; job.resultVersion = (job.resultVersion ?? 0) + 1;
   }
  }, {source:event.source,eventId:event.eventId,inputHash:inputHash(event),ownerId:binding.ownerId});
 }
 const current = (await store.get(id))!;
 if (current.state === 'completed') return;
 if (event.type === 'operation.result') {
  const job=current.jobs[String(event.data.operationId)],version=job.resultVersion??0;
  if((job.notifiedVersion??0)<version) {
   await ports.signalWorkflow(current);
   await store.update(id,p=>{const j=p.jobs[job.id];j.notifiedVersion=Math.max(j.notifiedVersion??0,version);});
  }
 } else if((current.resumeNotifiedVersion??0)<current.resumeVersion) {
  await ports.signalWorkflow(current);
  await store.update(id,p=>{p.resumeNotifiedVersion=Math.max(p.resumeNotifiedVersion??0,current.resumeVersion);});
 }
}
/** Возвращает только пакет области доверенного читателя. */
export async function lookup(store: Store, binding: Binding, source: string, eventId: string, expectedHash?: string, requestedOwner?: string): Promise<Packet> {
 const owner = readOwner(binding,requestedOwner);
 const packet = await store.find(source, eventId);
 if (!packet || packet.ownerId !== owner) throw new Fault('NOT_FOUND');
 if (expectedHash && packet.inputHash !== expectedHash) throw new Fault('EVENT_ID_CONFLICT');
 return packet;
}

/** Обычный читатель фиксирован по владельцу; отдельному доверенному читателю нужен явный scope. */
export function readOwner(binding: Binding, requestedOwner?: string): string {
 const owner=binding.trustedOwner===true ? requestedOwner : requestedOwner===undefined ? binding.ownerId : undefined;
 if(!binding.read || !owner) throw new Fault('FORBIDDEN');
 return owner;
}

/** Возвращает только зарегистрированный маршрут конкретного задания уполномоченному шлюзу. */
export async function lookupJobScope(store: Store, binding: Binding, query: {ownerId:string;packetId:string;operationId:string}): Promise<Data> {
 if(binding.trustedOwner!==true || binding.jobRead!==true) throw new Fault('FORBIDDEN');
 const packet=await store.get(query.packetId);
 if(!packet || packet.ownerId!==query.ownerId || !Object.hasOwn(packet.jobs,query.operationId)) throw new Fault('NOT_FOUND');
 const job=packet.jobs[query.operationId];
 const source=packet.original.data.sourceRef as Data|undefined;
 if(job.id!==query.operationId || typeof source?.botId!=='string' || !/^[1-9][0-9]{0,19}$/.test(source.botId)) throw new Fault('NOT_FOUND');
 return {ownerId:packet.ownerId,packetId:packet.id,operationId:job.id,botId:source.botId,expectedSource:job.expectedSource};
}
