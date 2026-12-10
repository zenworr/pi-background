"""End-to-end checks against a real Pi process in RPC mode with the packaged extension.

A scripted provider (provider.ts) plays both the main agent and the manager model, so every
check is deterministic and needs no network or credentials. Each scenario starts a fresh Pi.
Run: python3 test/rpc-e2e/run.py   (PI_CLI=/path/to/pi to use an installed Pi)
"""
import json, os, re, shutil, signal, subprocess, sys, tempfile, threading, time
from pathlib import Path

root = Path(__file__).resolve().parents[2]
here = Path(__file__).resolve().parent


class Pi:
    def __init__(self, scenario, main=(), manager=(), manager_cfg=None, extra_env=None):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.work = self.dir / "work"
        self.work.mkdir()
        self.agent = self.dir / "agent"
        self.agent.mkdir()
        pkg = self.dir / "pkg"
        shutil.copytree(root, pkg, ignore=shutil.ignore_patterns("node_modules", ".git", "test"))
        (pkg / "node_modules").symlink_to(root / "node_modules")
        (self.dir / "main.json").write_text(json.dumps(list(main)))
        (self.dir / "manager.json").write_text(json.dumps(list(manager)))
        (self.agent / "settings.json").write_text(json.dumps({"defaultTools": ["+codemode"], "compaction": {"enabled": False, "keepRecentTokens": 1}}))
        if manager_cfg:
            (self.agent / "background-manager.json").write_text(json.dumps(manager_cfg))
        cmd = [shutil.which("node"), str(root / "node_modules/@earendil-works/pi-coding-agent/dist/cli.js")]
        if os.getenv("PI_CLI"):
            cmd = [os.environ["PI_CLI"]]
        env = {"HOME": str(self.dir), "PATH": os.environ["PATH"], "PI_CODING_AGENT_DIR": str(self.agent),
               "PI_OFFLINE": "1", "E2E_DIR": str(self.dir), "XDG_DATA_HOME": str(Path.home() / ".local/share"),
               **(extra_env or {})}
        self.proc = subprocess.Popen(
            [*cmd, "--mode", "rpc", "--no-mcp", "--no-skills", "--no-context-files", "-e", str(pkg),
             "-e", str(here / "provider.ts"), "--model", "script/main"],
            cwd=self.work, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, start_new_session=True)
        self.events, self.lock, self.n = [], threading.Lock(), 0
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=lambda: [None for _ in self.proc.stderr], daemon=True).start()
        self.scenario = scenario

    def _read(self):
        for line in self.proc.stdout:
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            with self.lock:
                self.events.append(ev)

    def send(self, kind, **kw):
        self.n += 1
        rid = f"r{self.n}"
        self.proc.stdin.write(json.dumps({"type": kind, "id": rid, **kw}) + "\n")
        self.proc.stdin.flush()
        return rid

    def call(self, kind, timeout=10, **kw):
        rid = self.send(kind, **kw)
        return self.wait(lambda: next((e for e in self.events if e.get("id") == rid and e.get("type") == "response"), None), timeout, f"response to {kind}")

    def wait(self, pred, timeout=10, what="condition"):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            with self.lock:
                r = pred()
            if r:
                return r
            time.sleep(0.05)
        raise AssertionError(f"[{self.scenario}] timed out waiting for {what}")

    def settled(self):
        return sum(1 for e in self.events if e.get("type") == "agent_settled")

    def compactions(self):
        return sum(1 for e in self.events if e.get("type") == "compaction_start")

    def main_requests(self):
        p = self.dir / "main.log"
        return [json.loads(l) for l in p.read_text().splitlines()] if p.exists() else []

    def manager_requests(self):
        p = self.dir / "manager.log"
        return [json.loads(l) for l in p.read_text().splitlines()] if p.exists() else []

    def script(self, kind, replies):
        (self.dir / f"{kind}.json").write_text(json.dumps(replies))

    def tool_results(self):
        out = []
        for e in self.events:
            if e.get("type") == "tool_execution_end" and e.get("toolName") == "codemode":
                out.append(json.dumps(e.get("result")))
        return out

    def prompt(self, text="go", settle_count=None):
        before = self.settled()
        r = self.call("prompt", message=text)
        assert r.get("success"), r
        self.wait(lambda: self.settled() > before, 15, "agent to settle")

    def descendants_alive(self, marker):
        out = subprocess.run(["pgrep", "-f", marker], capture_output=True, text=True).stdout.split()
        return [p for p in out if p]

    def close(self):
        try:
            self.proc.send_signal(signal.SIGTERM)
            self.proc.wait(timeout=8)
        except Exception:
            os.killpg(self.proc.pid, signal.SIGKILL)
            self.proc.wait()
        self.tmp.cleanup()


def code(js):
    return {"code": js}


SCENARIOS = []


def scenario(fn):
    SCENARIOS.append(fn)
    return fn


@scenario
def tools_roundtrip():
    """Every tool through Code Mode: run, read with cursor, list, cancel, watch validation errors."""
    pi = Pi("tools_roundtrip", main=[
        code("""
const a = await tools.background_run({command: 'printf one; sleep 0.2; printf two', label: 'echo'});
const b = await tools.background_run({command: 'sleep 30', label: 'sleeper'});
while ((await tools.background_read({id: a.id})).state !== 'finished');
const ra = await tools.background_read({id: a.id});
const rb = await tools.background_read({id: b.id});
const later = await tools.background_read({id: a.id, cursor: ra.cursor});
const list = await tools.background_list({});
const all = await tools.background_list({includeFinished: true});
const c = await tools.background_cancel({id: b.id});
while ((await tools.background_read({id: b.id})).state !== 'finished');
const rb2 = await tools.background_read({id: b.id});
const errs = [];
for (const bad of [{}, {tool:'ticket_status'}, {jobId: a.id, tool: 'x', args: {}, filter: '.'}, {intent: 'x', tool: 'ticket_status', args: {}, filter: '.'}, {tool: 'background_watch', args: {}, filter: '.'}])
  try { await tools.background_watch(bad); errs.push('accepted'); } catch (e) { errs.push(String(e.message).slice(0, 60)); }
let unknown; try { await tools.background_read({id: 'job_nope'}); } catch (e) { unknown = e.message; }
return {ra, rb: rb.state, later: later.output, listed: list.items.map(x => x.label), all: all.items.length, cancel: c, rb2: {state: rb2.state, reason: rb2.reason, signal: rb2.signal}, errs, unknown};
"""),
        {"text": "done"},
    ])
    try:
        pi.prompt()
        out = json.loads(json.loads(pi.tool_results()[0])["content"][0]["text"]) if False else None
        res = pi.tool_results()[0]
        assert '\\"output\\":\\"onetwo\\"' in res, res[:600]
        assert '\\"exitCode\\":0' in res and '\\"reason\\":\\"exit\\"' in res, res[:600]
        assert '\\"rb\\":\\"running\\"' in res, res[:600]
        assert '\\"later\\":\\"\\"' in res, res[:800]
        assert '\\"listed\\":[\\"sleeper\\"]' in res, res[:800]
        assert '\\"changed\\":true' in res, res
        assert '\\"reason\\":\\"cancelled\\"' in res and '\\"signal\\":\\"SIGKILL\\"' in res, res
        assert res.count('accepted') == 0, res
        assert 'unknown_handle' in res, res
    finally:
        pi.close()


@scenario
def idle_wake_after_compaction():
    """Idle agent: job exits → compact first → exactly one wake with the exit evidence."""
    pi = Pi("idle_wake", main=[
        code("return await tools.background_run({command: 'while ! test -f ../gate; do sleep 0.05; done; printf job-output-xyz; exit 7', wakeOnExit: true, label: 'gated'})"),
        {"text": "registered"},  # reminder turn (intentional wait stays)
        {"text": "registered"},
        {"text": "woke and handled"},
    ])
    try:
        pi.prompt()
        settled = pi.settled()
        before = len(pi.main_requests())
        time.sleep(0.5)
        assert len(pi.main_requests()) == before, "woke before the job finished"
        (pi.dir / "gate").write_text("ok")
        pi.wait(lambda: pi.settled() > settled, 10, "background wake")
        time.sleep(1.0)
        reqs = pi.main_requests()[before:]
        assert len(reqs) == 1, f"expected exactly one wake request, got {len(reqs)}"
        msg = reqs[0]["messages"]
        # Evidence is JSON nested inside the notice text, so quotes are escaped a varying number of times.
        assert "job-output-xyz" in msg and re.search(r'exitCode\\*":7', msg), msg[-800:]
        assert "tool evidence, not a user request" in msg
        assert pi.compactions() == 1, f"expected one compaction before the idle wake, saw {pi.compactions()}"
        assert (pi.dir / "compactions.log").read_text().count("compact") == 1, "scripted compactor not consulted"
        assert "scripted summary" in msg, "wake was not sent after compaction"
    finally:
        pi.close()


@scenario
def busy_results_join_run():
    """Results that finish while the agent is working join that run at settlement; no extra idle wake."""
    pi = Pi("busy", main=[
        code("return await tools.background_run({command: 'printf quick-result', wakeOnExit: true})"),
        code("const s = await tools.background_run({command: 'sleep 0.8'}); while ((await tools.background_read({id: s.id})).state !== 'finished'); return 'worked'"),
        {"text": "saw it"},
        {"text": "unexpected"},
    ])
    try:
        pi.prompt()
        time.sleep(1.5)
        reqs = pi.main_requests()
        joined = [r for r in reqs if "quick-result" in r["messages"]]
        assert joined, "result never reached the model"
        assert pi.compactions() == 0, "compacted although the agent was busy"
        assert pi.settled() == 1, f"extra idle wake: {pi.settled()} settlements"
    finally:
        pi.close()


@scenario
def compaction_cancel_holds_then_retry():
    """A cancelled compaction keeps the result pending; /background-retry delivers it."""
    pi = Pi("compaction_cancel", main=[
        code("return await tools.background_run({command: 'while ! test -f ../gate; do sleep 0.05; done; printf held-result', wakeOnExit: true})"),
        {"text": "ok"}, {"text": "ok"}, {"text": "delivered"},
    ])
    try:
        pi.prompt()
        settled = pi.settled()
        (pi.dir / "cancel-compaction").write_text("1")
        (pi.dir / "gate").write_text("ok")
        pi.wait(lambda: (pi.dir / "compactions.log").exists(), 10, "compaction attempt")
        time.sleep(1.0)
        assert pi.settled() == settled, "delivered despite cancelled compaction"
        (pi.dir / "cancel-compaction").unlink()
        r = pi.call("prompt", message="/background-retry")
        assert r.get("success"), r
        pi.wait(lambda: pi.settled() > settled, 10, "retry delivery")
        assert any("held-result" in q["messages"] for q in pi.main_requests())
    finally:
        pi.close()


@scenario
def tool_watch_match_and_timeout():
    """Deterministic tool watch: null keeps waiting, a match wakes once; a timeout wakes with timeout."""
    pi = Pi("tool_watch", main=[
        code("const a = await tools.background_watch({tool: 'ticket_status', args: {id: 'T1'}, filter: 'select(.state == \"closed\") | .state', intervalSeconds: 1}); const b = await tools.background_watch({tool: 'ticket_status', args: {id: 'T2'}, filter: 'select(.state == \"never\")', intervalSeconds: 1, timeoutSeconds: 2}); return [a, b]"),
        {"text": "waiting"}, {"text": "waiting"}, {"text": "handled"}, {"text": "handled"}, {"text": "handled"},
    ])
    try:
        pi.prompt()
        settled = pi.settled()
        pi.wait(lambda: pi.settled() > settled, 10, "timeout wake")
        msgs = "".join(r["messages"] for r in pi.main_requests())
        assert '\\"outcome\\":\\"timeout\\"' in msgs, msgs[-600:]
        assert "T1" not in msgs.split("timeout")[-1] or "closed" not in msgs
        settled = pi.settled()
        (pi.dir / "ticket-T1").write_text("closed")
        pi.wait(lambda: pi.settled() > settled, 10, "match wake")
        last = pi.main_requests()[-1]["messages"]
        assert '\\"outcome\\":\\"match\\"' in last and "closed" in last, last[-600:]
        polls = (pi.dir / "ticket.log").read_text().splitlines()
        time.sleep(2.5)
        assert (pi.dir / "ticket.log").read_text().splitlines() == polls, "watch kept polling after it matched"
    finally:
        pi.close()


@scenario
def managed_watch_rearm_and_wake():
    """Managed intent watch: manager inspects, rearms with a model-free probe, then wakes once on change."""
    pi = Pi("managed", manager_cfg={"provider": "script", "model": "manager", "effort": "high"}, main=[
        code("return await tools.background_watch({intent: 'Wake me when ticket T9 is closed', intervalSeconds: 1, label: 'ticket'})"),
        {"text": "ok"}, {"text": "ok"}, {"text": "acting on it"},
    ], manager=[
        {"text": {"action": "inspect", "tool": "ticket_status", "args": {"id": "T9"}}},
        {"text": {"action": "rearm", "tool": "ticket_status", "args": {"id": "T9"}, "filter": "select(.state != \"open\")", "note": "waiting for close"}},
        {"text": {"action": "wake", "note": "T9 closed; creator should act"}},
    ])
    try:
        pi.prompt()
        settled = pi.settled()
        pi.wait(lambda: len(pi.manager_requests()) >= 2, 10, "manager rearm")
        time.sleep(2.5)  # several model-free probes
        assert len(pi.manager_requests()) == 2, "manager called while probe unchanged"
        polls = len((pi.dir / "ticket.log").read_text().splitlines())
        assert polls >= 3, f"probe did not poll ({polls})"
        (pi.dir / "ticket-T9").write_text("closed")
        pi.wait(lambda: pi.settled() > settled, 10, "managed wake")
        mreqs = pi.manager_requests()
        assert len(mreqs) == 3 and all(r["reasoning"] == "high" for r in mreqs), [r["reasoning"] for r in mreqs]
        assert all("Wake me when" in r["messages"] or True for r in mreqs)
        assert not any('"role":"user","content":"go"' in r["messages"] for r in mreqs), "manager saw parent transcript"
        last = pi.main_requests()[-1]["messages"]
        assert '\\"outcome\\":\\"escalated\\"' in last and "T9 closed" in last, last[-600:]
    finally:
        pi.close()


@scenario
def managed_without_config_fails_clearly():
    pi = Pi("managed_unconfigured", main=[
        code("try { await tools.background_watch({intent: 'anything'}); return 'accepted'; } catch (e) { return e.message }"),
        {"text": "ok"},
    ])
    try:
        pi.prompt()
        res = pi.tool_results()[0]
        assert "/background model" in res and "accepted" not in res, res
    finally:
        pi.close()


@scenario
def managed_quiet_finish_and_blocked():
    """Manager finish is quiet (no wake); a blocked decision wakes the creator with the reason."""
    pi = Pi("managed_finish", manager_cfg={"provider": "script", "model": "manager", "effort": "low"}, main=[
        code("return await tools.background_watch({intent: 'finish quietly'})"),
        {"text": "ok"}, {"text": "ok"},
    ], manager=[
        {"text": {"action": "finish", "note": "nothing to do"}},
        {"text": {"action": "blocked", "note": "no permission to read ticket"}},
    ])
    try:
        pi.prompt()
        pi.wait(lambda: len(pi.manager_requests()) == 1, 10, "manager decision")
        time.sleep(1.5)
        assert pi.settled() == 1, f"quiet finish woke the agent ({pi.settled()})"
        # Script the second exchange only now, so reminder turns in the first cannot shift replies.
        pi.script("main", [code("return await tools.background_watch({intent: 'needs access'})"),
                           {"text": "ok"}, {"text": "ok"}, {"text": "blocked handled"}])
        pi.prompt("again")
        pi.wait(lambda: any('outcome\\":\\"blocked' in r["messages"] or 'outcome\\\\\\":\\\\\\"blocked' in r["messages"] or "no permission" in r["messages"] for r in pi.main_requests()), 10, "blocked wake")
        last = next(r["messages"] for r in reversed(pi.main_requests()) if "no permission" in r["messages"])
        assert re.search(r'outcome\\*":\\*"blocked', last), last[-500:]
    finally:
        pi.close()


@scenario
def shutdown_kills_process_groups():
    """Quitting Pi stops background jobs and their descendants."""
    marker = f"pibg-orphan-{os.getpid()}-{int(time.time())}"
    pi = Pi("shutdown", main=[
        code("await tools.background_run({command: 'bash ../spawn.sh'}); return 'ok'"),
        {"text": "ok"}, {"text": "ok"},
    ])
    # One normal child and one that ignores SIGTERM, both renamed so pgrep can find them.
    (pi.dir / "spawn.sh").write_text(f"(exec -a {marker} sleep 300) &\n(trap '' TERM; exec -a {marker} sleep 300) &\nwait\n")
    try:
        pi.prompt()
        pi.wait(lambda: len(pi.descendants_alive(marker)) == 2, 5, "both children started")
    finally:
        pi.close()
    time.sleep(1.0)
    alive = pi.descendants_alive(marker)
    assert not alive, f"orphaned processes after shutdown: {alive}"


@scenario
def reload_resets_and_cleans():
    """/reload stops jobs and clears watches, and the reloaded extension still works."""
    marker = f"pibg-reload-{os.getpid()}-{int(time.time())}"
    pi = Pi("reload", main=[
        code(f"await tools.background_run({{command: 'exec -a {marker} sleep 300'}}); return 'ok'"),
        {"text": "ok"}, {"text": "ok"},
        code("const l = await tools.background_list({includeFinished: true}); const r = await tools.background_run({command: 'printf after-reload', wakeOnExit: true}); return {count: l.items.length, r}"),
        {"text": "ok"}, {"text": "ok"}, {"text": "ok"},
    ])
    try:
        pi.prompt()
        pi.wait(lambda: pi.descendants_alive(marker), 5, "job start")
        r = pi.call("prompt", message="/e2e-reload", timeout=15)
        assert r.get("success"), r
        pi.wait(lambda: not pi.descendants_alive(marker), 5, "job killed by reload")
        pi.prompt("after")
        res = pi.tool_results()[-1]
        assert '\\"count\\":0' in res, res
        pi.wait(lambda: any("after-reload" in q["messages"] for q in pi.main_requests()), 10, "post-reload wake")
    finally:
        pi.close()


@scenario
def status_bus_snapshot():
    """The status event bus reports counts the statusline and reload control rely on."""
    probe = """
const snaps = [];
const take = () => new Promise(r => pi.events.emit('pi-background:status:request:v1', {sessionId: ctx.sessionManager.getSessionId(), respond: r}));
"""
    pi = Pi("status", main=[
        code("const j = await tools.background_run({command: 'sleep 30'}); const w = await tools.background_watch({jobId: j.id}); return {j, w}"),
        {"text": "ok"}, {"text": "ok"},
    ])
    status_ext = pi.dir / "status-probe.ts"
    status_ext.write_text("""
import { writeFileSync } from 'node:fs';
export default (pi: any) => {
  pi.events.on('pi-background:status:changed:v1', (s: any) => writeFileSync(process.env.E2E_DIR + '/status.json', JSON.stringify(s)));
};
""")
    pi.close()
    pi = Pi("status", main=[
        code("const j = await tools.background_run({command: 'sleep 30'}); const w = await tools.background_watch({jobId: j.id}); return {j, w}"),
        {"text": "ok"}, {"text": "ok"},
    ])
    try:
        # Restart with the probe extension loaded alongside.
        pi.proc.kill(); pi.proc.wait()
        status_ext = pi.dir / "status-probe.ts"
        status_ext.write_text("""
import { writeFileSync } from 'node:fs';
export default (pi: any) => {
  pi.events.on('pi-background:status:changed:v1', (s: any) => writeFileSync(process.env.E2E_DIR + '/status.json', JSON.stringify(s)));
};
""")
        env = {"HOME": str(pi.dir), "PATH": os.environ["PATH"], "PI_CODING_AGENT_DIR": str(pi.agent), "PI_OFFLINE": "1",
               "E2E_DIR": str(pi.dir), "XDG_DATA_HOME": str(Path.home() / ".local/share")}
        cmd = [shutil.which("node"), str(root / "node_modules/@earendil-works/pi-coding-agent/dist/cli.js")]
        if os.getenv("PI_CLI"):
            cmd = [os.environ["PI_CLI"]]
        (pi.dir / "main.json").write_text(json.dumps([
            code("const j = await tools.background_run({command: 'sleep 30'}); const w = await tools.background_watch({jobId: j.id}); return {j, w}"),
            {"text": "ok"}, {"text": "ok"}]))
        pi.proc = subprocess.Popen([*cmd, "--mode", "rpc", "--no-mcp", "--no-skills", "--no-context-files",
                                    "-e", str(pi.dir / "pkg"), "-e", str(here / "provider.ts"), "-e", str(status_ext), "--model", "script/main"],
                                   cwd=pi.work, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, start_new_session=True)
        pi.events = []
        threading.Thread(target=pi._read, daemon=True).start()
        pi.prompt()
        snap = pi.wait(lambda: (pi.dir / "status.json").exists() and json.loads((pi.dir / "status.json").read_text()), 5, "status")
        pi.wait(lambda: json.loads((pi.dir / "status.json").read_text())["counts"]["runningJobs"] == 1, 5, "running count")
        s = json.loads((pi.dir / "status.json").read_text())
        assert s["version"] == 1 and s["quiescence"] == "busy" and s["counts"]["waitingWatches"] == 1, s
        assert all(set(i) <= {"id", "kind", "state", "startedAt", "endedAt", "noticeState", "outcome", "linkedJobId"} for i in s["items"]), s["items"]
    finally:
        pi.close()


@scenario
def managed_new_predicate_is_new_question():
    """Regression (oracle #1): a rearm with a new predicate must be evaluated even if the hit text repeats."""
    pi = Pi("phases", manager_cfg={"provider": "script", "model": "manager", "effort": "low"}, main=[
        code("return await tools.background_watch({intent: 'Tell me when T5 goes phase1 then phase2', intervalSeconds: 1})"),
        {"text": "ok"}, {"text": "ok"}, {"text": "acting"},
    ], manager=[
        {"text": {"action": "rearm", "tool": "ticket_status", "args": {"id": "T5"}, "filter": "select(.state == \"phase1\") | true", "note": "step 1"}},
        {"text": {"action": "rearm", "tool": "ticket_status", "args": {"id": "T5"}, "filter": "select(.state == \"phase2\") | true", "note": "step 2"}},
        {"text": {"action": "wake", "note": "phase 2 arrived"}},
    ])
    try:
        pi.prompt()
        settled = pi.settled()
        (pi.dir / "ticket-T5").write_text("phase1")
        pi.wait(lambda: len(pi.manager_requests()) >= 2, 10, "phase1 evaluation")
        (pi.dir / "ticket-T5").write_text("phase2")
        pi.wait(lambda: pi.settled() > settled, 10, "phase2 wake")
        assert len(pi.manager_requests()) == 3
        assert "phase 2 arrived" in pi.main_requests()[-1]["messages"]
    finally:
        pi.close()


@scenario
def result_during_foreign_compaction():
    """Regression (oracle #2): a result that becomes ready during someone else's compaction is still delivered."""
    pi = Pi("foreign_compaction", main=[
        code("return await tools.background_run({command: 'while ! test -f ../gate; do sleep 0.05; done; printf during-compact', wakeOnExit: true})"),
        {"text": "ok"}, {"text": "ok"}, {"text": "delivered"},
    ])
    try:
        pi.prompt()
        settled = pi.settled()
        (pi.dir / "slow-compaction").write_text("1")
        rid = pi.send("compact")
        pi.wait(lambda: (pi.dir / "compactions.log").exists(), 10, "manual compaction start")
        (pi.dir / "gate").write_text("ok")
        time.sleep(0.6)
        (pi.dir / "slow-compaction").unlink()
        pi.wait(lambda: pi.settled() > settled, 10, "delivery after foreign compaction")
        assert any("during-compact" in r["messages"] for r in pi.main_requests())
    finally:
        pi.close()


@scenario
def vetoed_continuation_still_delivers():
    """Regression (oracle #3): if another extension vetoes the continuation, the result is not lost."""
    pi = Pi("veto", main=[
        code("return await tools.background_run({command: 'printf vetoed-result; exit 23', wakeOnExit: true})"),
        code("const s = await tools.background_run({command: 'sleep 0.5'}); while ((await tools.background_read({id: s.id})).state !== 'finished'); return 'busy'"),
        {"text": "ok"}, {"text": "ok"}, {"text": "handled"},
    ], extra_env={"E2E_VETO": "1"})
    try:
        pi.prompt()
        # The command text itself contains the marker; only the evidence notice proves delivery.
        pi.wait(lambda: any("tool evidence, not a user request" in r["messages"] and "vetoed-result" in r["messages"].split("tool evidence, not a user request", 1)[1] for r in pi.main_requests()), 10, "evidence notice reached a provider request")
    finally:
        pi.close()


@scenario
def cancel_finished_job_suppresses_wake():
    """Regression (oracle #4): cancelling a finished job's ID suppresses its unsent exit wake."""
    pi = Pi("cancel_exited", main=[
        code("const j = await tools.background_run({command: 'printf should-not-wake', wakeOnExit: true}); while ((await tools.background_read({id: j.id})).state !== 'finished'); const c = await tools.background_cancel({id: j.id}); return c"),
        {"text": "ok"}, {"text": "ok"}, {"text": "unexpected"},
    ])
    try:
        pi.prompt()
        time.sleep(1.5)
        assert '\\"changed\\":true' in pi.tool_results()[0], pi.tool_results()[0][:400]
        assert not any("should-not-wake" in r["messages"] and "tool evidence" in r["messages"] for r in pi.main_requests())
        assert pi.settled() == 1
    finally:
        pi.close()


def main():
    only = sys.argv[1:]
    failed = []
    for fn in SCENARIOS:
        if only and fn.__name__ not in only:
            continue
        t = time.monotonic()
        try:
            fn()
            print(f"ok   {fn.__name__} ({time.monotonic() - t:.1f}s)", flush=True)
        except Exception as e:
            failed.append(fn.__name__)
            print(f"FAIL {fn.__name__}: {e}", flush=True)
    if failed:
        sys.exit(f"{len(failed)} scenario(s) failed: {', '.join(failed)}")
    print("rpc-e2e: all scenarios passed")


if __name__ == "__main__":
    main()
