"""Drive the real Pi TUI with the packaged extension: menu, status inspector, model picker, cancellation and /reload.

Uses a scripted local provider (no network, no credentials). Run: python3 test/tui-e2e.py
Optional PICKER_CLI=/path/to/pi uses an installed Pi instead of the dev dependency.
"""
import fcntl, json, os, pty, re, select, shutil, signal, struct, subprocess, tempfile, termios, time
from pathlib import Path

root = Path(__file__).resolve().parents[1]
ANSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>]")


def main():
    with tempfile.TemporaryDirectory() as d:
        home = Path(d)
        pkg = home / "pkg"
        shutil.copytree(root, pkg, ignore=shutil.ignore_patterns("node_modules", ".git", "test"))
        (pkg / "node_modules").symlink_to(root / "node_modules")
        marker = home / "ready.ts"
        marker.write_text("export default (pi) => pi.on('session_start', (_e, ctx) => ctx.ui.setWidget('t', ['TUI-READY']));\n")
        cmd = [shutil.which("node"), str(root / "node_modules/@earendil-works/pi-coding-agent/dist/cli.js")]
        if os.getenv("PICKER_CLI"):
            cmd = [os.environ["PICKER_CLI"]]
        fd, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 140, 0, 0))
        env = {"HOME": d, "PATH": os.environ["PATH"], "PI_CODING_AGENT_DIR": d + "/agent", "PI_OFFLINE": "1",
               "XDG_DATA_HOME": str(Path.home() / ".local/share"), "OPENAI_API_KEY": "offline-fixture", "TERM": "xterm-256color"}
        proc = subprocess.Popen([*cmd, "--no-session", "--no-extensions", "--no-skills", "-e", str(pkg), "-e", str(marker)],
                                stdin=slave, stdout=slave, stderr=slave, start_new_session=True, cwd=d, env=env)
        os.close(slave)
        seen = bytearray()

        def pump(t=0.15):
            end = time.monotonic() + t
            while time.monotonic() < end:
                if select.select([fd], [], [], 0.05)[0]:
                    try:
                        seen.extend(os.read(fd, 65536))
                    except OSError:
                        return

        def screen_since(mark):
            return ANSI.sub(b"", bytes(seen[mark:])).decode(errors="replace")

        def until(text, mark=0, timeout=8):
            end = time.monotonic() + timeout
            while time.monotonic() < end:
                pump(0.1)
                if text in screen_since(mark):
                    return
            raise AssertionError(f"missing {text!r}; tail: {screen_since(mark)[-1500:]!r}")

        def absent(text, mark, wait=0.8):
            pump(wait)
            assert text not in screen_since(mark), f"unexpected {text!r}: {screen_since(mark)[-800:]!r}"

        def send(text, pause=0.15):
            os.write(fd, text.encode())
            pump(pause)

        def command(text):
            mark = len(seen)
            send(text)
            send("\r", 0.3)
            return mark

        ESC, DOWN = "\x1b", "\x1b[B"
        try:
            until("TUI-READY")
            # 1. Bare /background opens the menu; Escape closes it without side effects.
            m = command("/background")
            until("Status — inspect jobs and watches", m)
            until("Model — configure manager model and effort", m)
            send(ESC, 0.4)
            # 2. Menu → Status opens the inspector with an empty branch, Escape closes.
            m = command("/background")
            until("Status — inspect", m)
            send("\r", 0.4)
            until("No activity on this branch", m)
            send(ESC, 0.4)
            # 3. Direct /background status opens it with a single Enter (no completion popup in the way).
            m = command("/background status")
            until("No activity on this branch", m)
            send(ESC, 0.4)
            m = command("/background retry")
            until("No background results are waiting for delivery", m)
            # 4. Unknown subcommand gives usage, not a crash.
            m = command("/background nonsense")
            until("Use /background status, /background model", m)
            # 5. Model picker: Escape cancels without writing a selection.
            m = command("/background model")
            until("Only showing models", m)
            send(ESC, 0.5)
            assert not (home / "agent/background-manager.json").exists(), "Escape wrote a selection"
            # 6. Search filters, Enter selects, Escape on the effort step cancels without writing.
            m = command("/background model")
            until("Only showing models", m)
            send("gpt-4o-mini", 0.5)
            until("gpt-4o-mini", m)
            send("\r", 0.5)
            until("Manager effort", m)
            send(ESC, 0.5)
            assert not (home / "agent/background-manager.json").exists(), "effort Escape wrote a selection"
            # 7. Full selection through the menu path, with a reasoning model and non-default effort.
            m = command("/background")
            until("Model — configure", m)
            send(DOWN, 0.2)
            send("\r", 0.5)
            until("Only showing models", m)
            send("gpt-5-nano", 0.5)
            send("\r", 0.5)
            until("Manager effort", m)
            send(DOWN, 0.4)
            send("\r", 1.0)
            until("Manager: openai/gpt-5-nano", m)
            cfg = json.loads((home / "agent/background-manager.json").read_text())
            assert cfg["provider"] == "openai" and cfg["model"] == "gpt-5-nano" and cfg["effort"] != "off", cfg
            # 8. Argument form with an invalid effort is rejected without overwriting.
            m = command("/background model openai/gpt-5-nano bogus")
            until("unavailable", m)
            assert json.loads((home / "agent/background-manager.json").read_text()) == cfg
            # 9. Argument form with a valid route writes it.
            m = command("/background model openai/gpt-4o-mini off")
            until("Manager: openai/gpt-4o-mini (off)", m)
            # 10. /reload picks up changed package code (no stale ESM cache).
            src = pkg / "src/index.ts"
            src.write_text(src.read_text().replace('"Background status and manager settings"', '"Background RELOADED-MARKER"'))
            m = command("/reload")
            pump(2.0)
            m = len(seen)
            send("/backgr", 0.6)
            until("RELOADED-MARKER", m)
            send("\x15", 0.2)  # clear the editor line
            # 11. After reload the menu still works.
            m = command("/background status")
            until("No activity on this branch", m)
            send(ESC, 0.4)
            print("tui-e2e: ok (11 scenarios)")
        finally:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
            os.close(fd)


if __name__ == "__main__":
    main()
