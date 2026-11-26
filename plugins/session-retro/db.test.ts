import { describe, expect, test } from "bun:test";
import { openDb } from "./db.ts";

function fresh() {
  return openDb(":memory:");
}
// openDb is async (Bun-native directory creation); every test awaits it.

describe("db", () => {
  test("creates schema idempotently", async () => {
    const db = await fresh();
    db.migrate();
    db.migrate();
    const tables = db.raw
      .query<{ name: string }, []>(`select name from sqlite_master where type='table' order by name`)
      .all()
      .map((r) => r.name);
    expect(tables).toEqual(
      expect.arrayContaining(["session", "turn", "tool_call", "friction"]),
    );
  });

  test("session upsert keeps first_seen, bumps last_seen", async () => {
    const db = await fresh();
    db.upsertSession({ id: "s1", projectDir: "/p", title: "a", now: 100 });
    db.upsertSession({ id: "s1", projectDir: "/p", title: "b", now: 200 });
    const row = db.session("s1");
    expect(row?.first_seen).toBe(100);
    expect(row?.last_seen).toBe(200);
    expect(row?.title).toBe("b");
  });

  test("turn lifecycle: open, increment counters, close, index increments per session", async () => {
    const db = await fresh();
    db.upsertSession({ id: "s1", projectDir: "/p", now: 1 });
    const t1 = db.openTurn("s1", 10);
    db.bumpTurn(t1, "retries");
    db.bumpTurn(t1, "compactions");
    db.addPermissionWait(t1, 500);
    db.addPermissionWait(t1, 700);
    db.recordStep(t1, { tokensIn: 10, tokensOut: 5, tokensReasoning: 1, cost: 0.01 });
    db.recordStep(t1, { tokensIn: 10, tokensOut: 5, tokensReasoning: 1, cost: 0.01 });
    db.closeTurn(t1, "succeeded", 20);
    const t2 = db.openTurn("s1", 30);
    const a = db.turn(t1)!;
    const b = db.turn(t2)!;
    expect(a.idx).toBe(0);
    expect(b.idx).toBe(1);
    expect(a.retries).toBe(1);
    expect(a.compactions).toBe(1);
    expect(a.permission_wait_ms).toBe(1200);
    expect(a.steps).toBe(2);
    expect(a.tokens_in).toBe(20);
    expect(a.cost).toBeCloseTo(0.02);
    expect(a.outcome).toBe("succeeded");
    expect(a.ended).toBe(20);
  });

  test("tool calls attach to turn and bump tool_calls counter", async () => {
    const db = await fresh();
    db.upsertSession({ id: "s1", projectDir: "/p", now: 1 });
    const t = db.openTurn("s1", 10);
    db.insertToolCall({
      id: "c1",
      turnId: t,
      tool: "shell",
      inputHash: "h",
      inputSummary: "ls",
      durationMs: 12,
      status: "completed",
    });
    db.insertToolCall({
      id: "c2",
      turnId: t,
      tool: "shell",
      inputHash: "h",
      inputSummary: "ls",
      durationMs: 3,
      status: "error",
      error: "boom",
    });
    expect(db.turn(t)?.tool_calls).toBe(2);
    expect(db.toolCalls(t).map((c) => c.status)).toEqual(["completed", "error"]);
  });

  test("openTurn returns the existing open turn for a session", async () => {
    const db = await fresh();
    db.upsertSession({ id: "s1", projectDir: "/p", now: 1 });
    const t = db.openTurn("s1", 10);
    expect(db.openTurn("s1", 11)).toBe(t);
    expect(db.currentTurn("s1")).toBe(t);
  });

  test("p90 tool calls per agent over closed turns", async () => {
    const db = await fresh();
    db.upsertSession({ id: "s1", projectDir: "/p", agent: "build", now: 1 });
    for (let i = 0; i < 10; i++) {
      const t = db.openTurn("s1", i);
      for (let j = 0; j <= i; j++) {
        db.insertToolCall({ id: `c${i}-${j}`, turnId: t, tool: "read", inputHash: "x", inputSummary: "", durationMs: 1, status: "completed" });
      }
      db.closeTurn(t, "succeeded", i + 1);
    }
    // turns have 1..10 calls; index floor(10 * 0.9) = 9 → value 10
    expect(db.toolCallsP90ForAgent("build")).toBe(10);
    expect(db.toolCallsP90ForAgent("nobody")).toBeUndefined();
  });

  test("agent-reported issues list, resolve, dismiss and reopen", async () => {
    const db = await fresh();
    db.upsertSession({ id: "s1", projectDir: "/p", title: "Fix it", now: 1 });
    const t = db.openTurn("s1", 10);
    db.insertFriction({ sessionId: "s1", turnId: t, source: "rule", type: "interrupted", severity: "medium", evidence: "x" });
    const a = db.insertFriction({ sessionId: "s1", turnId: t, source: "agent", type: "tool_error", severity: "high", evidence: "grep crashed", fixTarget: "tool" });
    const b = db.insertFriction({ sessionId: "s2", source: "agent", type: "instruction_gap", severity: "low", evidence: "no docs" });

    // Rule hits never appear in the issue list.
    expect(db.issues().map((i) => i.id).sort()).toEqual([a, b].sort());
    const first = db.issues({ sessionId: "s1" });
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ id: a, status: "open", session_title: "Fix it", project_dir: "/p", turn_idx: 0 });
    // An issue from a session with no row (unknown to this db) is still listed.
    expect(db.issues({ sessionId: "s2" })[0]).toMatchObject({ id: b, session_title: null });
    expect(db.openIssueCounts()).toEqual({ s1: 1, s2: 1 });

    expect(db.setIssueStatus(a, "resolved", "added AGENTS.md note")).toBe(true);
    expect(db.friction(a)).toMatchObject({ status: "resolved", resolution: "added AGENTS.md note" });
    expect(db.friction(a)?.resolved_at).toBeGreaterThan(0);
    expect(db.setIssueStatus(b, "dismissed")).toBe(true);
    expect(db.issues()).toHaveLength(0);
    expect(db.issues({ status: "all" })).toHaveLength(2);
    expect(db.issues({ status: "resolved" }).map((i) => i.id)).toEqual([a]);
    expect(db.openIssueCounts()).toEqual({});

    expect(db.setIssueStatus(a, "open")).toBe(true);
    expect(db.friction(a)).toMatchObject({ status: "open", resolved_at: null });
    expect(db.readonlyQuery("select id from v_open_issues")).toEqual([{ id: a }]);

    // Only agent rows can be resolved; unknown ids report not found.
    const rule = db.frictionForSession("s1").find((f) => f.source === "rule")!;
    expect(db.setIssueStatus(rule.id, "resolved")).toBe(false);
    expect(db.setIssueStatus("missing", "resolved")).toBe(false);
  });

  test("issues filter by project, list projects with counts, and link fix sessions", async () => {
    const db = await fresh();
    db.upsertSession({ id: "s1", projectDir: "/a", now: 1 });
    db.upsertSession({ id: "s2", projectDir: "/b", now: 1 });
    const a1 = db.insertFriction({ sessionId: "s1", source: "agent", type: "tool_error", severity: "high", evidence: "a1" });
    const a2 = db.insertFriction({ sessionId: "s1", source: "agent", type: "other", severity: "low", evidence: "a2" });
    db.insertFriction({ sessionId: "s2", source: "agent", type: "other", severity: "low", evidence: "b1" });
    db.insertFriction({ sessionId: "s2", source: "rule", type: "flailing", severity: "high" });
    db.setIssueStatus(a2, "resolved");

    expect(db.issues({ projectDir: "/a" }).map((i) => i.id)).toEqual([a1]);
    expect(db.issues({ projectDir: "/a", status: "all" })).toHaveLength(2);
    expect(db.issues({ projectDir: "/nowhere" })).toEqual([]);
    expect(db.issueProjects()).toEqual([
      { project_dir: "/a", open: 1, total: 2 },
      { project_dir: "/b", open: 1, total: 1 },
    ]);

    expect(db.issueForFixSession("fix1")).toBeUndefined();
    expect(db.linkFixSession(a1, "fix1")).toBe(true);
    expect(db.linkFixSession("missing", "fix1")).toBe(false);
    expect(db.issueForFixSession("fix1")).toMatchObject({ id: a1, fix_session_id: "fix1", project_dir: "/a" });
    expect(db.issue(a1)?.fix_session_id).toBe("fix1");
    expect(db.readonlyQuery("select id, fix_session_id from v_open_issues order by id")).toEqual(
      [{ id: a1, fix_session_id: "fix1" }, { id: db.issues({ projectDir: "/b" })[0]!.id, fix_session_id: null }].sort((x, y) => x.id.localeCompare(y.id)),
    );
  });

  test("rule summary groups rule hits by type within the window", async () => {
    const db = await fresh();
    db.insertFriction({ sessionId: "s1", source: "rule", type: "flailing", severity: "high" });
    db.insertFriction({ sessionId: "s2", source: "rule", type: "flailing", severity: "high" });
    db.insertFriction({ sessionId: "s1", source: "rule", type: "blocked", severity: "medium" });
    db.insertFriction({ sessionId: "s1", source: "agent", type: "tool_error", severity: "high" });
    expect(db.ruleSummary().map(({ type, n, sessions }) => ({ type, n, sessions }))).toEqual([
      { type: "flailing", n: 2, sessions: 2 },
      { type: "blocked", n: 1, sessions: 1 },
    ]);
    expect(db.ruleSummary(Date.now() + 60_000)).toEqual([]);
  });

  test("migrates a retro-era friction table without losing rows", async () => {
    const dir = `${import.meta.dir}/.tmp-${Date.now()}-migrate`;
    const path = `${dir}/retro.db`;
    await Bun.write(path, "");
    const { Database } = await import("bun:sqlite");
    const old = new Database(path);
    old.exec(`create table friction (id text primary key, session_id text not null, turn_id text, source text not null,
      type text not null, severity text not null, evidence text, root_cause text, fix_target text, fix_suggestion text,
      run_id text, created integer not null);
      insert into friction values ('fr_old', 's1', null, 'llm', 'user_correction', 'high', 'e', null, 'agents_md', 'x', 'run_1', 1);`);
    old.close();

    const db = await openDb(path);
    db.migrate();
    expect(db.friction("fr_old")).toMatchObject({ source: "llm", status: "open", resolution: null, fix_session_id: null });
    expect(db.issues()).toHaveLength(0);
    db.close();
    await Bun.$`rm -rf ${dir}`.quiet();
  });

  test("readonly query rejects non-select", async () => {
    const db = await fresh();
    expect(() => db.readonlyQuery("delete from session")).toThrow(/SELECT/);
    expect(db.readonlyQuery("select 1 as one")).toEqual([{ one: 1 }]);
    expect(db.readonlyQuery("with x as (select 2 as two) select * from x")).toEqual([{ two: 2 }]);
  });

  test("v_worst_sessions does not multiply frictions by turns", async () => {
    const db = await fresh();
    db.upsertSession({ id: "s1", projectDir: "/p", now: 1 });
    for (let i = 0; i < 5; i++) {
      const t = db.openTurn("s1", i);
      db.closeTurn(t, i === 0 ? "interrupted" : "succeeded", i + 1);
    }
    db.insertFriction({ sessionId: "s1", source: "rule", type: "flailing", severity: "high", evidence: "x" });
    db.insertFriction({ sessionId: "s1", source: "rule", type: "blocked", severity: "medium", evidence: "y" });
    db.upsertSession({ id: "empty", projectDir: "/p", now: 1 });
    const rows = db.readonlyQuery("select id, turns, frictions, score, interrupted_turns from v_worst_sessions order by id");
    expect(rows).toEqual([
      { id: "empty", turns: 0, frictions: 0, score: null, interrupted_turns: 0 },
      { id: "s1", turns: 5, frictions: 2, score: 5, interrupted_turns: 1 },
    ]);
  });

  test("views exist", async () => {
    const db = await fresh();
    for (const v of ["v_worst_sessions", "v_tool_error_rates", "v_friction_by_type", "v_harness_fixes", "v_open_issues"]) {
      expect(() => db.readonlyQuery(`select * from ${v}`)).not.toThrow();
    }
  });
});

describe("db readonly hardening", () => {
  test("rejects multiple statements, allows write-looking words inside a SELECT", async () => {
    const db = await openDb(":memory:");
    expect(() => db.readonlyQuery("select 1; select 2")).toThrow(/single statement/);
    expect(db.readonlyQuery("select 1 as a;")).toEqual([{ a: 1 }]);
    // Previously rejected by a keyword blocklist; the readonly connection is the real guard.
    expect(db.readonlyQuery("select replace('a-b', '-', '_') as r")).toEqual([{ r: "a_b" }]);
    expect(db.readonlyQuery("select count(*) as n from friction where type = 'update'")).toEqual([{ n: 0 }]);
  });

  test("readonly connection refuses CTE-wrapped writes at the SQLite level", async () => {
    const dir = `${import.meta.dir}/.tmp-${Date.now()}`;
    const path = `${dir}/ro.db`;
    const w = await openDb(path);
    w.upsertSession({ id: "s1", projectDir: "/p", now: 1 });
    w.close();
    const ro = await openDb(path, { readonly: true });
    expect(() => ro.readonlyQuery("with x as (select 1) delete from session")).toThrow();
    expect(ro.readonlyQuery("select count(*) as n from session")).toEqual([{ n: 1 }]);
    ro.close();
    await Bun.$`rm -rf ${dir}`.quiet();
  });

  test("openDb creates missing parent directories and does not truncate an existing db", async () => {
    const dir = `${import.meta.dir}/.tmp-${Date.now()}-b`;
    const path = `${dir}/nested/deeper/retro.db`;
    const a = await openDb(path);
    a.upsertSession({ id: "keep", projectDir: "/p", now: 1 });
    a.close();
    const b = await openDb(path);
    expect(b.session("keep")?.id).toBe("keep");
    b.close();
    await Bun.$`rm -rf ${dir}`.quiet();
  });
});
