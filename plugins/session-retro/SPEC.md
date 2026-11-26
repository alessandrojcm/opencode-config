# Session Retro plugin — spec

Status: implemented. Reworked on 2026-11-24 from an on-demand LLM retro to
agent-reported feedback; the directory, plugin id, RPC id and database are
unchanged so existing data stays queryable.

## Goal

Collect friction in OpenCode sessions (tools that fail or surprise, missing or
stale instructions, user corrections, permission blocks, flailing, tool storms),
persist it to SQLite, and make it easy to review and fix the harness (AGENTS.md,
skills, prompts, permissions, plugins), either right away or in a later pass.

The retro design relied on the user remembering to run `/retro`, and in practice
they rarely did. Feedback is now recorded when the friction happens, by the
agent that hit it, with no user action.

## Principles

1. **Reporting costs one direct tool call.** `report_issue` is a normal tool
   (`codemode: false`), not a Code Mode catalog entry, so an agent can report
   mid-task without a `search`/`execute` round trip. It returns immediately and
   never asks the user anything.
2. **Never interrupt a turn.** No dialogs, toasts or model turns are triggered by
   a report. The TUI shows a passive footer count.
3. **No tokens beyond the tool schema and the reports themselves.** There is no
   LLM analysis pass. Deterministic rules still run on every turn for free.
4. **A failing recorder never breaks a session.** Every hook is wrapped in
   `swallow`; `report_issue` turns its own failures into a "could not record"
   result.

## Sources of friction

| `friction.source` | Written by | When |
|---|---|---|
| `agent` | `report_issue` tool | the agent decides something is harness friction |
| `rule` | `rules.ts` detectors | every closed turn |
| `llm` | (legacy) | written by the removed `/retro`; still readable |

Only `agent` rows form the review list. Rule hits are far more numerous and
noisy (thousands in the existing database), so `/feedback rules` summarises
them instead of listing them.

## `report_issue` tool

```
kind          tool_error | instruction_gap | user_correction | permission_blocked |
              missing_capability | workaround | other               (required)
what_happened what was tried, what happened, the exact error/command      (required)
severity      low | medium | high                       (optional, default medium)
why           best guess at the root cause                                (optional)
fix_target    agents_md | skill | prompt | permission | plugin | tool | none (optional)
suggested_fix concrete change that would have prevented it                (optional)
```

Mapped onto `friction`: `type = kind`, `evidence = what_happened`,
`root_cause = why`, `fix_target`, `fix_suggestion = suggested_fix`,
`source = 'agent'`, `status = 'open'`. `turn_id` is the session's open turn. If
the `session.execution.started` event has not been processed yet, the tool
opens the turn the same way `execute.after` does, because events arrive
asynchronously. Reports from subagents are always stored and the session row is
written. With `includeSubagents: false` the subagent's turns and tool calls are
still not recorded.

The tool description lists when to report (tool errors and surprises,
missing/stale/contradictory instructions, user corrections, permission or sandbox
denials, missing capabilities, retries and workarounds) and when not to
(failures that are the subject of the task, duplicates within a session).
`instructions/report-issue.md` repeats this for every agent. It is registered in
the machine-local `opencode.json` `instructions` array as
`~/.config/opencode/instructions/report-issue.md`, because relative entries
resolve against each workspace rather than the config directory. Instruction
files reload in running sessions; agent prompt files do not, which is why the
guidance is not in `prompts/build.md`.

After each report the server emits the RPC event `reported {sessionID, id}`.

## Review: `/feedback`

`/feedback` is a TUI slash command and palette entry that opens an interactive plugin page
(not a modal):

| argument | opens |
|---|---|
| (none) / `open` / `project` | open issues for the current project (`context.location`); inside a fix chat, the linked issue's project |
| `all` | open issues across every project |
| `rules` | rule hits by type over the last 7 days, as Markdown |

**Layout.** The header shows "Feedback", the scope (clipped, never wrapping) and
right-aligned counts. Terminals at least 110 columns wide get a two-pane body: an "Issues"
list at 42% width and a detail pane. Narrower terminals stack them, with the list at most
8 rows tall. The key-hint bar is pinned to the bottom and only offers actions that apply to
the selection.

**List mode.** Each issue is one row: a `▌` cursor bar, a severity dot (error, warning or
muted colour), the kind, the evidence clipped at the end (never ellipsised mid-string), the
project name in all-projects scope, and a `chat` / `resolved` / `dismissed` marker. The detail
pane is a keyed `Show`, so it re-renders when the cursor moves. It has the sections "What
happened", "Why", "Suggested fix · target", "Resolution", "Reported" and "Fix chat".

| key | action |
|---|---|
| `j`/`k`, `↑`/`↓`, `g`/`G` | move |
| `enter` | open the issue's fix chat if it still exists, otherwise compose a new one |
| `c` | compose a new fix chat even when one exists |
| `r` / `d` / `o` | resolve / dismiss (optional note) / reopen the selected issue |
| `s` | toggle the open-only and all-statuses filter |
| `p` | choose a project: this project, all projects, or any project with issues (with counts) |
| `esc` | back to the previous route |

**Compose mode.** The header reads "New fix chat · runs in <dir>", and a full-width "Prompt"
box holds a multi-line `<textarea>` pre-filled with `fixPrompt()`:
the evidence, cause and suggestion, the places a fix can live, and "show me the change
before you make it". While the editor has focus, the page's single-letter keys are
disabled, so typing never triggers resolve or dismiss. `ctrl+s` starts the chat and `esc`
returns to the list.

**Starting a fix chat** (TUI, `context.client`):
1. `session.create({title, location: {directory}, metadata: {sessionRetroIssue}})`. The
   directory comes from `fixDirectory()`: `agents_md` issues run in the issue's project,
   everything else in the OpenCode config dir (`$XDG_CONFIG_HOME/opencode`).
2. RPC `link {id, sessionID}` stores `friction.fix_session_id`. This happens first, so a
   later failure still leaves a chat the issue can reopen.
3. `session.instructions.entry.put` with key `session-retro.fix-issue` holds the issue ID
   and the rule to resolve only after the user confirms. It lives in privileged session
   context, so editing the visible prompt cannot drop it. Keys must match
   `^[a-z0-9][a-z0-9._-]*$`.
4. `session.prompt({text})` sends the edited prompt, and the TUI navigates to the session.

**Resolving from the chat.** `resolve_issue {resolution, status?: resolved|dismissed}` is a
Code Mode tool (`tools.retro.resolve_issue`). `tool.transform` is global, not per session,
and only fix chats need it; their session instruction names it. It changes only the issue
whose `fix_session_id` is the calling session, and emits `changed`. The TUI then refreshes
the footer counts and any open `/feedback` page.

Footer: `prompt.footer.status` shows "N issues reported · /feedback" for the current
session, and `home.footer.status` shows "N open issues · /feedback".

All TUI RPC calls go through `withRpcRetry`. The first request to a location the server has
not booted yet arrives before that location's plugins register and fails with
`rpc.method_not_found`. Toasts format the Promise client's plain `{type, message}`
rejections with `rpcErrorMessage`.

Theme tokens: the TUI uses `text.base|muted|faint`, `background.base`,
`background.raised.high`, `text.action.primary.base` and
`text.feedback.{error,warning,success}.base`. Action and feedback tokens are state groups,
and passing the group itself as `fg` crashes the route with
`undefined is not an object (evaluating 'e.length')`.

## RPC (`rpc.ts`, id `session-retro`)

```
issues  {status?: open|resolved|dismissed|all, projectDir?} → {issues[], projects[{project_dir, open, total}], counts}
resolve {id, status: open|resolved|dismissed, resolution?}  → {counts}   error: not_found
link    {id, sessionID}                                     → {}         error: not_found
rules   {days?}                                             → {markdown}
events:
  reported {sessionID, id}
  changed  {id, status}        // from resolve_issue in a fix chat
```

Shell access: `opencode2 api post /api/rpc/session-retro/<method> --data '{"input":{...}}'`.

## Files

```
plugins/session-retro/
  index.ts     server half: event/hook recording, report_issue, resolve_issue, retro_query, RPC
  tui.tsx      TUI half: /feedback list + compose pages, fix-chat creation, footer counts
  rpc.ts       shared RPC contract
  db.ts        bun:sqlite schema, migration and queries
  feedback.ts  issue vocabulary, /feedback parsing, footer labels, fix-chat prompt/dir/instruction, RPC retry
  rules.ts     deterministic detectors
```

## Recording (unchanged from the retro design)

| Source | Action |
|---|---|
| `session.created` / `session.renamed` | upsert `session` row |
| `session.execution.started` | open `turn` |
| `tool.hook execute.before` / `execute.after` | insert `tool_call` with duration, status, error |
| `permission.hook evaluate` (effect `ask`) → `permission.replied` / turn end | accumulate `permission_wait_ms` |
| `session.retry.scheduled`, `session.compaction.started` | bump counters |
| `session.usage.recorded`, `session.step.ended` | tokens, cost, steps |
| `session.execution.{succeeded,failed,interrupted}` | close `turn`, run `rules.ts`, insert `friction(source=rule)` |

### Rule detectors (`rules.ts`)

| type | condition |
|---|---|
| `flailing` | same tool + same input hash ≥ 3 in one turn |
| `blind_retry` | shell exits non-zero and the next shell input hash is identical |
| `tool_storm` | tool calls in turn > max(20, p90 for this agent over history) |
| `blocked` | `permission_wait_ms` > 60 000 |
| `interrupted` | outcome = interrupted |
| `provider_retry` | retries > 0 (severity low, tagged not-harness) |
| `compaction` | compactions > 0 |
| `shell_for_search` | shell input matches `\b(rg|grep|ast-grep|sg|find)\b` while tools `grep`/`glob`/`astgrep_*` exist |

## SQLite (`db.ts`)

Path: `options.dbPath`, otherwise `$XDG_DATA_HOME/opencode/session-retro.db`
(`~/.local/share/opencode/session-retro.db`). WAL mode.

```sql
session   (id PK, parent_id, project_dir, agent, model, title, first_seen, last_seen)
turn      (id PK, session_id, idx, started, ended, outcome, steps, tool_calls,
           tokens_in, tokens_out, tokens_reasoning, cost, permission_wait_ms,
           retries, compactions)
tool_call (id PK, turn_id, seq, tool, input_hash, input_summary, duration_ms, status, error)
friction  (id PK, session_id, turn_id, source, type, severity, evidence,
           root_cause, fix_target, fix_suggestion, run_id, created,
           status default 'open', resolution, resolved_at, fix_session_id)

views: v_open_issues, v_worst_sessions, v_tool_error_rates, v_friction_by_type, v_harness_fixes
```

`status`, `resolution`, `resolved_at` and `fix_session_id` were added in place: `migrate()` checks
`pragma table_info` and runs `alter table … add column` only for missing
columns. Pre-existing rule and llm rows default to `open`, but they never
appear in the issue list because it filters `source = 'agent'`. Databases from
the retro era keep `retro_run` and `policy`, and nothing reads or writes them.
New databases do not create them.

`retro_query` (namespace `retro`, Code Mode) runs a single read-only
`SELECT`/`WITH` on a `readonly` + `query_only` connection.

## Options (`opencode.json`, optional)

```jsonc
{ "package": "./plugins/session-retro",
  "options": { "includeSubagents": true, "dbPath": null } }
```

## Implementation notes

- **Location filtering.** The server instantiates the plugin once per open project and
  every instance sees the global event stream, so each instance records only the
  sessions whose location matches `ctx.location.directory`.
- **Bun-only runtime.** No `node:*` imports. `openDb` is async and creates the parent
  directory with a guarded `Bun.write(path, "")`; a zero-byte file is a valid
  empty SQLite database.
- **Hooks never throw.** An unhandled hook error aborts every tool call in the session.
- **Views are dropped and recreated** on migrate so definition changes reach existing
  databases. Indexes on added columns are created after the column migration.
- **`retro_query` guard** checks only the first keyword and that there is a single
  statement; the readonly connection is what actually blocks writes, including a
  CTE-wrapped `delete`.
- **TUI.** `/feedback` is a keymap slash command mounted from the `app` slot, because
  `keymap.layer()` needs a Solid owner. Output renders on a plugin route, not as a
  `session.synthetic` message, which can leave blank inbox rows. A bare
  `/feedback` followed by Enter only completes the command, because it accepts
  arguments, so the integration test types `/feedback open`.

## Verification

1. `bun test plugins/session-retro/` (db, feedback, rules).
2. The `bunx tsc --noEmit …` command in the repository AGENTS.md.
3. `uv run --with pyte python plugins/session-retro/tui.integration.py` seeds one issue in a fresh TUI,
   then checks the list and detail pane, the `s` toggle, compose mode (typing page-key
   letters edits the prompt), and `ctrl+s`. The issue must get a `fix_session_id`, the
   chat must open, the reopened list must show `● chat`, and the rules page must render.
4. Layout: `uv run --with pyte python plugins/session-retro/tui.snapshot.py --cols 150 --rows 40
   [--issues N] [--arg all] [--keys j,enter]` seeds realistic issues and prints the rendered
   screen grid through a VT100 emulator. Check wide and narrow (96-column) sizes, the
   compose view, all-projects scope with `s`, and `--issues 0`. Text-presence assertions in
   the integration test do not catch layout bugs.
5. End to end, in isolation:
   `XDG_CONFIG_HOME=<tmp> XDG_DATA_HOME=<tmp> opencode2 --standalone run --archived …`
   with the plugin's `dbPath` pointing at a temp file, asking the model to call
   `report_issue`. The `friction` row must have `source = 'agent'` and a
   `turn_id` that matches the session's turn.

## Out of scope

- Dedupe of the same issue across sessions.
- Auto-editing AGENTS.md or skills from reported issues.
- Resolving an issue from a session that was not opened for it.
