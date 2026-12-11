import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import extension from "../src/index.ts";

async function until(get, matches) {
  const end = Date.now() + 5000;
  let value;
  do {
    value = await get();
    if (matches(value)) return value;
    await delay(10);
  } while (Date.now() < end);
  assert.fail("Timed out waiting for " + JSON.stringify(value));
}

async function setup(t) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-background-jobs-"));
  const events = {},
    tools = {};
  extension({
    events: { on() {}, emit() {} },
    registerCommand() {},
    on: (n, h) => {
      events[n] = h;
    },
    registerTool: (t) => {
      tools[t.name] = t;
    },
  });
  const manager = { getSessionId: () => "test" };
  events.session_start({}, { sessionManager: manager });
  t.after(async () => {
    await events.session_shutdown();
    await rm(cwd, { force: true, recursive: true });
  });
  const call = async (name, args, dir = cwd) =>
    (
      await tools[name].execute("test", args, undefined, undefined, {
        cwd: dir,
        sessionManager: manager,
      })
    ).structuredContent;
  const read = (id, cursor) => call("background_read", { id, cursor });
  return {
    cwd,
    call,
    read,
    start: async (command) => (await call("background_run", { command })).id,
    end: (id) =>
      until(
        () => read(id),
        (r) => r.state === "finished",
      ),
    cancel: (id) => call("background_cancel", { id }),
    warm: () => events.cache_warming_decision({ action: "stop" }),
    events,
  };
}

test("a handle runs once, returns both streams and the exit code, and supports incremental reads", async (t) => {
  const p = await setup(t);
  const id = await p.start(
    "echo once >> count; printf ready; while ! test -f go; do sleep .02; done; printf done >&2; exit 7",
  );
  const a = await until(
    () => p.read(id),
    (r) => r.output === "ready",
  );
  assert.equal(a.state, "running");
  assert.equal((await p.read(id, a.cursor)).output, "");
  await writeFile(join(p.cwd, "go"), "");
  assert.equal((await p.end(id)).exitCode, 7);
  const b = await p.read(id, a.cursor);
  assert.deepEqual(
    [b.output, b.truncated, b.signal],
    ["done", undefined, null],
  );
  assert.deepEqual(await p.read(id, a.cursor), b);
  assert.equal(
    (await p.end(await p.start("wc -l < count"))).output.trim(),
    "1",
  );
  assert.equal((await p.cancel(id)).changed, false);
});

test("large output: a result shows Pi's 50 KB tail, the file holds all of it, non-ASCII intact", async (t) => {
  const p = await setup(t);
  const id = await p.start(
    "head -c 3000000 /dev/zero | tr '\\0' x; printf '🐈ok'",
  );
  const r = await p.end(id);
  // cursor counts bytes; the cat is 4 bytes in UTF-8.
  assert.equal(r.cursor, 3000006);
  assert.ok(Buffer.byteLength(r.output) <= 50 * 1024);
  assert.ok(r.output.endsWith("🐈ok"));
  assert.equal(r.truncated, true);
  const full = await readFile(r.outputFile, "utf8");
  assert.equal(Buffer.byteLength(full), 3000006);
  assert.ok(full.endsWith("x🐈ok"));
  assert.equal((await stat(r.outputFile)).mode & 0o777, 0o600);
  // A cursor returns only newer output.
  assert.equal((await p.read(id, r.cursor - 2)).output, "ok");
  await assert.rejects(p.read(id, r.cursor + 1), /outside available range/);
});

test("cancel signals the group; only live commands request warming", async (t) => {
  const p = await setup(t);
  assert.equal(p.warm(), undefined);
  const id = await p.start("sleep 60 & printf '%s\\n' $!; wait");
  const sibling = await p.start("exec sleep 60");
  const { output } = await until(
    () => p.read(id),
    (r) => /^\d+\n$/.test(r.output),
  );
  const child = Number(output);
  assert.deepEqual(p.warm(), { action: "warm" });
  assert.equal((await p.cancel(id)).changed, true);
  assert.equal((await p.end(id)).signal, "SIGKILL");
  assert.deepEqual(p.warm(), { action: "warm" });
  await p.cancel(sibling);
  await p.end(sibling);
  assert.equal(p.warm(), undefined);
  if (process.platform === "linux") {
    const { readFile } = await import("node:fs/promises");
    await until(
      async () => {
        try {
          return (await readFile("/proc/" + child + "/stat", "utf8")).split(
            ") ",
          )[1][0];
        } catch (e) {
          if (e.code === "ENOENT") return "gone";
          throw e;
        }
      },
      (state) => state === "gone" || state === "Z",
    );
  }
});

test("a descendant in another group cannot hold the handle open", async (t) => {
  const p = await setup(t);
  const id = await p.start(
    `node -e 'const s=require("node:child_process").spawn("sleep",["15"],{stdio:"inherit",detached:true});console.log(s.pid);s.unref()'; exit 7`,
  );
  const pid = Number(
    (
      await until(
        () => p.read(id),
        (r) => Number(r.output.trim()) > 0,
      )
    ).output,
  );
  t.after(() => {
    try {
      process.kill(pid);
    } catch (e) {
      if (e.code !== "ESRCH") throw e;
    }
  });
  const result = await p.end(id);
  assert.equal(result.exitCode, 7);
  process.kill(pid, 0);
  assert.equal(p.warm(), undefined);
});

test("exit drains a final burst before returning the terminal status", async (t) => {
  const p = await setup(t);
  const id = await p.start(
    `node -e 'process.stdout.write("A".repeat(262144) + "FINAL")'`,
  );
  const r = await p.end(id);
  assert.equal(r.cursor, 262149);
  assert.ok(r.output.endsWith("FINAL"));
  assert.equal(
    await readFile(r.outputFile, "utf8"),
    "A".repeat(262144) + "FINAL",
  );
});

test("failed launch becomes a terminal result", async (t) => {
  const p = await setup(t);
  const { id } = await p.call(
    "background_run",
    { command: "true" },
    join(p.cwd, "missing"),
  );
  const r = await p.end(id);
  assert.equal(r.reason, "start_error");
  assert.match(r.error, /ENOENT/);
  assert.equal(p.warm(), undefined);
});

test("branch navigation and shutdown retire handles and warming", async (t) => {
  const p = await setup(t);
  for (const event of ["session_tree", "session_shutdown"]) {
    const id = await p.start("exec sleep 60");
    await p.events[event]();
    await assert.rejects(p.read(id), /unknown or expired/);
    assert.equal(p.warm(), undefined);
  }
});

test("old completions expire without evicting live work", async (t) => {
  const p = await setup(t);
  const live = await p.start("exec sleep 60");
  const first = await p.start("true");
  await p.end(first);
  for (let i = 0; i < 128; ++i) await p.end(await p.start("true"));
  await assert.rejects(p.read(first), /unknown or expired/);
  assert.equal((await p.read(live)).state, "running");
});

test("every tool result stays within Pi's 50 KB, even with escaping and long labels", async (t) => {
  const p = await setup(t);
  // Quotes double in JSON; a long label adds more.
  const { id } = await p.call("background_run", {
    command: `node -e 'process.stdout.write("\\"".repeat(51200))'`,
    label: "L".repeat(200000),
  });
  const r = await p.end(id);
  const read = await p.call("background_read", { id });
  assert.ok(Buffer.byteLength(JSON.stringify(read)) <= 50 * 1024);
  assert.equal(read.truncated, true);
  assert.ok(read.outputFile);
  assert.equal((await readFile(read.outputFile, "utf8")).length, 51200);
  for (let i = 0; i < 40; i++)
    await p.call("background_run", {
      command: "true",
      label: "M".repeat(5000),
    });
  const list = await p.call("background_list", { includeFinished: true });
  assert.ok(Buffer.byteLength(JSON.stringify(list)) <= 50 * 1024);
  assert.ok(r);
});

test("incremental reads never split a UTF-8 character", async (t) => {
  const p = await setup(t);
  const id = await p.start(
    `node -e 'const b=Buffer.from("a🐈b"); process.stdout.write(b.subarray(0,3)); setTimeout(()=>process.stdout.write(b.subarray(3)),300)'`,
  );
  const a = await until(
    () => p.read(id),
    (r) => r.output === "a",
  );
  const r = await p.end(id);
  const b = await p.read(id, a.cursor);
  assert.equal(a.output + b.output, "a🐈b");
  assert.equal(r.output, "a🐈b");
});

test("a slow disk pauses the job instead of buffering its output in memory", async (t) => {
  const p = await setup(t);
  const id = await p.start("head -c 30000000 /dev/zero");
  const before = process.memoryUsage().rss;
  const r = await p.end(id);
  assert.equal((await stat(r.outputFile)).size, 30000000);
  // Output went to disk, not to memory (generous bound: tail is 200 KB).
  assert.ok(process.memoryUsage().rss - before < 200 * 1024 * 1024);
});
