// ABOUTME: Запрашивает каталог служебной загрузки у оператора тома, если он ещё не был подготовлен.
// ABOUTME: Передаёт только сохранённый Artifacts ownerId и UUID ожидающего файла.
import {connect} from "node:net";
import {join} from "node:path";
import {ArtifactError} from "./errors.js";

export function admitStorageOwner(root:string, ownerId:string, artifactId:string, signal:AbortSignal):Promise<void> {
  return new Promise((resolve,reject) => {
    if (signal.aborted) { reject(new ArtifactError("STORAGE_UNAVAILABLE")); return; }
    const socket = connect({path:join(root, ".owner-admission"), signal});
    let reply = "";
    socket.setEncoding("ascii");
    socket.once("connect", () => socket.end(JSON.stringify({ownerId,artifactId}) + "\n"));
    socket.on("data", (chunk:string) => {
      reply += chunk;
      if (reply.length > "UNAVAILABLE\n".length) socket.destroy();
    });
    socket.once("error", () => reject(new ArtifactError("STORAGE_UNAVAILABLE")));
    socket.once("close", hadError => {
      if (!hadError && reply === "OK\n") resolve();
      else reject(new ArtifactError("STORAGE_UNAVAILABLE"));
    });
  });
}
