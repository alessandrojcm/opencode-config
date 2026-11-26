#!/usr/bin/env python3
"""Render /feedback in a fresh OpenCode TUI and print the screen as the terminal shows it.

Layout check, not a test: the pty output is fed through a VT100 emulator (pyte), so what is
printed is the actual character grid at the requested size.

    uv run --with pyte python plugins/session-retro/tui.snapshot.py [--cols 160] [--rows 45]
        [--issues 6] [--keys 'j,j,enter']

--keys is a comma-separated list sent after the page opens: single characters, or the names
enter, esc, up, down, tab, ctrl+s.
"""

import argparse
import fcntl
import json
import os
import pty
import select
import signal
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
const [path, project, other, count] = process.argv.slice(2);
const db = await openDb(path);
db.upsertSession({ id: "ses_seed", projectDir: project, title: "Implement agm-614", now: Date.now() });
db.upsertSession({ id: "ses_other", projectDir: other, title: "Other work", now: Date.now() });
const samples = [
  ["user_correction", "medium", "In PR review the user flagged my KDoc comments as \\"comment salad\\" and \\"stupid comments\\", asked me to remove ticket names (AGM-514) from code, comments and Langfuse prompt names, and to DRY near-copies (LLM call boilerplate, skip-reason enums, test doubles) I had copied from sibling classes.", "I copied sibling classes and their comment style without checking for an existing abstraction.", "agents_md", "Add to the repo's AGENTS.md: avoid explanatory KDoc that restates code; never put ticket IDs in code, comments or prompt names; extract shared parts instead of copying sibling classes."],
  ["tool_error", "high", "rg exited 2 on a pattern containing | because the shell quoted it wrong: rg -n \\"foo|bar\\" src", "Unquoted alternation inside a double-quoted zsh string.", "tool", "Prefer the grep tool for alternations, or single-quote rg patterns."],
  ["instruction_gap", "low", "No guidance on where cross-agent behavioural rules belong; I put them in prompts/build.md.", null, "agents_md", "Document that cross-agent rules go in instructions/ files."],
  ["permission_blocked", "medium", "Git Guardian blocked git status; I had to switch to but status.", "The repo enforces GitButler.", "permission", null],
  ["workaround", "low", "Retried gradle build three times because the daemon died mid-run.", null, null, null],
  ["missing_capability", "high", "Needed to read Langfuse traces but no MCP tool exposes trace search.", "langfuse MCP only exposes prompts.", "tool", "Add a trace search tool to the langfuse MCP."],
];
const n = Number(count);
for (let i = 0; i < n; i++) {
  const [type, severity, evidence, why, target, fix] = samples[i % samples.length];
  const id = db.insertFriction({ sessionId: i === n - 1 && n > 2 ? "ses_other" : "ses_seed", source: "agent", type, severity, evidence,
    rootCause: why ?? undefined, fixTarget: target ?? undefined, fixSuggestion: fix ?? undefined });
  if (i === 1) db.linkFixSession(id, "ses_fixchat");
  if (i === 3) db.setIssueStatus(id, "resolved", "added a note to AGENTS.md");
}
db.close();
"""

KEYS = {"enter": b"\r", "esc": b"\x1b", "up": b"\x1b[A", "down": b"\x1b[B", "tab": b"\t", "ctrl+s": b"\x13"}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cols", type=int, default=160)
    parser.add_argument("--rows", type=int, default=45)
    parser.add_argument("--issues", type=int, default=6)
    parser.add_argument("--keys", default="")
    parser.add_argument("--arg", default="open", help="argument passed to /feedback")
    args = parser.parse_args()

    plugin = Path(__file__).resolve().parent
    with tempfile.TemporaryDirectory(prefix="session-retro-snap-") as tmp:
        root = Path(os.path.realpath(tmp))
        config = root / "config" / "opencode"
        config.mkdir(parents=True)
        project = root / "project"
        project.mkdir()
        other = root / "other"
        other.mkdir()
        data = root / "data"
        (config / "opencode.json").write_text(json.dumps({"plugins": [str(plugin)]}))
        (config / "cli.json").write_text(json.dumps({"highlights": False}))
        seed = plugin / f".tmp-snapshot-seed-{os.getpid()}.ts"
        seed.write_text(SEED)
        try:
            db_path = data / "opencode" / "session-retro.db"
            subprocess.run(["bun", str(seed), str(db_path), str(project), str(other), str(args.issues)], cwd=plugin, check=True)
        finally:
            seed.unlink()

        screen = pyte.Screen(args.cols, args.rows)
        stream = pyte.ByteStream(screen)
        pid, fd = pty.fork()
        if pid == 0:
            os.chdir(project)
            os.environ.update(
                TERM="xterm-256color",
                COLUMNS=str(args.cols),
                LINES=str(args.rows),
                XDG_CONFIG_HOME=str(root / "config"),
                XDG_DATA_HOME=str(data),
                XDG_CACHE_HOME=str(root / "cache"),
                XDG_STATE_HOME=str(root / "state"),
            )
            os.execvp("opencode2", ["opencode2", "--standalone"])
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", args.rows, args.cols, 0, 0))

        def pump(seconds):
            deadline = time.monotonic() + seconds
            while time.monotonic() < deadline:
                ready, _, _ = select.select([fd], [], [], 0.05)
                if ready:
                    chunk = os.read(fd, 65536)
                    if not chunk:
                        raise OSError("TUI exited")
                    stream.feed(chunk)

        def screen_text():
            return "\n".join(line.rstrip() for line in screen.display)

        def wait_for(needle, seconds):
            deadline = time.monotonic() + seconds
            while time.monotonic() < deadline:
                if needle in screen_text():
                    return
                pump(0.2)
            raise AssertionError(f"never saw {needle!r}:\n{screen_text()}")

        try:
            wait_for("Ask anything", 45)
            os.write(fd, b"/feedback")
            pump(1.0)
            os.write(fd, f" {args.arg}".encode())
            pump(0.5)
            os.write(fd, b"\r")
            pump(2.5)
            for key in [k for k in args.keys.split(",") if k]:
                os.write(fd, KEYS.get(key, key.encode()))
                pump(0.8)
            pump(1.0)
            border = "+" + "-" * args.cols + "+"
            print(border)
            for line in screen.display:
                print("|" + line + "|")
            print(border)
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
