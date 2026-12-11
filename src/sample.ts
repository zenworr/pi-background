import { Worker } from "node:worker_threads";
// Tool results go to jq as JSON. No size limits: a result Pi can hold can be watched.
export function sampleValue(r) {
  if (r.structuredContent !== undefined) return r.structuredContent;
  return r.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}
export function project(filter, value, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./project.mjs", import.meta.url), {
      workerData: { filter, value },
      execArgv: [],
    });
    const abort = () => worker.postMessage(null);
    signal.addEventListener("abort", abort, { once: true });
    let reply, err;
    worker.on("message", (m) => {
      reply = m;
    });
    worker.once("error", (e) => {
      err = e;
    });
    worker.once("exit", () => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted || err || !reply || reply.error)
        reject(Error(reply?.error ?? "projection interrupted"));
      else resolve(reply.hit);
    });
  });
}
