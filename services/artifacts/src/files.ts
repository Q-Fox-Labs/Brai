// ABOUTME: Сохраняет ограниченный поток в собственном файловом томе artifacts.
// ABOUTME: Публикует неизменяемые ID без перезаписи; имена пользователя не входят в путь.
import {mkdir,open,link,unlink,opendir,lstat,chmod,statfs} from "node:fs/promises";
import {constants} from "node:fs";
import {constants as osConstants} from "node:os";
import {basename,dirname,join,resolve} from "node:path";
import {randomUUID,createHash} from "node:crypto";
import type {ArtifactFiles,Publication,UploadOwner} from "./ports.js";
import {admitStorageOwner} from "./storage-admission.js";
import {ArtifactError,PendingOwnerMigration,storageError} from "./errors.js";
const idPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const tempPattern=/^([0-9a-f-]{36})\.([0-9a-f-]{36})\.part$/;
function id(value:string){const lower=value.toLowerCase();if(!idPattern.test(lower))throw new ArtifactError("INVALID_ARGUMENT");return lower;}
const ownerKeyPattern = /^[0-9a-f]{64}$/;
/** Принимает прежний ключ или ключ внутри одного каталога владельца. */
function temp(value: string): string {
  const parts = value.split("/");
  if (parts.length > 2 || (parts.length === 2 && !ownerKeyPattern.test(parts[0]))) {
    throw new ArtifactError("INVALID_ARGUMENT");
  }
  const match = tempPattern.exec(parts[parts.length - 1]);
  if (!match || !idPattern.test(match[1]) || !idPattern.test(match[2])) throw new ArtifactError("INVALID_ARGUMENT");
  return value;
}
const missing=(error:unknown)=>(error as NodeJS.ErrnoException)?.code==="ENOENT";
/** Создаёт files/ и tmp/; директория принадлежит сервису, Caddy читает только files/. */
export async function createFileStore(root:string, ownerQuotaDirectories = false, admissionTimeoutMs?:number):Promise<ArtifactFiles> {
  const directory=resolve(root),published=join(directory,"files"),temporary=join(directory,"tmp");
  await mkdir(published,{recursive:true,mode:0o750});await mkdir(temporary,{recursive:true,mode:0o700});
  const ownerKey = (ownerId:string) => createHash("sha256").update(ownerId, "utf8").digest("hex");
  function verifyTemp(name: string, owner: UploadOwner) {
    temp(name);
    if (!basename(name).startsWith(id(owner.artifactId) + ".")) throw new ArtifactError("INVALID_ARGUMENT");
    if (ownerQuotaDirectories || name.includes("/")) {
      if (!owner.ownerId || dirname(name) !== ownerKey(owner.ownerId)) throw new PendingOwnerMigration();
    }
  }
  async function ensureOwnerDirectory(ownerId:string, artifactId:string, signal?:AbortSignal) {
    const key = ownerKey(ownerId);
    const path = join(temporary,key);
    const present = (name:string) => lstat(name).catch(error => {
      if (missing(error)) return undefined;
      throw storageError(error);
    });
    let info = await present(path);
    // Служебный ID может позднее появиться в Auth. Для него заново проверяется и начало, и продолжение записи.
    if (admissionTimeoutMs && (!info || await present(join(directory,".service-owners",key)))) {
      const deadline = AbortSignal.timeout(admissionTimeoutMs);
      await admitStorageOwner(root,ownerId,artifactId, signal ? AbortSignal.any([signal,deadline]) : deadline);
      info = await present(path);
    }
    if (!info?.isDirectory()) throw new ArtifactError("STORAGE_UNAVAILABLE");
  }
  async function writeError(error:unknown, parent:string, needed:number) {
    const cause = error as NodeJS.ErrnoException | null;
    if (ownerQuotaDirectories && (cause?.code === "EDQUOT" || cause?.errno === -osConstants.errno.EDQUOT)) {
      return new ArtifactError("OWNER_QUOTA_EXCEEDED", {cause:error});
    }
    if (ownerQuotaDirectories && cause?.code === "ENOSPC") {
      // На DEV XFS отказал в создании inode при остатке четырёх блоков проекта.
      // При достаточном запасе у владельца или нехватке места на всём томе причина неоднозначна.
      const [owner, volume] = await Promise.all([parent, published].map(path => statfs(path, {bigint:true}))).catch(() => []);
      if (owner && volume && owner.blocks < volume.blocks && volume.ffree > 0n) {
        const required = BigInt(needed) + 4n * owner.bsize;
        if (owner.bavail * owner.bsize <= required && volume.bavail * volume.bsize > required) {
          return new ArtifactError("OWNER_QUOTA_EXCEEDED", {cause:error});
        }
      }
    }
    return storageError(error);
  }
  async function syncDirectory(path:string){const handle=await open(path,constants.O_RDONLY|constants.O_DIRECTORY);try{await handle.sync();}finally{await handle.close();}}
  async function removeTemp(name:string) {
    const path=join(temporary,temp(name)), parent=dirname(path);
    try{
      await unlink(path).catch(error=>{if(!missing(error))throw error;});
      // The previous attempt may have stopped after unlink but before persisting the directory.
      try{await syncDirectory(parent);}
      catch(error){if(parent===temporary || !missing(error))throw error;await syncDirectory(temporary);}
    }catch(error){throw storageError(error);}
  }
  return {
    /** Читает по одному пакету; abort прерывает ожидание producer и удаляет свой temp. */
    async write(artifactId,source,maxBytes,signal,ownerId){
      const leaf = id(artifactId) + "." + randomUUID() + ".part";
      let name = leaf;
      if (ownerQuotaDirectories) {
        if (!ownerId) throw new ArtifactError("STORAGE_UNAVAILABLE");
        await ensureOwnerDirectory(ownerId,artifactId,signal);
        name = ownerKey(ownerId) + "/" + leaf;
      }
      const path = join(temporary, name);
      let handle:Awaited<ReturnType<typeof open>>|undefined,iterator:AsyncIterator<Uint8Array>|undefined;
      const nextPacket=()=>new Promise<IteratorResult<Uint8Array>>((resolve,reject)=>{
        const onAbort=()=>{signal?.removeEventListener("abort",onAbort);reject(new ArtifactError("STORAGE_UNAVAILABLE"));};
        if(signal?.aborted){onAbort();return;}
        signal?.addEventListener("abort",onAbort,{once:true});
        Promise.resolve().then(()=>iterator!.next()).then(value=>{signal?.removeEventListener("abort",onAbort);resolve(value);},error=>{signal?.removeEventListener("abort",onAbort);reject(error);});
      });
      // AIDEV-NOTE: Снимаем listener после каждого next: один общий race-Promise удерживал бы все пакеты.
      try{
        signal?.throwIfAborted();handle=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL,0o600).catch(async error => {throw await writeError(error,dirname(path),1);});
        const hash=createHash("sha256");let sizeBytes=0;iterator=source[Symbol.asyncIterator]();
        while(true){
          const packet=await nextPacket();if(packet.done)break;
          if(!(packet.value instanceof Uint8Array))throw new ArtifactError("INVALID_ARGUMENT");
          sizeBytes+=packet.value.byteLength;
          if(!Number.isSafeInteger(sizeBytes)||sizeBytes>maxBytes)throw new ArtifactError("PAYLOAD_TOO_LARGE");
          hash.update(packet.value);
          for(let offset=0;offset<packet.value.byteLength;){signal?.throwIfAborted();const length=Math.min(65536,packet.value.byteLength-offset);const {bytesWritten}=await handle.write(packet.value,offset,length).catch(async error => {throw await writeError(error,dirname(path),length);});if(!bytesWritten)throw new ArtifactError("STORAGE_UNAVAILABLE");offset+=bytesWritten;}
        }
        signal?.throwIfAborted();await handle.sync().catch(async error => {throw await writeError(error,dirname(path),1);});await handle.close();handle=undefined;await syncDirectory(dirname(path));
        return {tempName:name,sizeBytes,sha256:hash.digest("hex")};
      }catch(error){
        try{Promise.resolve(iterator?.return?.()).catch(()=>{});}catch{}
        await handle?.close().catch(()=>{});await removeTemp(name).catch(()=>{});throw storageError(error);
      }
    },
    /** Fsync части предшествует checkpoint БД; лишний хвост после сбоя удаляется перед следующим append. */
    async append(name,source,offset,length,signal,owner){
      verifyTemp(name,owner);
      if (ownerQuotaDirectories) await ensureOwnerDirectory(owner.ownerId,owner.artifactId,signal);
      const path = join(temporary,temp(name));
      const handle=await open(path,constants.O_RDWR|constants.O_NOFOLLOW);
      let received=0,validPrefix=false;const hash=createHash("sha256"),iterator=source[Symbol.asyncIterator]();
      const next=()=>new Promise<IteratorResult<Uint8Array>>((resolve,reject)=>{
        const stop=()=>{signal?.removeEventListener("abort",stop);reject(new ArtifactError("STORAGE_UNAVAILABLE"));};
        if(signal?.aborted){stop();return;}signal?.addEventListener("abort",stop,{once:true});
        Promise.resolve().then(()=>iterator.next()).then(value=>{signal?.removeEventListener("abort",stop);resolve(value);},error=>{signal?.removeEventListener("abort",stop);reject(error);});
      });
      try{
        const stat=await handle.stat();
        if(!stat.isFile()||stat.size<offset)throw new ArtifactError("STORAGE_UNAVAILABLE");
        validPrefix=true;await handle.truncate(offset);
        for(;;){
          const item=await next();if(item.done)break;const packet=item.value;
          signal?.throwIfAborted();
          if(!(packet instanceof Uint8Array)||received+packet.byteLength>length)throw new ArtifactError("INVALID_ARGUMENT");
          hash.update(packet);
          for(let cursor=0;cursor<packet.byteLength;){
            const bytes = Math.min(65536,packet.byteLength-cursor);
            const {bytesWritten}=await handle.write(packet,cursor,bytes,offset+received+cursor).catch(async error => {throw await writeError(error,dirname(path),bytes);});
            if(!bytesWritten)throw new ArtifactError("STORAGE_UNAVAILABLE");cursor+=bytesWritten;
          }
          received+=packet.byteLength;
        }
        signal?.throwIfAborted();
        if(received!==length)throw new ArtifactError("INVALID_ARGUMENT");
        await handle.sync().catch(async error => {throw await writeError(error,dirname(path),1);});return hash.digest("hex");
      }catch(error){try{Promise.resolve(iterator.return?.()).catch(()=>{});}catch{}if(validPrefix){await handle.truncate(offset).catch(()=>{});await handle.sync().catch(()=>{});}throw storageError(error);}
      finally{await handle.close();}
    },
    /** Потоковая сверка сохраняет ограниченную память даже для большого оригинала. */
    async inspectTemp(name,prefixBytes){
      const handle=await open(join(temporary,temp(name)),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
      try{
        if(!(await handle.stat()).isFile())throw new ArtifactError("STORAGE_UNAVAILABLE");
        const hash=createHash("sha256"),buffer=Buffer.alloc(65536);let sizeBytes=0;
        while(prefixBytes===undefined || sizeBytes<prefixBytes){
          const count=prefixBytes===undefined?buffer.length:Math.min(buffer.length,prefixBytes-sizeBytes);
          const {bytesRead}=await handle.read(buffer,0,count,null);
          if(!bytesRead)break;
          hash.update(buffer.subarray(0,bytesRead));
          sizeBytes+=bytesRead;
        }
        if(prefixBytes!==undefined && sizeBytes!==prefixBytes)throw new ArtifactError("DELETE_DATA_UNVERIFIED");
        return {sizeBytes,sha256:hash.digest("hex")};
      }finally{await handle.close();}
    },
    /** link публикует полный fsync-нутый inode и никогда не заменяет существующий ID. */
    async publish(artifactId:string,publication:Publication,ownerId:string){
      try{
        verifyTemp(publication.tempName, {artifactId, ownerId});
        const source=join(temporary,temp(publication.tempName));
        await chmod(source,0o640);
        const handle=await open(source,constants.O_RDONLY|constants.O_NOFOLLOW);try{await handle.sync();}finally{await handle.close();}
        // AIDEV-NOTE: Hard link даёт atomic no-replace на том же томе; rename может перезаписать готовый файл.
        await link(source,join(published,id(artifactId)));await syncDirectory(published);await removeTemp(publication.tempName);
      }catch(error){if((error as NodeJS.ErrnoException)?.code==="EEXIST")throw new ArtifactError("CONFLICT");throw storageError(error);}
    },
    /** Сверяет опубликованный размер и SHA-256 потоком, без загрузки файла в память. */
    async inspect(artifactId){
      let handle:Awaited<ReturnType<typeof open>>|undefined;
      try{
        handle=await open(join(published,id(artifactId)),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
        if(!(await handle.stat()).isFile())throw new ArtifactError("STORAGE_UNAVAILABLE");
        const hash=createHash("sha256"),buffer=Buffer.alloc(65536);let sizeBytes=0;
        while(true){const {bytesRead}=await handle.read(buffer,0,buffer.length,null);if(!bytesRead)break;sizeBytes+=bytesRead;hash.update(buffer.subarray(0,bytesRead));}
        return {sizeBytes,sha256:hash.digest("hex")};
      }catch(error){if(missing(error))return undefined;throw storageError(error);}finally{await handle?.close();}
    },
    /** Удаляет только указанный ID; повтор ENOENT безопасен, fsync подтверждает unlink. */
    async remove(artifactId){try{await unlink(join(published,id(artifactId))).catch(error=>{if(!missing(error))throw error;});await syncDirectory(published);}catch(error){throw storageError(error);}},
    verifyTemp,
    async markTempForCollection(name,owner){
      verifyTemp(name,owner);
      // The active upload record still protects this name until its deletion checkpoint commits.
      // Set the timestamp on the verified regular inode, including across a power loss.
      const handle=await open(join(temporary,temp(name)),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
        .catch(error=>{if(!missing(error))throw error;});
      if(!handle)return;
      try{
        const info=await handle.stat();
        if(!info.isFile())throw new ArtifactError("DELETE_DATA_UNVERIFIED");
        await handle.utimes(info.atime,0);
        await handle.sync();
      }finally{await handle.close();}
    },
    removeTemp,
    /** Перебирает temp последовательно; чужие имена и символические ссылки пропускает. */
    async *staleTemps(cutoffMs){
      try{
        async function* scan(parent: string, prefix: string): AsyncGenerator<{artifactId:string;tempName:string}> {
          for await (const entry of await opendir(parent)) {
            const path = join(parent, entry.name);
            if (!prefix && entry.isDirectory() && ownerKeyPattern.test(entry.name)) {
              yield* scan(path, entry.name + "/");
              continue;
            }
            const match = tempPattern.exec(entry.name);
            if (!match || !entry.isFile() || !idPattern.test(match[1]) || !idPattern.test(match[2])) continue;
            const info = await lstat(path).catch(error => { if (!missing(error)) throw error; });
            if (info && info.mtimeMs <= cutoffMs) yield {artifactId:match[1],tempName:prefix + entry.name};
          }
        }
        yield* scan(temporary, "");
      }catch(error){throw storageError(error);}
    }
  };
}
