#!/usr/bin/env python3
"""Exercise /feedback in a fresh OpenCode TUI, without the user's data.

Run with `uv run --with pyte python plugins/session-retro/tui.integration.py`: the pty output
goes through a VT100 emulator, so assertions match what the screen shows (panes and partial
redraws break matching on the raw byte stream).

Seeds one agent-reported issue for the test project, then checks the issue list, the status
toggle, composing and starting a fix chat (the issue gets linked to the new session), and the
rules page.
"""

import fcntl
import json
import os
import pty
import select
import signal
import sqlite3
import struct
import subprocess
import sys
import tempfile
import termios
import time
from pathlib import Path

import pyte

SEED = """
import { openDb } from "./db.ts";
const [path, project] = process.argv.slice(2);
const db = await openDb(path);
db.upsertSession({ id: "ses_seed", projectDir: project, title: "Seed session", now: Date.now() });
db.insertFriction({ sessionId: "ses_seed", source: "agent", type: "tool_error", severity: "high",
  evidence: "probe grep exploded on pipes", rootCause: "unquoted pattern", fixTarget: "tool",
  fixSuggestion: "quote patterns" });
db.close();
"""


def main():
    plugin = Path(__file__).resolve().parent
    with tempfile.TemporaryDirectory(prefix="session-retro-tui-") as tmp:
        root = Path(os.path.realpath(tmp))
        config = root / "config" / "opencode"
        config.mkdir(parents=True)
        project = root / "project"
        project.mkdir()
        data = root / "data"
        db_path = data / "opencode" / "session-retro.db"
        (config / "opencode.json").write_text(json.dumps({"plugins": [str(plugin)]}))
        (config / "cli.json").write_text(json.dumps({"highlights": False}))
        seed = plugin / ".tmp-seed.ts"
        seed.write_text(SEED)
        try:
            subprocess.run(["bun", str(seed), str(db_path), str(project)], cwd=plugin, check=True)
        finally:
            seed.unlink()

        pid, fd = pty.fork()
        if pid == 0:
            os.chdir(project)
            os.environ.update(
                TERM="xterm-256color",
                COLUMNS="120",
                LINES="36",
                XDG_CONFIG_HOME=str(root / "config"),
                XDG_DATA_HOME=str(data),
                XDG_CACHE_HOME=str(root / "cache"),
                XDG_STATE_HOME=str(root / "state"),
            )
            os.execvp("opencode2", ["opencode2", "--standalone"])

        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 36, 120, 0, 0))
        screen = pyte.Screen(120, 36)
        stream = pyte.ByteStream(screen)

        def text():
            return "\n".join(line.rstrip() for line in screen.display)

        def pump(timeout):
            ready, _, _ = select.select([fd], [], [], timeout)
            if ready:
                chunk = os.read(fd, 65536)
                if not chunk:
                    raise OSError("TUI exited")
                stream.feed(chunk)

        def wait_for(markers, timeout):
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                if all(marker in text() for marker in markers):
                    return
                pump(min(0.2, max(0.01, deadline - time.monotonic())))
            raise AssertionError(f"Missing {markers!r}; screen:\n{text()}")

        def send(data, settle=0.3):
            os.write(fd, data)
            deadline = time.monotonic() + settle
            while time.monotonic() < deadline:
                pump(0.05)

        def open_feedback():
            send(b"/feedback")
            wait_for(["This project's reported issues; or all, rules."], 30)
            send(b" open")
            wait_for(["/feedback open"], 10)
            send(b"\r")

        def linked_session():
            con = sqlite3.connect(db_path)
            try:
                return con.execute("select fix_session_id from friction where source='agent'").fetchone()[0]
            finally:
                con.close()

        try:
            wait_for(["Ask anything"], 45)

            open_feedback()
            wait_for(["1 open", "probe grep exploded on pipes", "What happened", "unquoted pattern", "None yet", "↵ start fix chat"], 25)
            if "crashed in route" in text():
                raise AssertionError("Feedback route crashed")

            send(b"s")
            wait_for(["1 open · 1 total"], 10)
            send(b"s")

            send(b"\r")
            wait_for(["New fix chat", "Prompt", "Show me the change", "ctrl+s start chat"], 15)
            # Letters that are page keys must type into the editor, not resolve or dismiss.
            send(b" rdsp")
            wait_for(["rdsp"], 5)
            if "What fixed it?" in text() or "Why dismiss it?" in text():
                raise AssertionError("page keys fired while typing in the fix prompt")

            send(b"\x13", settle=1.0)  # ctrl+s
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline and not linked_session():
                pump(0.2)
            session = linked_session()
            if not session:
                raise AssertionError(f"fix chat was not linked; screen:\n{text()}")
            wait_for(["Fix tool_error"], 20)

            send(b"\x1b")
            open_feedback()
            wait_for([" chat ", session, "↵ open fix chat"], 25)
            # esc returns to the fix chat the page was opened from (still running), not home.
            send(b"\x1b", settle=1.0)

            send(b"/feedback rules")
            wait_for(["/feedback rules"], 10)
            send(b"\r")
            wait_for(["Rule hits (last 7 days)", "No rule hits recorded."], 25)
            send(b"\x1b")
            print(f"PASS: /feedback lists, toggles, composes a fix chat ({session}) and links it; rules page renders")
        finally:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.close(fd)


if __name__ == "__main__":
    try:
        main()
    except (AssertionError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
