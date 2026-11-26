import { Rpc } from "@opencode/plugin/rpc";
import { ISSUE_STATUSES } from "./feedback.ts";

const counts = { type: "object", additionalProperties: { type: "number" } } as const;
const notFound = {
  not_found: {
    type: "object",
    properties: { message: { type: "string" } },
    required: ["message"],
    additionalProperties: false,
  },
} as const;

export type IssuesResult = {
  /** Raw rows (IssueRow). */
  issues: ReadonlyArray<{ id: string; status: string } & Record<string, unknown>>;
  /** Projects that have agent-reported issues, with open and total counts. */
  projects: ReadonlyArray<{ project_dir: string; open: number; total: number }>;
  /** Open agent-reported issues per session, for the footer labels. */
  counts: Record<string, number>;
};

export type ReportedEvent = { sessionID: string; id: string };
export type ChangedEvent = { id: string; status: string };

export const SessionRetro = Rpc.define({
  id: "session-retro",
  methods: {
    issues: {
      input: {
        type: "object",
        properties: {
          status: { type: "string", enum: [...ISSUE_STATUSES, "all"] },
          projectDir: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          issues: { type: "array", items: { type: "object" } },
          projects: { type: "array", items: { type: "object" } },
          counts,
        },
        required: ["issues", "projects", "counts"],
        additionalProperties: false,
      },
    },
    resolve: {
      input: {
        type: "object",
        properties: {
          id: { type: "string" },
          status: { type: "string", enum: [...ISSUE_STATUSES] },
          resolution: { type: "string" },
        },
        required: ["id", "status"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { counts },
        required: ["counts"],
        additionalProperties: false,
      },
      errors: notFound,
    },
    link: {
      input: {
        type: "object",
        properties: { id: { type: "string" }, sessionID: { type: "string" } },
        required: ["id", "sessionID"],
        additionalProperties: false,
      },
      output: { type: "object", additionalProperties: false },
      errors: notFound,
    },
    rules: {
      input: {
        type: "object",
        properties: { days: { type: "number" } },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { markdown: { type: "string" } },
        required: ["markdown"],
        additionalProperties: false,
      },
    },
  },
  events: {
    reported: {
      schema: {
        type: "object",
        properties: { sessionID: { type: "string" }, id: { type: "string" } },
        required: ["sessionID", "id"],
        additionalProperties: false,
      },
    },
    /** An issue's status changed outside the TUI (the fix chat's resolve_issue tool). */
    changed: {
      schema: {
        type: "object",
        properties: { id: { type: "string" }, status: { type: "string" } },
        required: ["id", "status"],
        additionalProperties: false,
      },
    },
  },
});
