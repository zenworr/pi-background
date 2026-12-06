import { Worker } from "node:worker_threads";
// Walk incrementally: reject before copying an arbitrarily large result into a worker.
export function bounded(value, max = 1048576, nodes = 16384) {
  let remaining = max;
  function visit(v, d) {
    if (--nodes < 0 || d > 32 || remaining < 0)
      throw Error("capacity: query a smaller page");
    if (typeof v === "string") {
      if (v.length > remaining) throw Error("capacity: string too large");
      remaining -= Buffer.byteLength(v);
    } else if (Array.isArray(v)) {
      if (v.length > nodes) throw Error("capacity: query a smaller page");
      for (const item of v) visit(item, d + 1);
    } else if (v && typeof v === "object") {
      const proto = Object.getPrototypeOf(v);
      if (proto !== null && proto !== Object.prototype)
        throw Error("invalid: expected plain JSON data");
      for (const k in v)
        if (Object.hasOwn(v, k)) {
          visit(k, d + 1);
          visit(v[k], d + 1);
        }
    } else if (v === null || typeof v === "boolean" || typeof v === "number")
      remaining -= 8;
    else throw Error("invalid: expected JSON data");
    if (remaining < 0) throw Error("capacity: query a smaller page");
  }
  visit(value, 0);
  return value;
}
export function sampleValue(r) {
  if (r.structuredContent !== undefined) return bounded(r.structuredContent);
  if (r.content.length > 16384)
    throw Error("capacity: too many content blocks");
  const parts = [];
  let size = 0;
  for (const b of r.content) {
    if (b.type !== "text") continue;
    if (
      parts.length >= 16384 ||
      b.text.length > 1048576 ||
      (size += Buffer.byteLength(b.text) + 1) > 1048576
    )
      throw Error("capacity: query a smaller page");
    parts.push(b.text);
  }
  return parts.join("\n");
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
