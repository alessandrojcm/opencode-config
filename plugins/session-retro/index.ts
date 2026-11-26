import { Plugin } from "@opencode/plugin/effect";
import type { Session } from "@opencode/schema/session";
import { Cause, Effect, Schema, Stream } from "effect";
import { openDb, type Db, type Outcome } from "./db.ts";
import { FIX_TARGETS, ISSUE_KIND_HELP, ISSUE_KINDS, SEVERITIES, formatRuleSummary } from "./feedback.ts";
import { SessionRetro, type ChangedEvent, type ReportedEvent } from "./rpc.ts";
import { detect, hashInput, summarizeInput } from "./rules.ts";

type Options = {
  /** Record subagent sessions' turns and tool calls (default true). Reported issues are always recorded. */
  includeSubagents?: boolean;
  dbPath?: string | null;
};

type SessionState = {
  turnId?: string;
  toolStart: Map<string, number>;
  permissionAsk: Map<string, number>;
  agent?: string;
};

type EventData = {
  sessionID: string;
  parentID?: string;
  location?: { directory?: string };
  agent?: string;
  model?: { providerID: string; id: string };
  title?: string;
  tokens?: { input?: number; output?: number; reasoning?: number };
  cost?: number;
};
type RetroEvent = { type: string; location?: { directory: string }; data: EventData };

function defaultDbPath(): string {
  const xdg = Bun.env.XDG_DATA_HOME;
  const base = xdg && xdg.length > 0 ? xdg : `${Bun.env.HOME ?? "."}/.local/share`;
  return `${base.replace(/\/+$/, "")}/opencode/session-retro.db`;
}

function errorMessage(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  return Schema.is(Schema.String)(cause) ? cause : JSON.stringify(cause);
}

const QueryInput = Schema.Struct({
  sql: Schema.String.annotate({
    description: "A single read-only SELECT or WITH statement against retro.db. Tables: session, turn, tool_call, friction (source = 'rule' | 'agent' | legacy 'llm'; status = 'open' | 'resolved' | 'dismissed'). Views: v_open_issues, v_worst_sessions, v_tool_error_rates, v_friction_by_type, v_harness_fixes.",
  }),
});

const ReportInput = Schema.Struct({
  kind: Schema.Literals(ISSUE_KINDS).annotate({
    description: ISSUE_KINDS.map((k) => `${k}: ${ISSUE_KIND_HELP[k]}`).join("; "),
  }),
  what_happened: Schema.String.annotate({
    description: "One or two sentences: what you tried, what happened instead, and the exact error or command if there was one.",
  }),
  severity: Schema.optional(Schema.Literals(SEVERITIES)).annotate({
    description: "low = minor detour, medium = cost real time or tokens (default), high = blocked you or produced a wrong result.",
  }),
  why: Schema.optional(Schema.String).annotate({ description: "Your best guess at the root cause, if you have one." }),
  fix_target: Schema.optional(Schema.Literals(FIX_TARGETS)).annotate({
    description: "Where a fix most likely belongs in the harness.",
  }),
  suggested_fix: Schema.optional(Schema.String).annotate({ description: "A concrete change that would have prevented this." }),
});

const ResolveInput = Schema.Struct({
  resolution: Schema.String.annotate({ description: "One sentence on what changed (or why no fix is needed)." }),
  status: Schema.optional(Schema.Literals(["resolved", "dismissed"])).annotate({
    description: "resolved (default) once the fix is in; dismissed when the user decides no fix is needed.",
  }),
});

const REPORT_DESCRIPTION = [
  "Report friction in the agent harness so it can be fixed later. Call it as soon as you hit the problem, then carry on with the task; it returns immediately and does not ask the user anything.",
  "Report when: a tool, CLI, MCP server or plugin errors or behaves unexpectedly; an instruction (AGENTS.md, skill, prompt) is missing, stale or contradictory; the user corrects you; a permission or sandbox rule blocks you; you need a capability that is not there; or you retry or work around something.",
  "A user correction counts even while you are fixing it as part of the task, including review comments on your own output (for example 'remove that comment', 'don't use ticket names', 'DRY this'): it means guidance was missing, so report it as user_correction and put the missing rule in suggested_fix.",
  "Do not report failures that are the subject of the task itself (for example a failing test you were asked to fix), or the same problem twice in one session.",
].join(" ");

export default Plugin.define({
  id: "session-retro",
  effect: (ctx) =>
    Effect.gen(function* () {
      // SAFETY: OpenCode validates plugin options from opencode.json before plugin setup.
      const options = ctx.options as Options;
      const includeSubagents = options.includeSubagents !== false;
      const dbPath = options.dbPath && options.dbPath.length > 0 ? options.dbPath : defaultDbPath();

      const db: Db = yield* Effect.acquireRelease(
        Effect.promise(() => openDb(dbPath)),
        (d) => Effect.sync(() => d.close()),
      );

      const here = ctx.location.directory;
      const state = new Map<string, SessionState>();
      const ignored = new Set<string>(); // subagent sessions when includeSubagents=false
      // Effective tool ids visible to agents; refreshed whenever the tool registry is rebuilt.
      const knownTools = new Set<string>();

      const stateFor = (sessionID: string): SessionState => {
        let s = state.get(sessionID);
        if (!s) {
          s = { toolStart: new Map(), permissionAsk: new Map() };
          state.set(sessionID, s);
        }
        return s;
      };

      /** Cached open turn for a session, validated against the DB so external edits cannot leave a dangling id. */
      const liveTurn = (sessionID: string): string | undefined => {
        const s = stateFor(sessionID);
        if (s.turnId && db.turn(s.turnId)?.ended === null) return s.turnId;
        s.turnId = db.currentTurn(sessionID);
        return s.turnId;
      };

      const swallow =
        (label: string) =>
        <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<void, never, R> =>
          effect.pipe(
            Effect.asVoid,
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logWarning(`session-retro: ${label} failed`, Cause.pretty(cause)),
            ),
          );
      // SAFETY: Session.ID is a branded string and OpenCode session ids are passed through unchanged.
      const sid = (id: string) => id as Session.ID;

      // ---------- session bookkeeping ----------

      // `force` writes the session row even for an ignored subagent (explicit issue reports); the
      // subagent stays in `ignored`, so its turns and tool calls are still not recorded.
      const ensureSession = Effect.fn("retro.ensureSession")(function* (sessionID: string, force = false) {
        const known = db.session(sessionID);
        if (known) {
          if (!includeSubagents && known.parent_id) {
            ignored.add(sessionID);
            return force;
          }
          return true;
        }
        const info = yield* ctx.session.get({ sessionID: sid(sessionID) }).pipe(Effect.option);
        if (info._tag === "None") return false;
        const s = info.value;
        const skip = !includeSubagents && Boolean(s.parentID);
        if (skip) ignored.add(sessionID);
        if (skip && !force) return false;
        db.upsertSession({
          id: s.id,
          parentId: s.parentID ?? null,
          projectDir: s.location.directory,
          agent: s.agent ?? null,
          model: s.model ? `${s.model.providerID}/${s.model.id}` : null,
          title: s.title ?? null,
          now: Date.now(),
        });
        stateFor(sessionID).agent = s.agent;
        return true;
      });

      const tracked = (sessionID: string) => {
        if (ignored.has(sessionID)) return false;
        const row = db.session(sessionID);
        return row === undefined || row.project_dir === here;
      };

      // ---------- turn lifecycle ----------

      const onTurnStarted = Effect.fn("retro.turnStarted")(function* (sessionID: string) {
        if (!(yield* ensureSession(sessionID))) return;
        const s = stateFor(sessionID);
        s.turnId = db.openTurn(sessionID, Date.now());
        db.touchSession(sessionID, Date.now());
      });

      const flushPermissionWaits = (s: SessionState, turnId: string) => {
        const now = Date.now();
        for (const [, t0] of s.permissionAsk) db.addPermissionWait(turnId, now - t0);
        s.permissionAsk.clear();
      };

      const onTurnEnded = (sessionID: string, outcome: Outcome) =>
        Effect.sync(() => {
          if (!tracked(sessionID)) return;
          const s = stateFor(sessionID);
          const turnId = liveTurn(sessionID);
          if (!turnId) return;
          flushPermissionWaits(s, turnId);
          s.toolStart.clear();
          db.closeTurn(turnId, outcome, Date.now());
          s.turnId = undefined;

          const turn = db.turn(turnId);
          if (turn) {
            const calls = db.toolCalls(turnId);
            const tools = knownTools;
            const agent = s.agent ?? db.session(sessionID)?.agent ?? "";
            const findings = detect(turn, calls, { agentP90: agent ? db.toolCallsP90ForAgent(agent) : undefined, availableTools: tools });
            for (const f of findings) {
              db.insertFriction({ sessionId: sessionID, turnId, source: "rule", type: f.type, severity: f.severity, evidence: f.evidence, fixTarget: f.fixTarget });
            }
          }
        });

      // ---------- hooks ----------

      // Every hook is wrapped in `swallow`: a recording failure must never abort the agent's tool
      // call or permission evaluation (spec principle 2). An unwrapped throw here blocks every tool.
      yield* ctx.tool.hook("execute.before", (event) =>
        Effect.sync(() => {
          if (!tracked(event.sessionID)) return;
          stateFor(event.sessionID).toolStart.set(event.id, Date.now());
        }).pipe(swallow("tool.execute.before")),
      );

      yield* ctx.tool.hook("execute.after", (event) =>
        Effect.gen(function* () {
          if (!tracked(event.sessionID)) return;
          if (!(yield* ensureSession(event.sessionID))) return;
          const s = stateFor(event.sessionID);
          const t0 = s.toolStart.get(event.id);
          s.toolStart.delete(event.id);
          const turnId = liveTurn(event.sessionID) ?? db.openTurn(event.sessionID, t0 ?? Date.now());
          s.turnId = turnId;
          s.agent = event.agent;
          // SAFETY: OpenCode tool inputs are JSON-serializable values by the tool-call contract.
          const input = event.input as import("./rules.ts").JsonValue;
          db.insertToolCall({
            id: event.id,
            turnId,
            tool: event.tool,
            inputHash: hashInput(input),
            inputSummary: summarizeInput(event.tool, input),
            durationMs: t0 === undefined ? null : Date.now() - t0,
            status: event.status,
            error: event.status === "error" ? event.error.message : undefined,
          });
        }).pipe(swallow("tool.execute.after")),
      );

      yield* ctx.permission.hook("evaluate", (event) =>
        Effect.sync(() => {
          if (event.effect !== "ask" || !tracked(event.sessionID)) return;
          const key = event.source?.type === "tool" ? event.source.id : `${event.action}:${event.resources.join(",")}`;
          stateFor(event.sessionID).permissionAsk.set(key, Date.now());
        }).pipe(swallow("permission.evaluate")),
      );

      // ---------- events ----------

      // The plugin is instantiated once per location and every instance sees the global event
      // stream. Only the instance whose location owns the session records it, so counters are not
      // multiplied by the number of open projects.
      const ownsEvent = (event: RetroEvent): boolean => {
        const data = event.data;
        const dir = event.location?.directory ?? data?.location?.directory ?? (data?.sessionID ? db.session(data.sessionID)?.project_dir : undefined);
        return dir === undefined ? false : dir === here;
      };

      const handleEvent = (event: RetroEvent) =>
        Effect.gen(function* () {
          if (!ownsEvent(event)) return;
          const data = event.data;
          switch (event.type) {
            case "session.created": {
              if (!includeSubagents && data.parentID) {
                ignored.add(data.sessionID);
                return;
              }
              db.upsertSession({
                id: data.sessionID,
                parentId: data.parentID ?? null,
                projectDir: data.location?.directory ?? ctx.location.directory,
                agent: data.agent ?? null,
                model: data.model ? `${data.model.providerID}/${data.model.id}` : null,
                title: data.title ?? null,
                now: Date.now(),
              });
              if (data.agent) stateFor(data.sessionID).agent = data.agent;
              return;
            }
            case "session.renamed": {
              if (db.session(data.sessionID)) db.upsertSession({ id: data.sessionID, projectDir: db.session(data.sessionID)!.project_dir, title: data.title, now: Date.now() });
              return;
            }
            case "session.execution.started":
              return yield* onTurnStarted(data.sessionID);
            case "session.execution.succeeded":
              return yield* onTurnEnded(data.sessionID, "succeeded");
            case "session.execution.failed":
              return yield* onTurnEnded(data.sessionID, "failed");
            case "session.execution.interrupted":
              return yield* onTurnEnded(data.sessionID, "interrupted");
            case "session.retry.scheduled": {
              const t = liveTurn(data.sessionID);
              if (t) db.bumpTurn(t, "retries");
              return;
            }
            case "session.compaction.started": {
              const t = liveTurn(data.sessionID);
              if (t) db.bumpTurn(t, "compactions");
              return;
            }
            case "session.usage.recorded": {
              // Title/compaction usage attributed to the turn it happened in (no step increment).
              if (!tracked(data.sessionID)) return;
              const t = liveTurn(data.sessionID);
              if (t && data.tokens) {
                db.recordUsage(t, { tokensIn: data.tokens.input ?? 0, tokensOut: data.tokens.output ?? 0, tokensReasoning: data.tokens.reasoning ?? 0, cost: data.cost ?? 0 });
              }
              return;
            }
            case "session.step.ended": {
              if (!tracked(data.sessionID)) return;
              const t = liveTurn(data.sessionID);
              if (t && data.tokens) {
                db.recordStep(t, { tokensIn: data.tokens.input ?? 0, tokensOut: data.tokens.output ?? 0, tokensReasoning: data.tokens.reasoning ?? 0, cost: data.cost ?? 0 });
              }
              return;
            }
            case "permission.replied": {
              const s = state.get(data.sessionID);
              if (!s) return;
              // Requests are keyed by tool call id when sourced from a tool; fall back to flushing all.
              const turnId = liveTurn(data.sessionID);
              if (!turnId) return;
              const now = Date.now();
              for (const [k, t0] of s.permissionAsk) {
                db.addPermissionWait(turnId, now - t0);
                s.permissionAsk.delete(k);
              }
              return;
            }
            case "session.deleted": {
              state.delete(data.sessionID);
              return;
            }
          }
        }).pipe(swallow(`event ${event.type}`));

      yield* ctx.event
        .subscribe()
        .pipe(
          Stream.runForEach((event) => {
            // SAFETY: OpenCode emits documented event objects; the fields consumed by RetroEvent are event payload fields.
            return handleEvent(event as RetroEvent);
          }),
          swallow("event stream"),
          Effect.forkScoped,
        );

      // ---------- RPC ----------

      let emitReported: ((data: ReportedEvent) => Effect.Effect<void, unknown>) | undefined;
      let emitChanged: ((data: ChangedEvent) => Effect.Effect<void, unknown>) | undefined;

      const registration = yield* ctx.rpc.register(SessionRetro, {
        issues: (input) =>
          Effect.sync(() => {
            // SAFETY: SessionRetro validates RPC input against the issues schema.
            const { status, projectDir } = input as { status?: "open" | "resolved" | "dismissed" | "all"; projectDir?: string };
            return {
              issues: db.issues({ status: status ?? "open", projectDir }),
              projects: db.issueProjects(),
              counts: db.openIssueCounts(),
            };
          }),
        resolve: (input, call) =>
          Effect.gen(function* () {
            // SAFETY: SessionRetro validates RPC input against the resolve schema and status enum.
            const { id, status, resolution } = input as { id: string; status: "open" | "resolved" | "dismissed"; resolution?: string };
            if (!db.setIssueStatus(id, status, resolution)) {
              const message = `no reported issue ${id}`;
              return yield* Effect.fail(call.error("not_found", message, { message }));
            }
            return { counts: db.openIssueCounts() };
          }),
        link: (input, call) =>
          Effect.gen(function* () {
            // SAFETY: SessionRetro validates RPC input against the link schema.
            const { id, sessionID } = input as { id: string; sessionID: string };
            if (!db.linkFixSession(id, sessionID)) {
              const message = `no reported issue ${id}`;
              return yield* Effect.fail(call.error("not_found", message, { message }));
            }
            return {};
          }),
        rules: (input) =>
          Effect.sync(() => {
            // SAFETY: SessionRetro validates RPC input against the rules schema.
            const { days } = input as { days?: number };
            const window = days && days > 0 ? days : 7;
            return { markdown: formatRuleSummary(db.ruleSummary(Date.now() - window * 86_400_000), window) };
          }),
      }).pipe(Effect.orDie);
      emitReported = (data) => registration.events.emit("reported", data);
      emitChanged = (data) => registration.events.emit("changed", data);

      // ---------- tools ----------

      yield* ctx.tool.transform((draft) => {
        knownTools.clear();
        for (const t of draft.list()) knownTools.add(t.id);

        // A direct tool, not a Code Mode catalog entry: reporting must cost one call, mid-task.
        draft.add({
          name: "report_issue",
          description: REPORT_DESCRIPTION,
          input: ReportInput,
          options: { codemode: false },
          execute: (input, tool) =>
            Effect.gen(function* () {
              yield* ensureSession(tool.sessionID, true);
              // Events arrive asynchronously, so the turn may not be open yet; open it the same way
              // execute.after does. Ignored subagents get no turn rows.
              const s = stateFor(tool.sessionID);
              const turnId = tracked(tool.sessionID) ? (liveTurn(tool.sessionID) ?? (s.turnId = db.openTurn(tool.sessionID, Date.now()))) : null;
              const id = db.insertFriction({
                sessionId: tool.sessionID,
                turnId,
                source: "agent",
                type: input.kind,
                severity: input.severity ?? "medium",
                evidence: input.what_happened,
                rootCause: input.why,
                fixTarget: input.fix_target,
                fixSuggestion: input.suggested_fix,
              });
              if (emitReported) yield* emitReported({ sessionID: tool.sessionID, id }).pipe(swallow("emit reported"));
              return { content: `Recorded issue ${id}. Continue with the task.`, metadata: { title: `issue: ${input.kind}`, id } };
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.succeed({
                  content: `Could not record the issue (${Cause.pretty(cause).split("\n")[0]}). Continue with the task.`,
                  metadata: { title: "issue not recorded", error: true },
                }),
              ),
            ),
        });

        // Code Mode, not direct: only fix chats opened from /feedback need it, and their
        // session instruction names it, so it costs nothing in every other session.
        draft.add({
          name: "resolve_issue",
          description:
            "Mark the reported harness issue linked to this fix session as resolved (or dismissed). Only call it after the user confirms the fix is done. Fails when the session was not opened from /feedback for an issue.",
          input: ResolveInput,
          options: { namespace: "retro", codemode: true },
          execute: ({ resolution, status }, tool) =>
            Effect.gen(function* () {
              const issue = db.issueForFixSession(tool.sessionID);
              if (!issue) {
                return { content: "No reported issue is linked to this session; nothing was changed.", metadata: { title: "resolve issue", error: true } };
              }
              const next = status ?? "resolved";
              db.setIssueStatus(issue.id, next, resolution);
              if (emitChanged) yield* emitChanged({ id: issue.id, status: next }).pipe(swallow("emit changed"));
              return { content: `Marked issue ${issue.id} as ${next}.`, metadata: { title: `issue ${next}`, id: issue.id } };
            }),
        });

        draft.add({
          name: "retro_query",
          description:
            "Run a read-only SQL SELECT against the session-retro SQLite database of turns, tool calls, rule-detected friction and agent-reported issues. Useful for finding harness (AGENTS.md/skill/prompt/permission) improvements from data. Try `select * from v_open_issues limit 20`.",
          input: QueryInput,
          options: { namespace: "retro", codemode: true },
          execute: ({ sql }) =>
            Effect.gen(function* () {
              const ro = yield* Effect.promise(() => openDb(dbPath, { readonly: true }));
              try {
                const rows = ro.readonlyQuery(sql);
                return { content: JSON.stringify(rows, null, 2), metadata: { title: "retro query", rows: rows.length } };
              } catch (e) {
                return { content: `Query error: ${errorMessage(e)}`, metadata: { title: "retro query", error: true } };
              } finally {
                ro.close();
              }
            }),
        });
      });

      // On unload, flush in-memory permission waits and bump last_seen. Open turns are left open on
      // purpose: an unload is not an outcome, and closing them as "interrupted" would be a false signal.
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          const now = Date.now();
          for (const [sessionID, s] of state) {
            const turnId = liveTurn(sessionID);
            if (!turnId) continue;
            flushPermissionWaits(s, turnId);
            db.touchSession(sessionID, now);
          }
        }),
      );
    }),
});
