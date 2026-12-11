import { mkdtempSync, createWriteStream, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
// Full job output and large evidence, as files the agent can read or search with its normal tools (like Pi's
// own "Full output: <path>"). One private directory per session runtime; removed with the session's work.
// `open` exists for tests: a stream on /dev/full fails every write with ENOSPC, exactly like a full disk.
export function outputFiles({ open = createWriteStream } = {}) {
  let dir;
  const base = () => {
    if (!dir) dir = mkdtempSync(join(tmpdir(), "pi-background-"));
    return dir;
  };
  const path = (id, ext) =>
    join(base(), `${id}-${randomBytes(4).toString("hex")}${ext}`);
  return {
    // A stream for a job's output. Failures are recorded, never thrown: the job keeps running.
    stream(x) {
      let s;
      try {
        x.file = path(x.id, ".log");
        s = open(x.file, { mode: 0o600, flags: "wx" });
      } catch (e) {
        x.file = undefined;
        x.fileError = e.message;
        return { write: () => true, onDrain() {}, close: async () => {} };
      }
      // On failure stop logging but keep the job running: wake anything waiting for "drain", which a failed
      // stream never emits, and drop the partial file (it would pass for the full output).
      const waiting = [];
      s.on("error", (e) => {
        const partial = x.file;
        x.fileError = e.message;
        x.file = undefined;
        for (const f of waiting.splice(0)) f();
        if (partial) rmSync(partial, { force: true });
      });
      const closed = new Promise((r) => s.once("close", r));
      return {
        // Returns false when the file is behind; the caller pauses the job's pipes until "drain".
        write: (chunk) => (!x.fileError && s.writable ? s.write(chunk) : true),
        onDrain: (f) => {
          if (x.fileError || s.destroyed) return f();
          waiting.push(f);
          s.once("drain", () => {
            const i = waiting.indexOf(f);
            if (i >= 0) waiting.splice(i, 1)[0]();
          });
        },
        close: async () => {
          if (!s.destroyed) s.end();
          await closed;
        },
      };
    },
    // Save text to a file and record its path on x (for evidence larger than one result).
    save(x, text) {
      try {
        x.file = path(
          x.id,
          text.trimStart().startsWith("{") ? ".json" : ".txt",
        );
        writeFileSync(x.file, text, { mode: 0o600, flag: "wx" });
      } catch (e) {
        x.file = undefined;
        x.fileError = e.message;
      }
    },
    remove(file) {
      if (file) rmSync(file, { force: true });
    },
    clear() {
      if (dir) rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    },
  };
}
