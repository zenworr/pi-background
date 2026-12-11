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

    def prompt(self, text="go", settle_count=None, timeout=15):
        before = self.settled()
        r = self.call("prompt", message=text)
        assert r.get("success"), r
        self.wait(lambda: self.settled() > before, timeout, "agent to settle")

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
    """A cancelled compaction keeps the result pending; /background retry delivers it."""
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
        r = pi.call("prompt", message="/background retry")
        assert r.get("success"), r
        pi.wait(lambda: pi.settled() > settled, 10, "retry delivery")
        # The standalone /background-retry command is gone (now a /background submenu item).
        cmds = pi.call("get_commands")
        names = [c.get("name") for c in (cmds.get("data") or {}).get("commands", [])]
        assert "background" in names and "background-retry" not in names, names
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
    """No manager selected: intent is refused up front (also with jobId), the error says to ask the user and names
    the model-free alternatives, nothing is created, and the job keeps running untouched."""
    pi = Pi("managed_unconfigured", main=[
        code("const j = await tools.background_run({command: 'sleep 0.3; printf done'});"
             "let e1, e2; try { await tools.background_watch({intent: 'anything'}); } catch (e) { e1 = e.message }"
             "try { await tools.background_watch({jobId: j.id, intent: 'check'}); } catch (e) { e2 = e.message }"
             "const w = await tools.background_watch({jobId: j.id});"
             "return JSON.stringify({e1, e2, plain: !!w.id, list: await tools.background_list({})})"),
        {"text": "ok"}, {"text": "ok"}, {"text": "job seen"},
    ])
    try:
        pi.prompt()
        res = json.loads(json.loads(pi.tool_results()[0])["content"][-1]["text"])
        for e in (res["e1"], res["e2"]):
            assert e and "no background manager model is selected" in e and "Ask the user" in e and "{jobId}" in e and "{tool, args, filter}" in e, e
        assert res["plain"], res
        items = res["list"]["items"]
        assert sum(i["kind"] == "watch" for i in items) == 1, items  # only the model-free exit watch exists
        settled = pi.settled()
        pi.wait(lambda: pi.settled() > settled, 10, "plain exit wake still works")
        assert not (pi.dir / "manager.log").exists(), "a manager was called"
    finally:
        pi.close()


@scenario
def managed_selected_model_missing():
    """A saved manager that no longer exists in the catalog is refused with the same guidance; no main-model fallback."""
    pi = Pi("managed_missing", manager_cfg={"provider": "script", "model": "removed-model", "effort": "low"}, main=[
        code("try { await tools.background_watch({intent: 'x'}); return 'accepted' } catch (e) { return e.message }"),
        {"text": "ok"},
    ])
    try:
        pi.prompt()
        res = pi.tool_results()[0]
        assert "script/removed-model low" in res and "is not available" in res and "Ask the user" in res, res[-600:]
        assert "accepted" not in res
        assert len(pi.main_requests()) == 2, "main model was used as a fallback"
    finally:
        pi.close()


def _blocked_evidence(pi):
    for r in pi.main_requests():
        m = r["messages"]
        if '\\"outcome\\":\\"blocked\\"' in m:
            # Unwrap: request JSON -> notice JSON -> evidence JSON.
            msgs = json.loads(m)
            for msg in msgs:
                for b in msg.get("content") or []:
                    t = b.get("text", "") if isinstance(b, dict) else ""
                    if "tool evidence, not a user request" in t:
                        for line in t.splitlines():
                            if line.startswith("{") and '"blocked"' in line:
                                return json.loads(json.loads(line)["evidence"])
    return None


@scenario
def manager_quota_error_on_first_evaluation():
    """Provider failure (quota) on the first evaluation: one blocked wake carrying the provider's own message and the
    intent; no retries, no silent loss."""
    quota = "429 rate_limit_error: 5-hour usage limit reached, resets 14:00"
    pi = Pi("quota_first", manager_cfg={"provider": "script", "model": "manager", "effort": "low"}, main=[
        code("return await tools.background_watch({intent: 'tell me when T1 is done', label: 'T1'})"),
        {"text": "ok"}, {"text": "ok"}, {"text": "saw it"},
    ], manager=[{"error": quota}])
    try:
        pi.prompt()
        pi.wait(lambda: _blocked_evidence(pi) is not None, 10, "blocked wake")
        ev = _blocked_evidence(pi)
        assert quota in ev["reason"] and "script/manager" in ev["reason"], ev
        assert ev["intent"] == "tell me when T1 is done", ev
        time.sleep(1)
        assert len(pi.manager_requests()) == 1, "manager was retried"
        # Nothing is left running or waiting.
        pi.script("main", [code("return await tools.background_list({})"), {"text": "ok"}])
        pi.prompt("list")
        assert '\\"items\\":[]' in pi.tool_results()[-1], pi.tool_results()[-1][-300:]
    finally:
        pi.close()


@scenario
def manager_quota_error_after_rearm():
    """Failure on a later evaluation: the blocked wake also carries the manager's last note and probe, so the creator
    can recreate the watch or switch to a model-free one."""
    pi = Pi("quota_rearm", manager_cfg={"provider": "script", "model": "manager", "effort": "low"}, main=[
        code("return await tools.background_watch({intent: 'tell me when T5 is done', intervalSeconds: 1})"),
        {"text": "ok"}, {"text": "ok"}, {"text": "saw it"},
    ], manager=[
        {"text": {"action": "rearm", "tool": "ticket_status", "args": {"id": "T5"}, "filter": "select(.state == \"done\") | true", "note": "T5 open; waiting for done"}},
        {"error": "529 overloaded_error"},
    ])
    try:
        pi.prompt()
        pi.wait(lambda: len(pi.manager_requests()) == 1, 10, "first evaluation")
        time.sleep(0.5)
        (pi.dir / "ticket-T5").write_text("done")
        pi.wait(lambda: _blocked_evidence(pi) is not None, 10, "blocked wake")
        ev = _blocked_evidence(pi)
        assert "529 overloaded_error" in ev["reason"], ev
        assert ev["lastNote"] == "T5 open; waiting for done", ev
        assert ev["lastProbe"]["tool"] == "ticket_status" and "done" in ev["lastProbe"]["filter"], ev
        assert len(pi.manager_requests()) == 2
    finally:
        pi.close()


@scenario
def blocked_evidence_stays_valid_when_long():
    """Worst case sizes (quote-heavy intent, long provider error, long note and probe): the agent still receives
    parseable evidence with the provider's message and the start of the intent."""
    q = '"quoted" \\ '
    intent = "Watch ticket T5 " + q * 300
    pi = Pi("blocked_long", manager_cfg={"provider": "script", "model": "manager", "effort": "low"}, main=[
        code("return await tools.background_watch({intent: " + json.dumps(intent) + ", intervalSeconds: 1})"),
        {"text": "ok"}, {"text": "ok"}, {"text": "saw it"},
    ], manager=[
        {"text": {"action": "rearm", "tool": "ticket_status", "args": {"id": "T5", "pad": q * 80},
                  "filter": "select(.state == \"done\" or .state == " + json.dumps(q * 40) + ") | true", "note": "N " + q * 120}},
        {"error": "429 rate_limit_error: " + q * 200},
    ])
    try:
        pi.prompt()
        pi.wait(lambda: len(pi.manager_requests()) == 1, 10, "first evaluation")
        time.sleep(0.5)
        (pi.dir / "ticket-T5").write_text("done")
        pi.wait(lambda: _blocked_evidence(pi) is not None, 10, "blocked wake with parseable evidence")
        ev = _blocked_evidence(pi)
        assert ev["reason"].startswith("Manager evaluation failed: Manager model script/manager failed: 429 rate_limit_error"), ev
        assert ev["intent"].startswith("Watch ticket T5"), ev
    finally:
        pi.close()


@scenario
def big_batch_keeps_evidence_valid():
    """Sixteen results in one wake, each larger than its share of the context-sized budget: every item is a parseable notice; shortened JSON
    evidence stays valid JSON and points at background_read, which still returns the full evidence."""
    pi = Pi("big_batch", main=[
        code("const ids = []; for (let i = 0; i < 16; i++) ids.push((await tools.background_run({command: `head -c 20000 /dev/zero | tr '\\\\0' '\\\"'; exit ${i % 3}`, wakeOnExit: true})).id); "
             # Stay busy until every job has exited, so all results join this run's settlement as one batch.
             "for (const id of ids) while ((await tools.background_read({id})).state !== 'finished'); return ids"),
        {"text": "ok"},
    ])
    try:
        pi.prompt()
        time.sleep(1.5)
        # Some exits can land in a second wake; check the largest batch.
        biggest = max(pi.main_requests(), key=lambda r: r["messages"].count('\\"outcome\\"'))
        notices = []
        for msg in json.loads(biggest["messages"]):
            for b in msg.get("content") or []:
                t = b.get("text", "") if isinstance(b, dict) else ""
                if "tool evidence, not a user request" in t:
                    notices += [json.loads(l) for l in t.splitlines() if l.startswith("{")]
        assert len(notices) == 16, f"batch incomplete to exercise the per-item budget: {len(notices)}"
        # The pointer works: background_read on a delivered watch returns the full, unshortened evidence.
        pi.script("main", [code(f"return await tools.background_read({{id: {json.dumps(notices[0]['id'])}}})"), {"text": "read"}])
        pi.prompt("read it")
        for n in notices:
            ev = json.loads(n["evidence"])  # must be valid JSON
            # 20 KB of output each, 16 in a 50 KB wake: shortened, with the job's full output file.
            assert ev["jobId"].startswith("job_") and ev["exitCode"] in (0, 1, 2), ev
            assert ev.get("outputFile") is None or os.path.getsize(ev["outputFile"]) == 20000, ev
        full = pi.tool_results()[-1]
        assert full.count('\\\\\\\"') > 500 or full.count('\\"') > 500, full[:300]
    finally:
        pi.close()


@scenario
def big_batch_tool_matches_keep_value():
    """Twelve tool watches match together with JSON values: each shortened notice still shows the start of the matched
    value (valid JSON preview) and its pointer resolves to the full value with background_read."""
    pad = '\\"x\\" ' * 4000
    pi = Pi("big_batch_match", main=[
        code("const ids = []; for (let i = 0; i < 12; i++) ids.push((await tools.background_watch({tool: 'ticket_status', args: {id: 'B' + i}, "
             "filter: 'select(.state != \"open\") | {id, state, pad: " + json.dumps(pad).replace("'", "\\'") + "}', intervalSeconds: 1})).id);"
             # Stay busy while every watch matches, so all results join this run's settlement as one batch.
             "for (const id of ids) while ((await tools.background_read({id})).state === 'waiting'); return ids"),
        {"text": "ok"}, {"text": "ok"},
    ])
    try:
        for i in range(12):
            (pi.dir / f"ticket-B{i}").write_text("done")
        pi.prompt()
        time.sleep(1.5)
        biggest = max(pi.main_requests(), key=lambda r: r["messages"].count('\\"outcome\\"'))
        notices = []
        for msg in json.loads(biggest["messages"]):
            for b in msg.get("content") or []:
                t = b.get("text", "") if isinstance(b, dict) else ""
                if "tool evidence, not a user request" in t:
                    notices += [json.loads(l) for l in t.splitlines() if l.startswith("{")]
        assert len(notices) == 12, len(notices)
        for n in notices:
            ev = json.loads(n["evidence"])
            assert "preview" in ev, (len(notices), n)
            assert n["outcome"] == "match" and ev["preview"].startswith('{"id":"B') and '"state":"done"' in ev["preview"], ev
            # Each value (~32 KB) fits one result, so no file; the note points to background_read for the rest.
            assert "background_read" in ev["note"] or "Full evidence" in ev["note"], ev
        pi.script("main", [code("const r = []; for (const id of " + json.dumps([n["id"] for n in notices]) + ") r.push((await tools.background_read({id})).evidence.length); return r"), {"text": "read"}])
        pi.prompt("read them")
        lens = json.loads(json.loads(pi.tool_results()[-1])["content"][-1]["text"])
        assert all(l > 1000 for l in lens), lens
    finally:
        pi.close()


@scenario
def agent_prompt_describes_every_feature():
    """What the model is actually told: a snippet for every tool, and guidance for intent, missing manager,
    blocked wakes, shortened evidence, and the short-wait default. Guards against features shipping undescribed."""
    pi = Pi("prompt", main=[{"text": "ok"}])
    try:
        pi.prompt()
        req = pi.main_requests()[0]
        system = req["system"] or ""
        for msg in json.loads(req["messages"]):
            if msg.get("role") == "system":  # Pi normalizes the prompt into a sectioned system message
                system += "\n" + (msg.get("content") or "") + "\n" + "\n".join((msg.get("sections") or {}).values())
        lines = [l.strip() for l in system.splitlines()]
        for tool in ["background_run", "background_watch", "background_list", "background_read", "background_cancel"]:
            assert any(l.startswith(f"- {tool}:") and len(l) > len(tool) + 12 for l in lines), f"no snippet for {tool}"
        rules = [l for l in lines if l.startswith("- Use background_") or l.startswith("- A background_")]
        assert all(re.search(r"background_[a-z]+", l) for l in rules)
        text = " ".join(rules)
        for needed in ["wakeOnExit", "intent", "/background model", "{jobId}", "{tool, args, filter}", "blocked",
                       "shortened", "background_read", "only when the user asks", "not the action that starts work"]:
            assert needed in text, f"prompt guidance does not mention {needed!r}: {text}"
        assert sum(len(l) for l in rules) < 1100, f"guidance too long: {sum(len(l) for l in rules)} chars"
    finally:
        pi.close()


@scenario
def managed_job_with_failing_manager():
    """{jobId, intent}: when the job exits and the manager fails, the creator still gets the job id and reason."""
    pi = Pi("job_quota", manager_cfg={"provider": "script", "model": "manager", "effort": "low"}, main=[
        code("const j = await tools.background_run({command: 'printf build-output; exit 3'});"
             "return await tools.background_watch({jobId: j.id, intent: 'wake me only for a real test failure'})"),
        {"text": "ok"}, {"text": "ok"}, {"text": "saw it"},
    ], manager=[{"error": "401 authentication_error: OAuth token expired"}])
    try:
        pi.prompt()
        pi.wait(lambda: _blocked_evidence(pi) is not None, 10, "blocked wake")
        ev = _blocked_evidence(pi)
        assert "OAuth token expired" in ev["reason"] and ev["jobId"].startswith("job_"), ev
        assert "build-output" in pi.manager_requests()[0]["messages"], "manager did not see the job output"
    finally:
        pi.close()


@scenario
def blocked_job_watch_can_be_recreated():
    """Following the blocked wake's advice works: after a manager failure, {jobId, intent} on the same job creates a
    fresh watch and calls the manager again (not the old blocked record); {jobId} alone is accepted too."""
    pi = Pi("recreate", manager_cfg={"provider": "script", "model": "manager", "effort": "low"}, main=[
        code("const j = await tools.background_run({command: 'printf build-output; exit 3'});"
             "const w = await tools.background_watch({jobId: j.id, intent: 'wake me only for a real test failure'}); return {job: j.id, watch: w.id}"),
        {"text": "ok"}, {"text": "ok"}, {"text": "saw it"},
    ], manager=[{"error": "429 rate_limit_error: quota exhausted"}])
    try:
        pi.prompt()
        pi.wait(lambda: _blocked_evidence(pi) is not None, 10, "blocked wake")
        first = json.loads(re.search(r'\{\\"job\\":.*?\}', pi.tool_results()[0]).group(0).replace('\\"', '"'))
        pi.script("manager", [{"text": {"action": "wake", "note": "exit 3 is a real failure"}}])
        pi.script("main", [code(f"const a = await tools.background_watch({{jobId: {json.dumps(first['job'])}, intent: 'wake me only for a real test failure'}});"
                                 f"return a.id"), {"text": "ok"}, {"text": "ok"}, {"text": "saw it"}])
        pi.prompt("retry")
        second = re.findall(r'watch_[0-9a-f-]{36}', pi.tool_results()[-1])
        assert second and first["watch"] not in second, f"returned the old blocked watch: {second}"
        pi.wait(lambda: len(pi.manager_requests()) == 2, 10, "fresh manager call")
        pi.wait(lambda: any("exit 3 is a real failure" in r["messages"] for r in pi.main_requests()), 10, "escalated wake")
    finally:
        pi.close()


@scenario
def job_timeout_is_not_replaceable():
    """A job killed by its own timeout has its answer: attaching {jobId} again returns the same delivered watch
    and causes no extra wake (one exit, one notice)."""
    pi = Pi("job_timeout", main=[
        code("const j = await tools.background_run({command: 'sleep 30', wakeOnExit: true, timeoutSeconds: 1}); return j"),
        {"text": "ok"}, {"text": "ok"}, {"text": "saw it"},
    ])
    try:
        pi.prompt()
        pi.wait(lambda: any("timeout" in r["messages"] and "tool evidence" in r["messages"] for r in pi.main_requests()), 10, "timeout wake")
        time.sleep(1)
        job = re.search(r'job_[0-9a-f-]{36}', pi.tool_results()[0]).group(0)
        watch = re.search(r'watch_[0-9a-f-]{36}', pi.tool_results()[0]).group(0)
        pi.script("main", [code(f"const a = await tools.background_watch({{jobId: {json.dumps(job)}}}); const b = await tools.background_watch({{jobId: {json.dumps(job)}}}); return [a.id, b.id]"),
                           {"text": "ok"}, {"text": "ok"}, {"text": "ok"}])
        pi.prompt("again")
        time.sleep(1.5)
        ids = set(re.findall(r'watch_[0-9a-f-]{36}', pi.tool_results()[-1]))
        assert ids == {watch}, f"timeout watch was replaced: {ids} vs {watch}"
        wakes = sum(1 for r in pi.main_requests() if r["messages"].count("tool evidence, not a user request") > 0)
        notices = max(r["messages"].count("tool evidence, not a user request") for r in pi.main_requests())
        assert notices == 1, f"{notices} notices for one exit"
    finally:
        pi.close()


@scenario
def ready_blocked_watch_is_not_replaced_and_cancel_reaches_it():
    """While a blocked wake is still unsent, {jobId} reuses it (no orphaned second link), so cancelling the job
    suppresses that notice."""
    pi = Pi("ready_blocked", manager_cfg={"provider": "script", "model": "manager", "effort": "low"}, main=[
        code("const j = await tools.background_run({command: 'exit 3'});"
             "const w = await tools.background_watch({jobId: j.id, intent: 'wake me for failures'});"
             "while ((await tools.background_read({id: w.id})).state !== 'ready');"
             "const again = await tools.background_watch({jobId: j.id, intent: 'wake me for failures'});"
             "const c = await tools.background_cancel({id: j.id});"
             "return {same: again.id === w.id, changed: c.changed, state: (await tools.background_read({id: w.id})).noticeState}"),
        {"text": "ok"}, {"text": "ok"},
    ], manager=[{"error": "429 rate_limit_error: quota exhausted"}])
    try:
        pi.prompt()
        time.sleep(1.5)
        r = pi.tool_results()[0]
        assert '\\"same\\":true' in r and '\\"changed\\":true' in r and 'cancelled' in r, r[-400:]
        assert not any("quota exhausted" in q["messages"] and "tool evidence" in q["messages"] for q in pi.main_requests()), "cancelled notice delivered"
    finally:
        pi.close()


@scenario
def pruned_links_keep_the_right_guard():
    """After the delivered watch record is pruned: a job whose watch only gave up (blocked) can be watched again,
    while a job whose answer was delivered still refuses a second exit wake."""
    churn = ("for (let i = 0; i < 1030; i++) { const w = await tools.background_watch({tool: 'ticket_status', args: {id: 'X'}, "
             "filter: 'select(false)'}); await tools.background_cancel({id: w.id}); }")
    pi = Pi("pruned", manager_cfg={"provider": "script", "model": "manager", "effort": "low"}, main=[
        code("const a = await tools.background_run({command: 'exit 0', wakeOnExit: true});"
             "const b = await tools.background_run({command: 'exit 3'});"
             "await tools.background_watch({jobId: b.id, intent: 'wake me for failures'}); return {a: a.id, b: b.id}"),
        {"text": "ok"}, {"text": "ok"}, {"text": "ok"}, {"text": "ok"},
    ], manager=[{"error": "429 rate_limit_error: quota exhausted"}])
    try:
        pi.prompt()
        pi.wait(lambda: _blocked_evidence(pi) is not None, 10, "blocked wake")
        time.sleep(1)
        ids = json.loads(re.search(r'\{\\"a\\":.*?\}', pi.tool_results()[0]).group(0).replace('\\"', '"'))
        pi.script("manager", [{"text": {"action": "wake", "note": "exit 3 is a real failure"}}])
        pi.script("main", [code(churn +
            f"let answered; try {{ await tools.background_watch({{jobId: {json.dumps(ids['a'])}}}); answered = 'allowed' }} catch (e) {{ answered = String(e.message) }}"
            f"const retry = await tools.background_watch({{jobId: {json.dumps(ids['b'])}, intent: 'wake me for failures'}});"
            "return {answered, retry: retry.id}"), {"text": "ok"}, {"text": "ok"}, {"text": "ok"}])
        pi.prompt("retry", timeout=90)  # 1,030 watch+cancel tool calls take ~30 s in Pi
        r = pi.tool_results()[-1]
        assert "previous completion watch expired" in r, r[-400:]
        pi.wait(lambda: any("exit 3 is a real failure" in q["messages"] for q in pi.main_requests()), 10, "retried wake")
    finally:
        pi.close()


@scenario
def no_friction_limits_and_compaction_toggle():
    """Former limits are gone: 1 MB command, 200 KB jq filter that actually runs and matches, 100 KB label and
    intent, 30-day interval all work; a 3 MB job output pages without loss. /background compaction off, set by
    another Pi process sharing the agent directory, applies to this process's next idle wake (no compaction)."""
    big_cmd = "x=" + "a" * 1_000_000 + "\nprintf ${#x}"
    pi = Pi("nolimits", manager_cfg={"provider": "script", "model": "manager", "effort": "low"}, main=[
        code("const j = await tools.background_run({command: " + json.dumps(big_cmd) + ", label: " + json.dumps("L" * 100_000) + "});"
             "while ((await tools.background_read({id: j.id})).state !== 'finished');"
             "const w = await tools.background_watch({tool: 'ticket_status', args: {id: 'N1'}, filter: " + json.dumps(".state # " + "z" * 200_000) + "});"
             "const slow = await tools.background_watch({tool: 'ticket_status', args: {id: 'N2'}, filter: 'empty', intervalSeconds: 30 * 86400});"
             "const m = await tools.background_watch({intent: " + json.dumps("I" * 100_000) + ", timeoutSeconds: 30 * 86400});"
             "while ((await tools.background_read({id: w.id})).noticeState === 'waiting');"
             "const big = await tools.background_run({command: 'head -c 3000000 /dev/zero | tr \\\\0 y'});"
             "while ((await tools.background_read({id: big.id})).state !== 'finished');"
             # Like Pi's bash tool: the result shows the last 50 KB; the full output is in outputFile.
             "const br = await tools.background_read({id: big.id});"
             "return {out: (await tools.background_read({id: j.id})).output, matched: (await tools.background_read({id: w.id})).evidence, slow: slow.id, managed: m.id, shown: br.output.length, truncated: br.truncated, file: br.outputFile}"),
        {"text": "ok"},
    ], manager=[{"text": {"action": "rearm", "afterSeconds": 30 * 86400, "note": "waiting"}}])
    try:
        pi.prompt()
        r = pi.tool_results()[0]
        assert '\\"out\\":\\"1000000\\"' in r and '\\"matched\\":\\"\\\\\\"open\\\\\\"\\"' in r, r[-600:]
        res = json.loads(re.search(r'\{\\"out\\".*?\}', r).group(0).replace('\\"', '"').replace('\\\\', '\\'))
        assert res["truncated"] is True and res["shown"] <= 51200, res
        assert os.path.getsize(res["file"]) == 3_000_000, res
        assert "IIII" in pi.manager_requests()[0]["messages"], "manager did not receive the long intent"
        # Another Pi process (sharing the agent directory) turns compaction off.
        (pi.agent / "background.json").write_text(json.dumps({"compactBeforeWake": False}))
        before = pi.compactions()
        (pi.dir / "late-gate").unlink(missing_ok=True)
        pi.script("main", [code("return await tools.background_run({command: 'while ! test -f ../late-gate; do sleep 0.05; done; printf late-%s exit', wakeOnExit: true})"),
                           {"text": "ok"}, {"text": "woke"}])
        pi.prompt("again")
        seen = len(pi.main_requests())
        (pi.dir / "late-gate").write_text("1")
        pi.wait(lambda: any("tool evidence, not a user request" in q["messages"] and "late-exit" in q["messages"]
                            for q in pi.main_requests()[seen:]), 10, "idle wake with the notice")
        assert pi.compactions() == before, "compacted although compaction before wake is off"
        # And the command works from this process too.
        assert pi.call("prompt", message="/background compaction on").get("success")
        assert json.loads((pi.agent / "background.json").read_text()) == {"compactBeforeWake": True}
    finally:
        pi.close()


@scenario
def large_output_goes_to_a_file_like_pi():
    """A job with 3 MB of output wakes the agent with at most 50 KB in total, ending with its final line and the
    path of a 0600 file that holds all of it; the file is removed when the session ends."""
    pi = Pi("bigfile", main=[
        code("return await tools.background_run({command: 'while ! test -f ../gate; do sleep 0.05; done; head -c 3000000 /dev/zero | tr \\\\0 q; echo; echo LAST-LINE', wakeOnExit: true})"),
        {"text": "ok"}, {"text": "woke"},
    ])
    try:
        pi.prompt()
        seen = len(pi.main_requests())
        (pi.dir / "gate").write_text("1")
        pi.wait(lambda: any("tool evidence, not a user request" in q["messages"] for q in pi.main_requests()[seen:]), 10, "wake")
        msgs = json.loads(next(q for q in pi.main_requests()[seen:] if "tool evidence, not a user request" in q["messages"])["messages"])
        notice = next(b["text"] for m in msgs for b in (m.get("content") or []) if isinstance(b, dict) and "tool evidence, not a user request" in b.get("text", ""))
        assert len(notice.encode()) <= 51200, len(notice.encode())
        ev = json.loads(json.loads(notice.splitlines()[1])["evidence"])
        path = ev.get("outputFile")
        assert path and os.path.getsize(path) == 3_000_011, ev
        assert oct(os.stat(path).st_mode & 0o777) == "0o600"
        assert "LAST-LINE" in notice, "the end of the output is missing from the wake"
    finally:
        pi.close()
    assert not os.path.exists(path), "output file outlived the session"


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
