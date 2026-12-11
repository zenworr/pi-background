import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { CHANGED, REQUEST } from "./status.mjs";
import { delivery, clip } from "./notices.ts";
import { readOutput, headOf, fileFields, DEFAULT_MAX_BYTES } from "./output.ts";
import { outputFiles } from "./files.ts";
import { settings, reload as reloadSettings } from "./settings.ts";
import { later, cancel as cancelTimer } from "./timer.ts";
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
  // Prevent a manager inspection (including nested tool composition) from managing its own scheduler. Other parent calls remain independent.
  const inspection = new AsyncLocalStorage();
  function externalControl() {
    if (inspection.getStore()) fail("invalid: recursive background control");
  }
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
  const files = outputFiles();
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
      readyNotices: ws.filter((w) => w.state === "ready").length,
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
      // An outstanding compaction or activation is work even when it holds no ready notice itself.
      quiescence:
        uncertain || closing
          ? "unknown"
          : Object.values(counts).some(Boolean) || notices.pending()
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
    // Finished records (and their output files) stay readable for a while.
    const done = all()
      .filter((x) => x.kind === kind && !live(x))
      .sort((a, b) => a.endedAt - b.endedAt);
    const keep = kind === "watch" ? 1024 : 128;
    for (const x of done.slice(0, Math.max(0, done.length - keep))) {
      records.delete(x.id);
      // A job's output file stays while its job or any watch record still names it; it goes with the last one.
      files.remove(x.kind === "watch" ? x.file : undefined);
      const jobFile = x.kind === "job" ? x.file : x.jobFile;
      const jobId = x.kind === "job" ? x.id : x.jobId;
      if (
        jobFile &&
        !records.has(jobId) &&
        !all().some((w) => w.jobId === jobId)
      )
        files.remove(jobFile);
    }
  }
  function take(w) {
    if (w.jobId && records.has(w.jobId))
      // Remember only delivered answers; a watch that gave up leaves the job open to a new watch.
      records.get(w.jobId).answered ||= !w.unanswered;
    w.state = "submitted";
    w.endedAt = Date.now();
    prune("watch");
    changed();
  }
  const notices = delivery(
    pi,
    () => ctx,
    ready,
    take,
    changed,
    () => all().filter((x) => live(x) && x.state !== "ready"),
    settings,
  );
  function stopWait(w) {
    cancelTimer(w.timer);
    cancelTimer(w.deadline);
    w.ctrl?.abort();
    scheduledChecks = scheduledChecks.filter((f) => f.w !== w);
    w.params = undefined;
    w.toolCtx = undefined;
    w.manager = undefined;
  }
  function finish(w, outcome, evidence) {
    if (records.get(w?.id) !== w || !w || w.state !== "waiting") return;
    warming--;
    w.state = "ready";
    w.sequence = ++sequence;
    w.outcome = outcome;
    w.evidence = evidence ?? "";
    // Evidence larger than one result (by bytes or lines) also goes to a file, so the agent can read or
    // search all of it.
    // Measured escaped, as the result carries it: quotes and backslashes can double the size.
    if (
      headOf(w.evidence).truncated ||
      Buffer.byteLength(JSON.stringify(w.evidence)) > DEFAULT_MAX_BYTES - 4096
    )
      files.save(w, w.evidence);
    stopWait(w);
    changed();
    notices.notify();
  }
  function finishLink(w, j) {
    const latest = readOutput(j);
    w.jobFile = j.file;
    if (w.state !== "waiting") return;
    const evidence = JSON.stringify({
      jobId: j.id,
      exitCode: j.exitCode,
      signal: j.signal,
      reason: j.reason,
      output: latest.output,
      ...(latest.truncated ? { truncated: true } : {}),
      ...fileFields(j, "output"),
      outputIncomplete: j.incomplete,
    });
    if (w.manager) {
      w.manager.evidence = evidence;
      queue(w, 0);
    } else finish(w, j.reason, evidence);
  }
  function link(j, p, managed) {
    if (j.link) {
      const w = records.get(j.link);
      if (!w && j.answered)
        fail("unknown_handle: previous completion watch expired");
      // A watch that gave up without the job's answer (blocked, watch deadline) can be replaced once its wake
      // was delivered; that is the recovery the blocked wake suggests. A job's own timeout is its answer. Other
      // watches are reused, which keeps retries idempotent and keeps cancel(job) reaching the live link.
      const replaceable = w?.unanswered && w.state === "submitted";
      if (w && w.state !== "cancelled" && !replaceable) {
        if ((w.intent ?? "") !== (p.intent ?? ""))
          fail("conflict: job already has a different completion watch");
        return w;
      }
    }
    const w = add("watch", p.label);
    w.jobId = j.id;
    // Set now, not at exit: a cancelled or replaced watch still has to keep the job's file alive.
    w.jobFile = j.file;
    w.source = "job";
    if (managed) Object.assign(w, managed);
    j.link = w.id;
    deadline(w, p.timeoutSeconds);
    if (j.state === "finished") finishLink(w, j);
    return w;
  }
  function deadline(w, s) {
    if (s)
      w.deadline = later(() => {
        if (w.state === "waiting") w.unanswered = true;
        if (w.manager) quiet(w, "blocked", "Watch deadline reached");
        else finish(w, "timeout");
      }, s * 1000);
  }
  function drain() {
    while (samples < 16 && scheduledChecks.length) {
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
      if (projectors >= 8) queuedProjects.push(go);
      else go();
    });
  }
  // A blocked watch ends, so hand the creator everything needed to continue: why it stopped, what it was for,
  // and the manager's last note and probe. The creator can then recreate it, switch to a model-free watch, or ask.
  function blocked(w, reason) {
    w.unanswered = true;
    const m = w.manager;
    const text = (v) =>
      v === undefined
        ? undefined
        : typeof v === "string"
          ? v
          : JSON.stringify(v);
    const evidence = JSON.stringify({
      reason: text(reason) ?? "",
      intent: w.intent,
      lastNote: m?.note,
      lastProbe: m?.probe
        ? { tool: m.probe.tool, args: m.probe.args, filter: m.probe.filter }
        : undefined,
      jobId: w.jobId,
    });
    return finish(w, "blocked", evidence);
  }
  function quiet(w, outcome, evidence) {
    if (outcome === "blocked") return blocked(w, evidence);
    warming--;
    w.state = outcome;
    w.outcome = outcome;
    w.evidence = evidence;
    w.endedAt = Date.now();
    stopWait(w);
    prune("watch");
    changed();
  }
  async function manage(w) {
    const m = w.manager,
      signal = w.ctrl.signal;
    // Report the stall even if a nested tool ignores abort. Its physical slot stays occupied until it returns.
    // Only a hung provider or tool trips this; a working evaluation finishes far sooner.
    const guard = setTimeout(
      () => blocked(w, "Manager evaluation timed out after 30 minutes"),
      30 * 60 * 1000,
    ).unref();
    try {
      const { evaluate } = await import("./manager.ts");
      signal.throwIfAborted();
      const d = await inspection.run(true, () =>
        evaluate({
          c: w.toolCtx,
          selected: m.selected,
          intent: w.intent,
          evidence: m.evidence,
          note: m.note,
          signal,
          usage: (r) => {
            if (!signal.aborted)
              pi.appendUsage?.({
                kind: "background_manager",
                provider: r.provider,
                model: r.model,
                usage: r.usage,
              });
          },
        }),
      );
      if (signal.aborted) return;
      if (d.action === "wake") return finish(w, "escalated", d.note);
      if (d.action !== "rearm")
        return quiet(w, d.action === "finish" ? "finished" : "blocked", d.note);
      m.note = d.note;
      m.evidence = undefined;
      if (d.tool) {
        w.params = { args: d.args, filter: d.filter };
        w.probe = d.tool;
        m.probe = { tool: d.tool, args: d.args, filter: d.filter };
      } else m.probe = undefined;
      queue(w, (d.afterSeconds ?? w.interval) * 1000);
    } catch (e) {
      if (!signal.aborted)
        quiet(
          w,
          "blocked",
          `Manager evaluation failed: ${String(e?.message || e)}`,
        );
    } finally {
      clearTimeout(guard);
    }
  }
  async function sample(w) {
    if (w.state !== "waiting") return;
    if (w.manager && !w.params) return manage(w);
    if (!w.params) return;
    const { args, filter } = w.params,
      signal = w.ctrl.signal;
    try {
      const inspect = () =>
        w.toolCtx.executeTool(w.probe ?? w.source, args, {
          signal,
        });
      const { result, isError } = await (w.manager
        ? inspection.run(true, inspect)
        : inspect());
      if (signal.aborted) return;
      if (isError)
        return w.manager
          ? quiet(w, "blocked", "Probe tool returned an error")
          : finish(w, "tool_error", "Source tool returned an error");
      const { sampleValue, project } = await import("./sample.ts");
      signal.throwIfAborted();
      const value = sampleValue(result);
      const hit = await projectSlot(() => project(filter, value, signal));
      if (signal.aborted) return;
      if (hit && w.manager) {
        // A broad predicate may remain true for hours. Don't buy another evaluation for the same observation
        // of the same probe. The filter is part of the identity: a new predicate is a new question.
        const signature = JSON.stringify([w.probe, args, filter, hit]);
        if (w.manager.lastHit === signature) {
          queue(w, w.interval * 1000);
          return;
        }
        w.manager.lastHit = signature;
        w.manager.evidence = hit;
        w.params = undefined;
        await manage(w);
      } else if (hit) finish(w, "match", hit);
      else {
        if (w.manager) w.manager.lastHit = undefined;
        queue(w, w.interval * 1000);
      }
    } catch (e) {
      if (!signal.aborted)
        w.manager
          ? quiet(w, "blocked", `Probe failed: ${String(e?.message)}`)
          : finish(w, "check_error", String(e.message));
    }
  }
  function queue(w, ms) {
    w.timer = later(() => {
      if (w.state === "waiting") {
        scheduledChecks.push(Object.assign(() => sample(w), { w }));
        drain();
      }
    }, ms);
  }
  function assertOwner(c) {
    if (closing || !ctx || c.sessionManager.getSessionId() !== sessionId)
      fail("unavailable: inactive session");
  }
  async function start(p, c, signal) {
    externalControl();
    const gen = generation;
    const { run } = await import("./run.ts");
    signal?.throwIfAborted();
    assertOwner(c);
    if (gen !== generation) fail("unavailable: session changed");
    if (process.platform === "win32" || !p.command.trim())
      fail("invalid: requires POSIX and a non-empty command");
    const j = add("job", p.label);
    Object.assign(j, { tail: Buffer.alloc(0), bytes: 0, incomplete: false });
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
      run(
        j,
        p.command,
        c.cwd,
        p.timeoutSeconds,
        changed,
        done,
        files.stream(j),
      );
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
    externalControl();
    assertOwner(c);
    const gen = generation;
    let managed;
    if (p.intent !== undefined) {
      if (!p.intent.trim()) fail("invalid: intent must not be empty");
      const { selection } = await import("./manager.ts");
      managed = {
        intent: p.intent,
        manager: { selected: await selection(c) },
        ctrl: new AbortController(),
        toolCtx: c,
        interval: p.intervalSeconds ?? 60,
      };
      signal?.throwIfAborted();
      assertOwner(c);
      if (gen !== generation) fail("unavailable: session changed");
    }
    if (p.jobId) {
      const j = get(p.jobId);
      if (j.kind !== "job") fail("invalid: expected job");
      return { id: link(j, p, managed).id };
    }
    if (managed) {
      const w = Object.assign(add("watch", p.label), managed, {
        source: "manager",
      });
      deadline(w, p.timeoutSeconds);
      queue(w, 0);
      return { id: w.id };
    }
    const names = c.tools.map((t) => t.name);
    const alias = (n) => n.replace(/^[0-9]|[^a-zA-Z0-9_$]/gu, "_");
    let matches = names.includes(p.tool)
      ? [p.tool]
      : names.filter((n) => alias(n) === p.tool);
    if (matches.length !== 1 || matches[0] === "background_watch")
      fail("invalid: ambiguous, recursive or unavailable source");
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
    // Like Pi's own tools: at most one result's worth, with the full evidence in a file.
    const h = headOf(x.evidence ?? "");
    return {
      ...base,
      source: x.source,
      noticeState: x.state,
      outcome: x.outcome,
      evidence: h.content,
      ...(h.truncated ? { truncated: true } : {}),
      ...fileFields(x, "evidence"),
      ...(x.deliveryError ? { error: x.deliveryError } : {}),
    };
  }
  function cancel(p) {
    externalControl();
    const x = get(p.id);
    let did = false;
    if (x.kind === "watch" && live(x) && !x.proposed) {
      if (x.state === "waiting") warming--;
      stopWait(x);
      x.state = "cancelled";
      x.endedAt = Date.now();
      did = true;
      prune("watch");
    } else if (x.kind === "job") {
      // A finished job can still have an unsent exit wake; cancelling the job suppresses it too.
      if (x.state !== "finished") did = !!x.stop?.("cancelled");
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
    // The handles are gone, so their output files are too. Any job still writing ignores the removal.
    files.clear();
    closing = shutdown;
    dirty = true;
    if (ctx) pi.events.emit(CHANGED, snapshot());
    if (shutdown) ctx = undefined;
  }
  // SDK hosts may dispose a session without emitting session_shutdown. Pi runs registered session
  // resource cleanups from AgentSession.dispose(), so jobs never outlive the session that owns them.
  let offDispose;
  pi.on("session_start", (_, c) => {
    reloadSettings();
    ctx = c;
    sessionId = c.sessionManager.getSessionId();
    closing = false;
    offDispose?.();
    const owner = sessionId;
    offDispose = registerSessionResourceCleanup((id) => {
      if (id !== owner) return;
      offDispose?.();
      offDispose = undefined;
      ctx = undefined;
      void reset(true);
    });
    changed();
  });
  pi.on("session_tree", () => reset(false));
  pi.on("session_shutdown", () => {
    offDispose?.();
    offDispose = undefined;
    return reset(true);
  });
  pi.on("cache_warming_decision", () =>
    warming > 0 ? { action: "warm" } : undefined,
  );
  return {
    start,
    retry: notices.retry,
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
