import type { IssueRow, RuleSummaryRow } from "./db.ts";

export const FIX_TARGETS = ["agents_md", "skill", "prompt", "permission", "plugin", "tool", "none"] as const;
export type FixTarget = (typeof FIX_TARGETS)[number];
export const ISSUE_STATUSES = ["open", "resolved", "dismissed"] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];
export const SEVERITIES = ["low", "medium", "high"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/**
 * The Promise RPC client rejects with a plain `{type, message}` Failure, not an Error, so
 * `String(e)` renders "[object Object]".
 */
export function rpcErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (isRecord(error) && typeof error.message === "string") {
    return typeof error.type === "string" ? `${error.message} (${error.type})` : error.message;
  }
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

/**
 * The first RPC to a location the server has not booted yet arrives before that location's
 * plugins register their handlers and fails with `rpc.method_not_found`; the next call works.
 */
export function isTransientRpcError(error: unknown): boolean {
  return isRecord(error) && (error.type === "rpc.method_not_found" || error.type === "rpc.unavailable");
}

export const RPC_RETRY_DELAYS_MS: readonly number[] = [150, 300, 600, 1200, 2000];

export async function withRpcRetry<A>(
  call: () => Promise<A>,
  options: { delays?: readonly number[]; sleep?: (ms: number) => Promise<void> } = {},
): Promise<A> {
  const delays = options.delays ?? RPC_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      const delay = delays[attempt];
      if (delay === undefined || !isTransientRpcError(error)) throw error;
      await sleep(delay);
    }
  }
}

/** What went wrong, from the reporting agent's point of view. Stored in `friction.type`. */
export const ISSUE_KINDS = [
  "tool_error",
  "instruction_gap",
  "user_correction",
  "permission_blocked",
  "missing_capability",
  "workaround",
  "other",
] as const;
export type IssueKind = (typeof ISSUE_KINDS)[number];

/** Shown to the model in the tool description so it can pick a kind without guessing. */
export const ISSUE_KIND_HELP: Record<IssueKind, string> = {
  tool_error: "a tool, CLI, MCP server or plugin failed or behaved differently from its docs or your expectation",
  instruction_gap: "AGENTS.md, a skill or the prompt was missing, stale, ambiguous or contradictory",
  user_correction: "the user corrected or redirected you",
  permission_blocked: "a permission rule or the sandbox denied something you needed",
  missing_capability: "you needed a tool, access or information that was not available",
  workaround: "you had to retry, guess or work around something to keep going",
  other: "anything else that slowed you down",
};

export type FeedbackCommand =
  | { kind: "project" }
  | { kind: "all" }
  | { kind: "rules" }
  | { kind: "unknown"; arg: string };

const VERBS: Record<string, Exclude<FeedbackCommand, { kind: "unknown" }>["kind"]> = {
  project: "project",
  open: "project",
  all: "all",
  rules: "rules",
};

/** `/feedback` → current project; `all` → every project; `rules` → rule-hit summary. */
export function parseFeedbackCommand(input?: string): FeedbackCommand {
  const arg = (input ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (arg === "") return { kind: "project" };
  const kind = VERBS[arg];
  return kind ? { kind } : { kind: "unknown", arg };
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

export function promptIssueLabel(sessionID: string | undefined, counts: Readonly<Record<string, number>>): string | undefined {
  const n = sessionID ? (counts[sessionID] ?? 0) : 0;
  if (n <= 0) return undefined;
  return `${plural(n, "issue")} reported · /feedback`;
}

export function homeIssueLabel(counts: Readonly<Record<string, number>>): string | undefined {
  const n = Object.values(counts).reduce((a, b) => a + b, 0);
  if (n <= 0) return undefined;
  return `${plural(n, "open issue")} · /feedback`;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function date(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16).replace("T", " ");
}

/** Short one-line label for picking an issue in a select dialog. */
export function issueTitle(issue: IssueRow): string {
  const text = oneLine(issue.evidence ?? "");
  return `${issue.severity.toUpperCase()} · ${issue.type} · ${text.length > 80 ? `${text.slice(0, 79)}…` : text}`;
}

export function formatRuleSummary(rows: ReadonlyArray<RuleSummaryRow>, days: number): string {
  const lines = [`# Rule hits (last ${days} days)`, ""];
  if (rows.length === 0) return [...lines, "No rule hits recorded."].join("\n");
  lines.push("| type | hits | sessions | last |", "| --- | --- | --- | --- |");
  for (const row of rows) lines.push(`| ${row.type} | ${row.n} | ${row.sessions} | ${date(row.last)} |`);
  lines.push("", "Rule hits are detected automatically and are not part of the issue list.");
  return lines.join("\n");
}

// ---------- fix sessions ----------

export function configDir(env: Readonly<Record<string, string | undefined>> = Bun.env): string {
  const base = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.length > 0 ? env.XDG_CONFIG_HOME : `${env.HOME ?? "~"}/.config`;
  return `${base.replace(/\/+$/, "")}/opencode`;
}

/** Shortens a path under HOME to `~/…` for display. */
export function displayPath(path: string, home = Bun.env.HOME): string {
  if (home && (path === home || path.startsWith(`${home}/`))) return `~${path.slice(home.length)}`;
  return path;
}

/**
 * Where a fix chat runs: AGENTS.md issues usually belong to the project's own guidance, so they
 * run in the project the issue was reported from. Everything else (prompts, skills, plugins,
 * tools, permissions) lives in the OpenCode config directory.
 */
export function fixDirectory(issue: Pick<IssueRow, "fix_target" | "project_dir">, harnessDir: string): string {
  if (issue.fix_target === "agents_md" && issue.project_dir) return issue.project_dir;
  return harnessDir;
}

export function fixSessionTitle(issue: Pick<IssueRow, "type" | "evidence">): string {
  const text = oneLine(issue.evidence ?? "");
  return `Fix ${issue.type}: ${text.length > 60 ? `${text.slice(0, 59)}…` : text}`;
}

/** Editable first message of a fix chat. */
export function fixPrompt(issue: IssueRow, harnessDir: string): string {
  const where = [
    issue.project_dir ? `project ${displayPath(issue.project_dir)}` : undefined,
    issue.session_title ? `session "${oneLine(issue.session_title)}"` : undefined,
    issue.turn_idx !== null ? `turn ${issue.turn_idx + 1}` : undefined,
  ].filter((part) => part !== undefined);
  const lines = [
    `An agent reported this harness issue (${issue.severity} ${issue.type}${where.length ? `, ${where.join(", ")}` : ""}):`,
    "",
    oneLine(issue.evidence ?? ""),
  ];
  if (issue.root_cause) lines.push("", `Why: ${oneLine(issue.root_cause)}`);
  if (issue.fix_suggestion || issue.fix_target) {
    lines.push("", `Suggested fix${issue.fix_target ? ` (${issue.fix_target})` : ""}: ${oneLine(issue.fix_suggestion ?? "none given")}`);
  }
  const guidance = [`the OpenCode config in ${displayPath(harnessDir)}`];
  if (issue.project_dir && issue.project_dir !== harnessDir) guidance.push(`the project's AGENTS.md in ${displayPath(issue.project_dir)}`);
  lines.push(
    "",
    `Find the root cause and propose the smallest durable fix in ${guidance.join(" or ")}. Show me the change before you make it.`,
  );
  return lines.join("\n");
}

/** Instruction-entry keys must match ^[a-z0-9][a-z0-9._-]*$ (no slashes). */
export const FIX_INSTRUCTION_KEY = "session-retro.fix-issue";

/** Session-scoped instruction for a fix chat; survives edits to the visible prompt. */
export function fixInstruction(issue: Pick<IssueRow, "id" | "type">): string {
  return [
    `This session works on reported harness issue ${issue.id} (${issue.type}).`,
    "When the user confirms the fix is done, mark it with the Code Mode tool `tools.retro.resolve_issue({ resolution })`, where resolution says what changed in one sentence.",
    "Pass `status: \"dismissed\"` instead if the user decides it needs no fix. Never resolve it without the user's confirmation.",
  ].join(" ");
}
