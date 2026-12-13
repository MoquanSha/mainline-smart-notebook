import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export async function withUpdateLock(work) {
  const id = createHash("sha256").update(fileURLToPath(import.meta.url).toLowerCase()).digest("hex").slice(0, 24);
  const name = "mainline-build-" + id;
  const address = process.platform === "win32" ? "\\\\.\\pipe\\" + name : path.join(tmpdir(), name + ".sock");
  const lock = createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => {
    lock.once("error", error => reject(error.code === "EADDRINUSE" ? new Error("正在更新主线笔记，请等待当前更新完成") : error));
    lock.listen(address, resolve);
  });
  try { return await work(); }
  finally { await new Promise(resolve => lock.close(resolve)); }
}
