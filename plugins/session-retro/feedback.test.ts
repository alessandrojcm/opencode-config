import { describe, expect, test } from "bun:test";
import type { IssueRow } from "./db.ts";
import {
  configDir,
  displayPath,
  FIX_INSTRUCTION_KEY,
  fixDirectory,
  fixInstruction,
  fixPrompt,
  fixSessionTitle,
  formatRuleSummary,
  homeIssueLabel,
  ISSUE_KIND_HELP,
  ISSUE_KINDS,
  issueTitle,
  parseFeedbackCommand,
  promptIssueLabel,
  rpcErrorMessage,
  withRpcRetry,
} from "./feedback.ts";

const issue = (over: Partial<IssueRow> = {}): IssueRow => ({
  id: "fr_1",
  session_id: "ses_1",
  turn_id: "turn_1",
  source: "agent",
  type: "tool_error",
  severity: "high",
  evidence: "grep exited 2 on `foo|bar`",
  root_cause: "pattern not quoted",
  fix_target: "tool",
  fix_suggestion: "quote patterns",
  run_id: null,
  created: Date.parse("2026-11-24T10:00:00Z"),
  status: "open",
  resolution: null,
  resolved_at: null,
  fix_session_id: null,
  session_title: "Refactor plugin",
  project_dir: "/work/p",
  turn_idx: 2,
  ...over,
});

describe("parseFeedbackCommand", () => {
  test("empty input is the current project; all and rules are recognised; unknown words are rejected", () => {
    expect(parseFeedbackCommand()).toEqual({ kind: "project" });
    expect(parseFeedbackCommand("  ")).toEqual({ kind: "project" });
    expect(parseFeedbackCommand("open")).toEqual({ kind: "project" });
    expect(parseFeedbackCommand("ALL extra")).toEqual({ kind: "all" });
    expect(parseFeedbackCommand("rules")).toEqual({ kind: "rules" });
    expect(parseFeedbackCommand("session")).toEqual({ kind: "unknown", arg: "session" });
  });
});

describe("footer labels", () => {
  test("prompt footer shows only the current session's open count", () => {
    expect(promptIssueLabel(undefined, { s: 1 })).toBeUndefined();
    expect(promptIssueLabel("other", { s: 1 })).toBeUndefined();
    expect(promptIssueLabel("s", { s: 1 })).toBe("1 issue reported · /feedback");
    expect(promptIssueLabel("s", { s: 3 })).toBe("3 issues reported · /feedback");
  });

  test("home footer sums open issues across sessions", () => {
    expect(homeIssueLabel({})).toBeUndefined();
    expect(homeIssueLabel({ a: 1 })).toBe("1 open issue · /feedback");
    expect(homeIssueLabel({ a: 1, b: 2 })).toBe("3 open issues · /feedback");
  });
});

describe("issueTitle", () => {
  test("issueTitle is a single bounded line", () => {
    const title = issueTitle(issue({ evidence: `line one\n${"x".repeat(200)}` }));
    expect(title).not.toContain("\n");
    expect(title.length).toBeLessThan(110);
    expect(title.startsWith("HIGH · tool_error · line one")).toBe(true);
  });
});

test("every issue kind has help text for the tool description", () => {
  for (const kind of ISSUE_KINDS) expect(ISSUE_KIND_HELP[kind].length).toBeGreaterThan(10);
});

test("formatRuleSummary renders a table or an empty note", () => {
  expect(formatRuleSummary([], 7)).toContain("No rule hits recorded.");
  const md = formatRuleSummary([{ type: "flailing", n: 4, sessions: 2, last: 0 }], 7);
  expect(md).toContain("| flailing | 4 | 2 |");
});

describe("RPC errors", () => {
  const notFound = { type: "rpc.method_not_found", message: "Unknown RPC method: session-retro.issues" };

  test("plain Failure objects render their message instead of [object Object]", () => {
    expect(rpcErrorMessage(notFound)).toBe("Unknown RPC method: session-retro.issues (rpc.method_not_found)");
    expect(rpcErrorMessage({ message: "boom" })).toBe("boom");
    expect(rpcErrorMessage(new Error("e"))).toBe("e");
    expect(rpcErrorMessage("s")).toBe("s");
    expect(rpcErrorMessage({ a: 1 })).toBe('{"a":1}');
  });

  test("retries a cold-location method_not_found until the handler is registered", async () => {
    const slept: number[] = [];
    let calls = 0;
    const result = await withRpcRetry(
      async () => {
        calls++;
        if (calls < 3) throw notFound;
        return "ok";
      },
      { delays: [1, 2, 3], sleep: async (ms) => void slept.push(ms) },
    );
    expect(result).toBe("ok");
    expect(slept).toEqual([1, 2]);
  });

  test("does not retry handler errors and gives up after the last delay", async () => {
    let calls = 0;
    const handler = { type: "not_found", message: "no reported issue x" };
    await expect(withRpcRetry(async () => { calls++; throw handler; }, { delays: [1, 1], sleep: async () => {} })).rejects.toBe(handler);
    expect(calls).toBe(1);
    calls = 0;
    await expect(withRpcRetry(async () => { calls++; throw notFound; }, { delays: [1, 1], sleep: async () => {} })).rejects.toBe(notFound);
    expect(calls).toBe(3);
  });
});

describe("fix chats", () => {
  test("config dir honours XDG_CONFIG_HOME and falls back to ~/.config", () => {
    expect(configDir({ HOME: "/h" })).toBe("/h/.config/opencode");
    expect(configDir({ HOME: "/h", XDG_CONFIG_HOME: "/x/" })).toBe("/x/opencode");
    expect(displayPath("/h/a/b", "/h")).toBe("~/a/b");
    expect(displayPath("/other", "/h")).toBe("/other");
  });

  test("AGENTS.md issues run in their project; everything else in the harness config", () => {
    expect(fixDirectory({ fix_target: "agents_md", project_dir: "/work/p" }, "/cfg")).toBe("/work/p");
    expect(fixDirectory({ fix_target: "agents_md", project_dir: null }, "/cfg")).toBe("/cfg");
    for (const target of ["prompt", "plugin", "tool", "skill", "permission", "none", null] as const) {
      expect(fixDirectory({ fix_target: target, project_dir: "/work/p" }, "/cfg")).toBe("/cfg");
    }
  });

  test("prompt carries the evidence, cause, suggestion and both places a fix can live, and asks before editing", () => {
    const text = fixPrompt(issue(), "/cfg");
    expect(text).toContain("high tool_error, project /work/p, session \"Refactor plugin\", turn 3");
    expect(text).toContain("grep exited 2 on `foo|bar`");
    expect(text).toContain("Why: pattern not quoted");
    expect(text).toContain("Suggested fix (tool): quote patterns");
    expect(text).toContain("the OpenCode config in /cfg or the project's AGENTS.md in /work/p");
    expect(text).toContain("Show me the change before you make it.");
    const bare = fixPrompt(issue({ root_cause: null, fix_suggestion: null, fix_target: null, project_dir: null, session_title: null, turn_idx: null }), "/cfg");
    expect(bare).not.toContain("Why:");
    expect(bare).not.toContain("Suggested fix");
    expect(bare).not.toContain("AGENTS.md in");
  });

  test("instruction key is a valid instruction-entry key", () => {
    expect(FIX_INSTRUCTION_KEY).toMatch(/^[a-z0-9][a-z0-9._-]*$/);
  });

  test("session instruction names the issue and the confirm-first resolve tool", () => {
    const text = fixInstruction(issue());
    expect(text).toContain("fr_1");
    expect(text).toContain("tools.retro.resolve_issue");
    expect(text).toContain("Never resolve it without the user's confirmation.");
    expect(fixSessionTitle(issue({ evidence: "x".repeat(100) })).length).toBeLessThanOrEqual(80);
  });
});
