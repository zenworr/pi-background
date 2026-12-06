import { randomUUID } from "node:crypto";
import { CHANGED, REQUEST } from "./status.mjs";
import { delivery, clip } from "./notices.mjs";
import { readOutput } from "./output.mjs";
const metadata = (x) => ({
  id: x.id,
  kind: x.kind,
  state: x.state,
  startedAt: x.startedAt,
  ...(x.endedAt !== undefined ? { endedAt: x.endedAt } : {}),
  ...(x.kind === "watch"
    ? { noticeState: x.state, ...(x.outcome ? { outcome: x.outcome } : {}) }
    : {}),
  ...(x.jobId ? { linkedJobId: x.jobId } : {}),
});
const live = (x) =>
  x.kind === "job"
    ? x.state !== "finished"
    : ["waiting", "ready"].includes(x.state);
const fail = (s) => {
  throw Error(s);
};
export function controller(pi) {
  let records = new Map(),
    sessionId,
    ctx,
    generation = randomUUID(),
    revision = 0,
    dirty = false,
    scheduled = false,
    cache,
    samples = 0,
    projectors = 0,
    physicalJobs = 0,
    uncertain = false,
    warming = 0;
  let scheduledChecks = [],
    queuedProjects = [],
    closing = false;
  const jobs = new Set();
  const all = () => [...records.values()];
  const active = (k) => all().filter((x) => x.kind === k && live(x));
  const ready = () =>
    all()
      .filter((x) => x.state === "ready")
      .sort((a, b) => a.sequence - b.sequence);
  let sequence = 0;
  function snapshot() {
    if (cache && !dirty) return cache;
    const js = active("job"),
      ws = active("watch"),
      pendingCleanup = Math.max(0, physicalJobs - js.length);
    const counts = Object.freeze({
      runningJobs: js.length,
      waitingWatches: ws.filter((w) => w.state === "waiting").length,
      readyNotices:
        ws.filter((w) => w.state === "ready").length +
        Number(notices.pending()),
      inFlightSamples: samples,
      pendingCleanup,
    });
    dirty = false;
    return (cache = Object.freeze({
      version: 1,
      sessionId,
      generation,
      revision,
      counts,
      quiescence:
        uncertain || closing
          ? "unknown"
          : Object.values(counts).some(Boolean)
            ? "busy"
            : "idle",
      items: Object.freeze(
        [...js, ...ws].map((x) => Object.freeze(metadata(x))),
      ),
    }));
  }
  function changed() {
    dirty = true;
    if (!scheduled) {
      revision++;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (ctx) {
          try {
            pi.events.emit(CHANGED, snapshot());
          } catch {
            ctx = undefined;
            void reset(true);
          }
        }
      });
    }
  }
  pi.events.on(REQUEST, (r) => {
    if (ctx && r?.sessionId === sessionId && typeof r.respond === "function")
      r.respond(snapshot());
  });
  const get = (id) =>
    records.get(id) ?? fail("unknown_handle: unknown or expired handle");
  function add(kind, label) {
    const x = {
      kind,
      id: kind + "_" + randomUUID(),
      label,
      state: kind === "job" ? "starting" : "waiting",
      startedAt: Date.now(),
    };
    records.set(x.id, x);
    warming++;
    changed();
    return x;
  }
  function prune(kind) {
    const done = all()
      .filter((x) => x.kind === kind && !live(x))
      .sort((a, b) => a.endedAt - b.endedAt);
    for (const x of done.slice(0, Math.max(0, done.length - 32)))
      records.delete(x.id);
  }
  function take(w) {
    if (w.jobId && records.has(w.jobId))
      records.get(w.jobId).wasSubmitted = true;
    w.state = "submitted";
    w.endedAt = Date.now();
    prune("watch");
    changed();
  }
  const notices = delivery(pi, () => ctx, ready, take, changed);
  function stopWait(w) {
    clearTimeout(w.timer);
    clearTimeout(w.deadline);
    w.ctrl?.abort();
    scheduledChecks = scheduledChecks.filter((f) => f.w !== w);
    w.params = undefined;
    w.toolCtx = undefined;
  }
  function finish(w, outcome, evidence) {
    if (records.get(w?.id) !== w || !w || w.state !== "waiting") return;
    warming--;
    w.state = "ready";
    w.sequence = ++sequence;
    w.outcome = outcome;
    w.evidence = clip(evidence ?? "", 8192);
    stopWait(w);
    changed();
    notices.notify();
  }
  function finishLink(w, j) {
    const output = readOutput(j).output;
    finish(
      w,
      j.reason,
      JSON.stringify({
        jobId: j.id,
        exitCode: j.exitCode,
        signal: j.signal,
        reason: j.reason,
        output: output.slice(-1536),
        outputIncomplete: j.incomplete,
      }),
    );
  }
  function link(j, p) {
    if (j.link) {
      const w = records.get(j.link);
      if (!w && j.wasSubmitted)
        fail("unknown_handle: previous completion watch expired");
      if (w && w.state !== "cancelled") return w;
    }
    if (active("watch").length >= 64) fail("capacity: too many watches");
    const w = add("watch", p.label);
    w.jobId = j.id;
    w.source = "job";
    j.link = w.id;
    if (j.state === "finished") finishLink(w, j);
    else deadline(w, p.timeoutSeconds);
    return w;
  }
  function deadline(w, s) {
    if (s)
      w.deadline = setTimeout(() => finish(w, "timeout"), s * 1000).unref();
  }
  function drain() {
    while (samples < 4 && scheduledChecks.length) {
      const f = scheduledChecks.shift();
      samples++;
      dirty = true; // Fresh requests see physical occupancy; do not repaint a waiting watch.
      void f().finally(() => {
        samples--;
        dirty = true;
        if (!warming && !samples) changed();
        drain();
      });
    }
  }
  function projectSlot(fn) {
    return new Promise((ok, no) => {
      const go = () => {
        projectors++;
        Promise.resolve()
          .then(fn)
          .then(ok, no)
          .finally(() => {
            projectors--;
            queuedProjects.shift()?.();
          });
      };
      if (projectors >= 2) queuedProjects.push(go);
      else go();
    });
  }
  async function sample(w) {
    if (w.state !== "waiting" || !w.params) return;
    const { args, filter } = w.params,
      signal = w.ctrl.signal;
    try {
      const { result, isError } = await w.toolCtx.executeTool(w.source, args, {
        signal,
      });
      if (signal.aborted) return;
      if (isError)
        return finish(w, "tool_error", "Source tool returned an error");
      const { sampleValue, project } = await import("./sample.mjs");
      signal.throwIfAborted();
      const value = sampleValue(result);
      const hit = await projectSlot(() => project(filter, value, signal));
      if (signal.aborted) return;
      if (hit) finish(w, "match", hit);
      else queue(w, w.interval * 1000);
    } catch (e) {
      if (!signal.aborted)
        finish(w, "check_error", String(e.message).slice(0, 256));
    }
  }
  function queue(w, ms) {
    w.timer = setTimeout(() => {
      if (w.state === "waiting") {
        scheduledChecks.push(Object.assign(() => sample(w), { w }));
        drain();
      }
    }, ms).unref();
  }
  function assertOwner(c) {
    if (closing || !ctx || c.sessionManager.getSessionId() !== sessionId)
      fail("unavailable: inactive session");
  }
  async function start(p, c, signal) {
    const gen = generation;
    const { run } = await import("./run.mjs");
    signal?.throwIfAborted();
    assertOwner(c);
    if (gen !== generation) fail("unavailable: session changed");
    if (
      process.platform === "win32" ||
      Buffer.byteLength(p.command) > 65536 ||
      !p.command.trim()
    )
      fail("invalid: requires POSIX and a command of at most 64 KiB");
    if (physicalJobs >= 64 || (p.wakeOnExit && active("watch").length >= 64))
      fail("capacity: background limit");
    const j = add("job", p.label);
    Object.assign(j, { tail: "", end: 0, incomplete: false });
    const w = p.wakeOnExit ? link(j, {}) : null;
    physicalJobs++;
    jobs.add(j);
    j.done = new Promise((resolve) => {
      j.resolve = resolve;
    });
    function done() {
      physicalJobs--;
      jobs.delete(j);
      j.resolve();
      if (j.reason === "cleanup_error") uncertain = true;
      if (records.has(j.id)) {
        warming--;
        const watch = records.get(j.link);
        if (watch) finishLink(watch, j);
        prune("job");
      }
      changed();
    }
    try {
      run(j, p.command, c.cwd, p.timeoutSeconds, changed, done);
    } catch (e) {
      Object.assign(j, {
        state: "finished",
        reason: "start_error",
        error: e.code ?? "spawn failed",
        endedAt: Date.now(),
      });
      done();
    }
    return { id: j.id, ...(w ? { watchId: w.id } : {}) };
  }
  async function watch(p, c, signal) {
    assertOwner(c);
    if (p.jobId) {
      const j = get(p.jobId);
      if (j.kind !== "job") fail("invalid: expected job");
      return { id: link(j, p).id };
    }
    const gen = generation;
    const { bounded } = await import("./sample.mjs");
    signal?.throwIfAborted();
    assertOwner(c);
    if (gen !== generation) fail("unavailable: session changed");
    if (Buffer.byteLength(p.filter) > 4096) fail("capacity: filter too large");
    bounded(p.args, 32768, 4096);
    const names = c.tools.map((t) => t.name);
    const alias = (n) => n.replace(/^[0-9]|[^a-zA-Z0-9_$]/gu, "_");
    let matches = names.includes(p.tool)
      ? [p.tool]
      : names.filter((n) => alias(n) === p.tool);
    if (matches.length !== 1 || matches[0] === "background_watch")
      fail("invalid: ambiguous, recursive or unavailable source");
    if (active("watch").length >= 64) fail("capacity: too many watches");
    const w = add("watch", p.label);
    Object.assign(w, {
      source: matches[0],
      params: p,
      interval: p.intervalSeconds ?? 60,
      ctrl: new AbortController(),
      toolCtx: c,
    });
    deadline(w, p.timeoutSeconds);
    queue(w, 0);
    return { id: w.id };
  }
  function read(p) {
    const x = get(p.id),
      base = { ...metadata(x), label: x.label };
    if (x.kind === "job")
      return {
        ...base,
        ...readOutput(x, p.cursor),
        exitCode: x.exitCode ?? null,
        signal: x.signal ?? null,
        reason: x.reason,
        error: x.error,
        durationMs: (x.endedAt ?? Date.now()) - x.startedAt,
      };
    if (p.cursor !== undefined) fail("invalid: cursor only applies to jobs");
    return {
      ...base,
      source: x.source,
      noticeState: x.state,
      outcome: x.outcome,
      evidence: x.evidence,
    };
  }
  function cancel(p) {
    const x = get(p.id);
    let did = false;
    if (x.kind === "watch" && live(x) && !x.proposed) {
      if (x.state === "waiting") warming--;
      stopWait(x);
      x.state = "cancelled";
      x.endedAt = Date.now();
      did = true;
      prune("watch");
    } else if (x.kind === "job" && x.state !== "finished") {
      did = !!x.stop?.("cancelled");
      if (records.has(x.link)) did = cancel({ id: x.link }).changed || did;
    }
    changed();
    return { id: x.id, kind: x.kind, changed: did, state: x.state };
  }
  async function reset(shutdown) {
    closing = true;
    generation = randomUUID();
    notices.reset();
    for (const x of records.values()) if (x.kind === "watch") stopWait(x);
    records.clear();
    warming = 0;
    const work = [...jobs];
    for (const j of work) j.stop?.("cancelled");
    changed();
    if (work.length) {
      let timer;
      await Promise.race([
        Promise.all(work.map((j) => j.done)),
        new Promise((r) => (timer = setTimeout(r, 1500))),
      ]);
      clearTimeout(timer);
    }
    closing = shutdown;
    dirty = true;
    if (ctx) pi.events.emit(CHANGED, snapshot());
    if (shutdown) ctx = undefined;
  }
  pi.on("session_start", (_, c) => {
    ctx = c;
    sessionId = c.sessionManager.getSessionId();
    closing = false;
    changed();
  });
  pi.on("session_tree", () => reset(false));
  pi.on("session_shutdown", () => reset(true));
  pi.on("cache_warming_decision", () =>
    warming > 0 ? { action: "warm" } : undefined,
  );
  return {
    start,
    watch,
    read,
    cancel,
    snapshot,
    list: ({ kind, includeFinished }) => ({
      ...(uncertain
        ? {
            warning:
              "Process group cleanup could not be confirmed; inspect the host before a manual reload.",
          }
        : {}),
      items: all()
        .filter(
          (x) => (!kind || x.kind === kind) && (includeFinished || live(x)),
        )
        .map((x) => ({ ...metadata(x), label: x.label })),
    }),
  };
}
