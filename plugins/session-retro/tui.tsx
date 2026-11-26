/** @jsxImportSource @opentui/solid */
import { SyntaxStyle, TextAttributes, type RGBA, type ScrollBoxRenderable, type TextareaRenderable, type ThemeTokenStyle } from "@opentui/core";
import { useTerminalDimensions, type JSX } from "@opentui/solid";
import { Plugin } from "@opencode/plugin/tui";
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import type { IssueRow } from "./db.ts";
import {
  configDir,
  displayPath,
  FIX_INSTRUCTION_KEY,
  fixDirectory,
  fixInstruction,
  fixPrompt,
  fixSessionTitle,
  homeIssueLabel,
  parseFeedbackCommand,
  promptIssueLabel,
  rpcErrorMessage,
  withRpcRetry,
  type IssueStatus,
} from "./feedback.ts";
import { SessionRetro, type ChangedEvent, type IssuesResult, type ReportedEvent } from "./rpc.ts";

type Route = ReturnType<Plugin.Context["ui"]["router"]["current"]>;
type CountsState = { bySession: Record<string, number> };
type ProjectRow = IssuesResult["projects"][number];
/** `"all"` lists every project; otherwise a project directory. */
type Scope = string;
type FeedbackPageData = { scope: Scope; status: "open" | "all"; returnRoute: Route };
type MarkdownPageData = { title: string; markdown: string; returnRoute: Route };
type FeedbackApi = {
  load: (scope: Scope, status: "open" | "all") => Promise<{ issues: IssueRow[]; projects: ProjectRow[] }>;
  setStatus: (issue: IssueRow, status: IssueStatus) => Promise<boolean>;
  /** Jumps to the issue's live fix chat; returns false when it has none. */
  openFixChat: (issue: IssueRow) => Promise<boolean>;
  startFixChat: (issue: IssueRow, text: string) => Promise<void>;
  pickScope: (current: Scope, projects: readonly ProjectRow[]) => Promise<Scope | undefined>;
  /** Subscribe to issue changes (reports, resolutions from fix chats). */
  onChange: (listener: () => void) => () => void;
  currentProject: () => string;
};

const FEEDBACK_ROUTE = "session-retro-feedback";
const MARKDOWN_ROUTE = "session-retro-markdown";

function Status(props: { context: Plugin.Context; text: string | undefined }) {
  return (
    <Show when={props.text}>
      <box paddingLeft={1} flexShrink={0}>
        <text fg={props.context.theme.text.muted}>{props.text}</text>
      </box>
    </Show>
  );
}

function syntaxRule(scope: string[], foreground: RGBA, style: Omit<ThemeTokenStyle["style"], "foreground"> = {}): ThemeTokenStyle {
  return { scope, style: { foreground, ...style } };
}

function reportSyntaxStyle(context: Plugin.Context): SyntaxStyle {
  const theme = context.theme;
  const syntax = theme.syntax;
  const markdown = theme.markdown;
  // The locally pinned OpenTUI 0.5 types predate the renderer-owned resource API.
  // OpenCode's newer runtime requires the owner; 0.5 ignores the extra argument.
  const renderer = context.renderer as typeof context.renderer & { readonly nativeScene: unknown };
  const fromTheme = SyntaxStyle.fromTheme as (rules: ThemeTokenStyle[], owner: unknown) => SyntaxStyle;
  return fromTheme([
    syntaxRule(["default"], theme.text.base),
    syntaxRule(["comment", "comment.documentation"], syntax.comment, { italic: true }),
    syntaxRule(["string", "symbol", "character"], syntax.string),
    syntaxRule(["number", "boolean", "constant", "float"], syntax.number),
    syntaxRule(["keyword", "keyword.return", "keyword.conditional"], syntax.keyword, { italic: true }),
    syntaxRule(["function", "function.call", "function.method"], syntax.function),
    syntaxRule(["variable", "property", "parameter", "field"], syntax.variable),
    syntaxRule(["type", "module", "class", "namespace"], syntax.type),
    syntaxRule(["operator", "keyword.operator"], syntax.operator),
    syntaxRule(["punctuation", "punctuation.bracket", "punctuation.delimiter"], syntax.punctuation),
    syntaxRule(["markup.heading", "markup.heading.2", "markup.heading.3", "markup.heading.4"], markdown.heading, { bold: true }),
    syntaxRule(["markup.heading.1"], markdown.heading, { bold: true, underline: true }),
    syntaxRule(["markup.bold", "markup.strong"], markdown.strong, { bold: true }),
    syntaxRule(["markup.italic"], markdown.emphasis, { italic: true }),
    syntaxRule(["markup.list"], markdown.listItem),
    syntaxRule(["markup.quote"], markdown.blockQuote, { italic: true }),
    syntaxRule(["markup.raw", "markup.raw.block"], markdown.code),
    syntaxRule(["markup.raw.inline"], markdown.code, { background: theme.background.base }),
    syntaxRule(["markup.link", "markup.link.url"], markdown.link, { underline: true }),
    syntaxRule(["markup.link.label"], markdown.linkText, { underline: true }),
  ], renderer.nativeScene);
}

// The theme package is untyped here. These are the tokens the OpenCode TUI itself uses; action and
// feedback tokens are state groups whose colour is `.base` (passing the group crashes `fg`).
function tokens(context: Plugin.Context) {
  // SAFETY: ResolvedTheme comes from @opencode/theme, which is not installed for type-checking.
  const theme = context.theme as Plugin.Context["theme"] & {
    text: {
      faint?: RGBA;
      action?: { primary?: { base?: RGBA } };
      feedback?: { error?: { base?: RGBA }; warning?: { base?: RGBA }; success?: { base?: RGBA } };
    };
    background: { raised?: { high?: RGBA } };
  };
  return {
    text: theme.text.base,
    muted: theme.text.muted,
    faint: theme.text.faint ?? theme.text.muted,
    accent: theme.text.action?.primary?.base ?? theme.text.base,
    error: theme.text.feedback?.error?.base ?? theme.text.base,
    warning: theme.text.feedback?.warning?.base ?? theme.text.base,
    success: theme.text.feedback?.success?.base ?? theme.text.base,
    background: theme.background.base,
    selected: theme.background.raised?.high ?? theme.background.base,
  };
}

function scopeLabel(scope: Scope): string {
  return scope === "all" ? "all projects" : displayPath(scope);
}

function MarkdownPage(props: { context: Plugin.Context; data?: MarkdownPageData }) {
  const theme = props.context.theme;
  const syntaxStyle = reportSyntaxStyle(props.context);
  let scroll: ScrollBoxRenderable | undefined;
  onCleanup(() => void props.context.renderer.idle().then(() => syntaxStyle.destroy()));
  props.context.keymap.layer(() => ({
    commands: [
      { bind: "escape", title: "Back", group: "Feedback", run: () => props.context.ui.router.navigate(props.data?.returnRoute ?? { type: "home" }) },
      { bind: "up,k", title: "Scroll up", group: "Feedback", run: () => scroll?.scrollBy(-1) },
      { bind: "down,j", title: "Scroll down", group: "Feedback", run: () => scroll?.scrollBy(1) },
    ],
  }));
  return (
    <box width="100%" height="100%" minHeight={0} flexDirection="column" backgroundColor={theme.background.base}>
      <box flexShrink={0} paddingTop={1} paddingBottom={1} paddingLeft={2} paddingRight={2} flexDirection="row">
        <text fg={theme.text.base}>{props.data?.title ?? "Feedback"}</text>
        <box flexGrow={1} />
        <text fg={theme.text.muted}>esc back</text>
      </box>
      <scrollbox ref={(el: ScrollBoxRenderable) => (scroll = el)} flexGrow={1} minHeight={0} scrollY={true} scrollX={false}>
        <box paddingLeft={2} paddingRight={2} flexDirection="column">
          <markdown
            width="100%"
            syntaxStyle={syntaxStyle}
            content={props.data?.markdown ?? ""}
            internalBlockMode="top-level"
            tableOptions={{ style: "grid", cellPaddingX: 1 }}
            conceal={true}
            fg={theme.markdown.text}
            bg={theme.background.base}
          />
        </box>
      </scrollbox>
    </box>
  );
}

function Section(props: { context: Plugin.Context; title: string; children: JSX.Element }) {
  const t = tokens(props.context);
  return (
    <box flexDirection="column" flexShrink={0}>
      <text fg={t.muted} attributes={TextAttributes.BOLD}>
        {props.title}
      </text>
      {props.children}
    </box>
  );
}

function IssueDetail(props: { context: Plugin.Context; issue: IssueRow }) {
  const t = tokens(props.context);
  const reported = () =>
    [
      props.issue.session_title ? `“${props.issue.session_title}”` : undefined,
      props.issue.turn_idx !== null ? `turn ${props.issue.turn_idx + 1}` : undefined,
      new Date(props.issue.created).toISOString().slice(0, 16).replace("T", " "),
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <box flexDirection="column" gap={1}>
      <Section context={props.context} title="What happened">
        <text fg={t.text} wrapMode="word">
          {props.issue.evidence ?? ""}
        </text>
      </Section>
      <Show when={props.issue.root_cause}>
        <Section context={props.context} title="Why">
          <text fg={t.text} wrapMode="word">
            {props.issue.root_cause ?? ""}
          </text>
        </Section>
      </Show>
      <Show when={props.issue.fix_suggestion || props.issue.fix_target}>
        <Section context={props.context} title={`Suggested fix${props.issue.fix_target ? ` · ${props.issue.fix_target}` : ""}`}>
          <text fg={t.text} wrapMode="word">
            {props.issue.fix_suggestion ?? "No suggestion given."}
          </text>
        </Section>
      </Show>
      <Show when={props.issue.resolution}>
        <Section context={props.context} title={props.issue.status === "dismissed" ? "Dismissed" : "Resolution"}>
          <text fg={t.success} wrapMode="word">
            {props.issue.resolution ?? ""}
          </text>
        </Section>
      </Show>
      <Section context={props.context} title="Reported">
        <text fg={t.muted} wrapMode="word">
          {reported()}
        </text>
        <text fg={t.faint}>{`${props.issue.project_dir ? displayPath(props.issue.project_dir) : "unknown project"} · ${props.issue.id}`}</text>
      </Section>
      <Section context={props.context} title="Fix chat">
        <text fg={props.issue.fix_session_id ? t.accent : t.muted}>
          {props.issue.fix_session_id ? `${props.issue.fix_session_id} · ↵ to open` : "None yet · ↵ to start one"}
        </text>
      </Section>
    </box>
  );
}

/** Key hints as `key label` pairs, keys highlighted. */
function Hints(props: { context: Plugin.Context; items: ReadonlyArray<readonly [string, string]> }) {
  const t = tokens(props.context);
  return (
    <box flexDirection="row" gap={2} flexShrink={0} paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1}>
      <For each={props.items}>
        {([key, label]) => (
          <text>
            <span style={{ fg: t.accent }}>{key}</span>
            <span style={{ fg: t.muted }}>{` ${label}`}</span>
          </text>
        )}
      </For>
    </box>
  );
}

function FeedbackPage(props: { context: Plugin.Context; data?: FeedbackPageData; api: FeedbackApi }) {
  const context = props.context;
  const t = tokens(context);
  const harnessDir = configDir();
  const [scope, setScope] = createSignal<Scope>(props.data?.scope ?? props.api.currentProject());
  const [status, setStatusFilter] = createSignal<"open" | "all">(props.data?.status ?? "open");
  const [issues, setIssues] = createSignal<IssueRow[]>([]);
  const [projects, setProjects] = createSignal<ProjectRow[]>([]);
  const [cursor, setCursor] = createSignal(0);
  const [composing, setComposing] = createSignal<IssueRow | undefined>();
  const [error, setError] = createSignal<string | undefined>();
  const [loaded, setLoaded] = createSignal(false);
  let list: ScrollBoxRenderable | undefined;
  let editor: TextareaRenderable | undefined;

  const selected = createMemo(() => issues()[Math.min(cursor(), Math.max(0, issues().length - 1))]);
  const close = () => context.ui.router.navigate(props.data?.returnRoute ?? { type: "home" });

  const reload = async (keepId?: string) => {
    try {
      const result = await props.api.load(scope(), status());
      setIssues(result.issues);
      setProjects(result.projects);
      setError(undefined);
      const index = keepId ? result.issues.findIndex((i) => i.id === keepId) : -1;
      setCursor(index >= 0 ? index : Math.min(cursor(), Math.max(0, result.issues.length - 1)));
    } catch (e) {
      setError(rpcErrorMessage(e));
    } finally {
      setLoaded(true);
    }
  };
  void reload();
  onCleanup(props.api.onChange(() => void reload(selected()?.id)));

  const move = (delta: number) => {
    const next = Math.max(0, Math.min(issues().length - 1, cursor() + delta));
    setCursor(next);
    // Rows are one line high; keep the cursor a few rows from the top edge.
    list?.scrollTo(Math.max(0, next - 3));
  };

  const act = async (next: IssueStatus) => {
    const issue = selected();
    if (!issue) return;
    if (await props.api.setStatus(issue, next)) await reload(issue.id);
  };

  const open = async (forceNew: boolean) => {
    const issue = selected();
    if (!issue) return;
    if (!forceNew && (await props.api.openFixChat(issue))) return;
    setComposing(issue);
  };

  const send = async () => {
    const issue = composing();
    const text = editor?.plainText.trim() ?? "";
    if (!issue || text.length === 0) return;
    await props.api.startFixChat(issue, text);
  };

  const listMode = () => composing() === undefined;
  const has = (pred: (i: IssueRow) => boolean) => Boolean(selected() && pred(selected()!));

  context.keymap.layer(() => ({
    commands: [
      { bind: "escape", title: listMode() ? "Close feedback" : "Back to issues", group: "Feedback", run: () => (listMode() ? close() : setComposing(undefined)) },
      { bind: "ctrl+s", title: "Start fix chat", group: "Feedback", enabled: !listMode(), run: () => void send() },
      { bind: "up,k", title: "Previous issue", group: "Feedback", enabled: listMode(), run: () => move(-1) },
      { bind: "down,j", title: "Next issue", group: "Feedback", enabled: listMode(), run: () => move(1) },
      { bind: "home,g", title: "First issue", group: "Feedback", enabled: listMode(), run: () => move(-issues().length) },
      { bind: "end,shift+g", title: "Last issue", group: "Feedback", enabled: listMode(), run: () => move(issues().length) },
      { bind: "return", title: "Open fix chat", group: "Feedback", enabled: listMode() && Boolean(selected()), run: () => void open(false) },
      { bind: "c", title: "New fix chat", group: "Feedback", enabled: listMode() && Boolean(selected()), run: () => void open(true) },
      { bind: "r", title: "Resolve", group: "Feedback", enabled: listMode() && has((i) => i.status === "open"), run: () => void act("resolved") },
      { bind: "d", title: "Dismiss", group: "Feedback", enabled: listMode() && has((i) => i.status === "open"), run: () => void act("dismissed") },
      { bind: "o", title: "Reopen", group: "Feedback", enabled: listMode() && has((i) => i.status !== "open"), run: () => void act("open") },
      {
        bind: "s",
        title: "Toggle open / all statuses",
        group: "Feedback",
        enabled: listMode(),
        run: () => {
          setStatusFilter(status() === "open" ? "all" : "open");
          void reload(selected()?.id);
        },
      },
      {
        bind: "p",
        title: "Choose project",
        group: "Feedback",
        enabled: listMode(),
        run: async () => {
          const next = await props.api.pickScope(scope(), projects());
          if (next === undefined || next === scope()) return;
          setScope(next);
          setCursor(0);
          await reload();
        },
      },
    ],
  }));

  const severityColor = (severity: string) => (severity === "high" ? t.error : severity === "medium" ? t.warning : t.muted);
  const dims = useTerminalDimensions();
  const wide = () => dims().width >= 110;
  const counts = () => {
    const open = issues().filter((i) => i.status === "open").length;
    return status() === "open" ? `${open} open` : `${open} open · ${issues().length} total`;
  };
  const listHints = (): ReadonlyArray<readonly [string, string]> => [
    ...(selected() ? ([["↵", selected()?.fix_session_id ? "open fix chat" : "start fix chat"], ["c", "new chat"]] as const) : []),
    ...(selected()?.status === "open" ? ([["r", "resolve"], ["d", "dismiss"]] as const) : selected() ? ([["o", "reopen"]] as const) : []),
    ["s", status() === "open" ? "show closed" : "hide closed"],
    ["p", "project"],
    ["esc", "close"],
  ];
  const composeHints: ReadonlyArray<readonly [string, string]> = [
    ["ctrl+s", "start chat"],
    ["esc", "back to issues"],
  ];

  const row = (issue: IssueRow, index: () => number) => {
    const active = () => index() === cursor();
    const marker = () => (issue.status !== "open" ? issue.status : issue.fix_session_id ? "chat" : "");
    return (
      <box
        flexDirection="row"
        flexShrink={0}
        height={1}
        paddingRight={1}
        gap={1}
        overflow="hidden"
        backgroundColor={active() ? t.selected : t.background}
        onMouseDown={() => setCursor(index())}
      >
        <text fg={t.accent} flexShrink={0}>
          {active() ? "▌" : " "}
        </text>
        <text fg={severityColor(issue.severity)} flexShrink={0}>
          ●
        </text>
        <text fg={active() ? t.text : t.muted} flexShrink={0} width={18}>
          {issue.type}
        </text>
        <box flexGrow={1} flexShrink={1} flexBasis={0} minWidth={0} overflow="hidden" height={1}>
          <text fg={issue.status === "open" ? t.text : t.faint} wrapMode="none">
            {(issue.evidence ?? "").replace(/\s+/g, " ")}
          </text>
        </box>
        <Show when={scope() === "all" && issue.project_dir}>
          <text fg={t.faint} flexShrink={0}>
            {(issue.project_dir ?? "").split("/").pop()}
          </text>
        </Show>
        <Show when={marker()}>
          <text fg={issue.status === "open" ? t.accent : t.success} flexShrink={0}>
            {marker()}
          </text>
        </Show>
      </box>
    );
  };

  const listPane = () => (
    <box
      border={true}
      borderStyle="rounded"
      borderColor={listMode() ? t.accent : t.faint}
      title={` Issues `}
      titleColor={t.muted}
      flexDirection="column"
      width={wide() ? "42%" : "100%"}
      height={wide() ? "100%" : Math.min(issues().length, 8) + 2}
      flexShrink={0}
    >
      <scrollbox ref={(el: ScrollBoxRenderable) => (list = el)} flexGrow={1} minHeight={1} scrollY={true} scrollX={false}>
        <For each={issues()}>{(issue, index) => row(issue, index)}</For>
      </scrollbox>
    </box>
  );

  const detailPane = (issue: IssueRow) => (
    <box
      border={true}
      borderStyle="rounded"
      borderColor={t.faint}
      title={` ${issue.type} · ${issue.severity} · ${issue.status} `}
      titleColor={severityColor(issue.severity)}
      flexGrow={1}
      minHeight={0}
      minWidth={0}
    >
      <scrollbox flexGrow={1} minHeight={0} scrollY={true} scrollX={false}>
        <box paddingLeft={1} paddingRight={1} paddingTop={1} flexDirection="column">
          <IssueDetail context={context} issue={issue} />
        </box>
      </scrollbox>
    </box>
  );

  const editorPane = (issue: IssueRow) => (
    <box
      border={true}
      borderStyle="rounded"
      borderColor={t.accent}
      title=" Prompt "
      titleColor={t.accent}
      flexGrow={1}
      minHeight={6}
      minWidth={0}
      paddingLeft={1}
      paddingRight={1}
    >
      <textarea
        ref={(el: TextareaRenderable) => {
          editor = el;
          queueMicrotask(() => el.focus());
        }}
        width="100%"
        height="100%"
        initialValue={fixPrompt(issue, harnessDir)}
        wrapMode="word"
        textColor={t.text}
        focusedTextColor={t.text}
        focused={true}
      />
    </box>
  );

  return (
    <box width="100%" height="100%" minHeight={0} flexDirection="column" backgroundColor={t.background}>
      <box flexShrink={0} flexDirection="row" paddingTop={1} paddingBottom={1} paddingLeft={2} paddingRight={2} gap={2}>
        <text fg={t.text} attributes={TextAttributes.BOLD} flexShrink={0}>
          {listMode() ? "Feedback" : "New fix chat"}
        </text>
        <box flexGrow={1} flexShrink={1} flexBasis={0} minWidth={0} overflow="hidden" height={1}>
          <text fg={t.muted} wrapMode="none">
            {listMode() ? scopeLabel(scope()) : `runs in ${displayPath(fixDirectory(composing()!, harnessDir))}`}
          </text>
        </box>
        <text fg={t.muted} flexShrink={0}>
          {listMode() ? counts() : `${composing()!.type} · ${composing()!.severity}`}
        </text>
      </box>
      <Show when={error()}>
        <box paddingLeft={2} paddingRight={2} paddingBottom={1} flexShrink={0}>
          <text fg={t.error}>{error()}</text>
        </box>
      </Show>
      <box flexGrow={1} minHeight={0} flexDirection={wide() ? "row" : "column"} paddingLeft={1} paddingRight={1} gap={wide() ? 1 : 0}>
        <Show
          when={listMode()}
          fallback={
            <Show when={composing()} keyed>
              {(issue) => editorPane(issue)}
            </Show>
          }
        >
          <Show
            when={issues().length > 0}
            fallback={
              <box paddingLeft={1} paddingTop={1} flexDirection="column" gap={1}>
                <text fg={t.muted}>{loaded() ? `No ${status() === "open" ? "open " : ""}issues for ${scopeLabel(scope())}.` : "Loading…"}</text>
                <Show when={loaded()}>
                  <text fg={t.faint}>Press p to pick another project, or s to include closed issues.</text>
                </Show>
              </box>
            }
          >
            {listPane()}
            <Show when={selected()} keyed>
              {(issue) => detailPane(issue)}
            </Show>
          </Show>
        </Show>
      </box>
      <Hints context={context} items={listMode() ? listHints() : composeHints} />
    </box>
  );
}

export default Plugin.define({
  id: "session-retro-tui",
  setup(context) {
    const rpc = context.client.rpc(SessionRetro);
    const [counts, updateCounts] = context.storage.memory<CountsState>("issue-counts", { initial: { bySession: {} } });
    const listeners = new Set<() => void>();
    const cleanups: Array<() => void> = [];

    const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info") =>
      context.ui.toast.show({ title: "Feedback", message, variant });
    const fail = (what: string) => (e: unknown) => toast(`${what} failed: ${rpcErrorMessage(e)}`, "error");

    const setCounts = (next: Record<string, number>) =>
      updateCounts((draft) => {
        draft.bySession = { ...next };
      });
    const refreshCounts = () =>
      withRpcRetry(() => rpc.issues({}))
        // SAFETY: SessionRetro validates the RPC output against its declared issues schema.
        .then((raw) => setCounts((raw as IssuesResult).counts))
        .catch(() => {
          /* server half not loaded yet; reported events will arrive later */
        });
    const changed = () => {
      void refreshCounts();
      for (const listener of listeners) listener();
    };

    const currentProject = () => context.location?.directory ?? context.data.location.default().directory;

    function returnRoute(): Route {
      const route = context.ui.router.current();
      if (route.type === "plugin" && (route.name === FEEDBACK_ROUTE || route.name === MARKDOWN_ROUTE)) {
        // SAFETY: both routes are created only by this plugin with a returnRoute field.
        const previous = (route.data as { returnRoute?: Route } | undefined)?.returnRoute;
        if (previous) return previous;
      }
      if (route.type === "home") return { type: "home" };
      if (route.type === "session") return { type: "session", sessionID: route.sessionID };
      return { ...route };
    }

    const api: FeedbackApi = {
      currentProject,
      async load(scope, status) {
        const input = { ...(status === "all" ? { status: "all" as const } : {}), ...(scope === "all" ? {} : { projectDir: scope }) };
        // SAFETY: SessionRetro validates the RPC output against its declared issues schema; rows are IssueRow.
        const result = (await withRpcRetry(() => rpc.issues(input))) as IssuesResult & { issues: IssueRow[] };
        setCounts(result.counts);
        return { issues: result.issues, projects: [...result.projects] };
      },
      async setStatus(issue, status) {
        let resolution: string | undefined;
        if (status !== "open") {
          resolution = await context.ui.dialog.prompt({
            title: status === "resolved" ? "What fixed it?" : "Why dismiss it?",
            description: "Optional. Saved with the issue.",
            placeholder: status === "resolved" ? "e.g. added a note to AGENTS.md" : "e.g. one-off provider outage",
          });
          if (resolution === undefined) return false;
        }
        try {
          // SAFETY: SessionRetro validates the RPC output against its declared resolve schema.
          const result = (await withRpcRetry(() => rpc.resolve({ id: issue.id, status, resolution: resolution?.trim() || undefined }))) as {
            counts: Record<string, number>;
          };
          setCounts(result.counts);
          toast(status === "open" ? "Reopened issue." : `Marked issue ${status}.`, "success");
          return true;
        } catch (e) {
          fail("Update")(e);
          return false;
        }
      },
      async openFixChat(issue) {
        if (!issue.fix_session_id) return false;
        const exists = await context.client.session
          .get({ sessionID: issue.fix_session_id })
          .then(() => true)
          .catch(() => false);
        if (!exists) {
          toast("The linked fix chat no longer exists; starting a new one.", "warning");
          return false;
        }
        context.ui.router.navigate({ type: "session", sessionID: issue.fix_session_id });
        return true;
      },
      async startFixChat(issue, text) {
        try {
          const directory = fixDirectory(issue, configDir());
          const session = await context.client.session.create({
            title: fixSessionTitle(issue),
            location: { directory },
            metadata: { sessionRetroIssue: issue.id },
          });
          // Link first so a later failure still leaves a chat the issue can reopen.
          await withRpcRetry(() => rpc.link({ id: issue.id, sessionID: session.id }));
          await context.client.session.instructions.entry.put({ sessionID: session.id, key: FIX_INSTRUCTION_KEY, value: fixInstruction(issue) });
          await context.client.session.prompt({ sessionID: session.id, text });
          context.ui.router.navigate({ type: "session", sessionID: session.id });
        } catch (e) {
          fail("Starting the fix chat")(e);
        }
      },
      async pickScope(current, projects) {
        const here = currentProject();
        const known = new Map(projects.map((p) => [p.project_dir, p]));
        const options = [
          { title: `This project · ${displayPath(here)}`, value: here, description: `${known.get(here)?.open ?? 0} open` },
          { title: "All projects", value: "all", description: `${projects.reduce((n, p) => n + p.open, 0)} open` },
          ...projects
            .filter((p) => p.project_dir !== here && p.project_dir !== "")
            .map((p) => ({ title: displayPath(p.project_dir), value: p.project_dir, description: `${p.open} open · ${p.total} total` })),
        ];
        return context.ui.dialog.select({ title: "Show issues for", placeholder: "Filter projects", options, current });
      },
      onChange(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };

    /**
     * The current project, except inside a fix chat: that runs in the config dir (or wherever the
     * fix lives), so default to the project the linked issue was reported from.
     */
    async function defaultScope(route: Route): Promise<Scope> {
      if (route.type !== "session") return currentProject();
      try {
        // SAFETY: SessionRetro validates the RPC output against its declared issues schema; rows are IssueRow.
        const all = (await withRpcRetry(() => rpc.issues({ status: "all" }))) as { issues: IssueRow[] };
        const linked = all.issues.find((issue) => issue.fix_session_id === route.sessionID);
        return linked?.project_dir || currentProject();
      } catch {
        return currentProject();
      }
    }

    async function runCommand(input?: string) {
      const command = parseFeedbackCommand(input);
      if (command.kind === "unknown") {
        toast(`Unknown /feedback argument "${command.arg}". Use all or rules.`, "warning");
        return;
      }
      const previous = returnRoute();
      context.ui.dialog.clear();
      if (command.kind === "rules") {
        // SAFETY: SessionRetro validates the RPC output against its declared rules schema.
        const { markdown } = (await withRpcRetry(() => rpc.rules({}))) as { markdown: string };
        context.ui.router.navigate({ type: "plugin", name: MARKDOWN_ROUTE, data: { title: "Rule hits", markdown, returnRoute: previous } satisfies MarkdownPageData });
        return;
      }
      const data: FeedbackPageData = { scope: command.kind === "all" ? "all" : await defaultScope(previous), status: "open", returnRoute: previous };
      context.ui.router.navigate({ type: "plugin", name: FEEDBACK_ROUTE, data });
    }

    // Keymap layers are Solid-owned: register from a rendered slot rather than setup(),
    // which runs outside a component owner and silently leaves the command unreachable.
    cleanups.push(
      context.ui.router.register({
        name: FEEDBACK_ROUTE,
        // SAFETY: runCommand is the sole producer of this named plugin route and always supplies FeedbackPageData.
        render: (input) => <FeedbackPage context={context} data={input.data as FeedbackPageData | undefined} api={api} />,
      }),
      context.ui.router.register({
        name: MARKDOWN_ROUTE,
        // SAFETY: runCommand is the sole producer of this named plugin route and always supplies MarkdownPageData.
        render: (input) => <MarkdownPage context={context} data={input.data as MarkdownPageData | undefined} />,
      }),
      context.ui.slot({
        append: "app",
        render: () => {
          context.keymap.layer(() => ({
            mode: "global",
            commands: [
              {
                id: "session-retro.feedback",
                title: "Review reported issues",
                description: "This project's reported issues; or all, rules.",
                group: "Feedback",
                palette: true,
                slash: { name: "feedback", arguments: true },
                run: (input) => runCommand(input).catch(fail("Feedback")),
              },
            ],
          }));
          return null;
        },
      }),
      context.ui.slot({
        append: "prompt.footer.status",
        render: (input) => <Status context={context} text={promptIssueLabel(input.sessionID, counts.bySession)} />,
      }),
      context.ui.slot({
        append: "home.footer.status",
        render: () => <Status context={context} text={homeIssueLabel(counts.bySession)} />,
      }),
      rpc.events.on("reported", (event) => {
        // SAFETY: SessionRetro validates reported event data against its declared event schema.
        const { sessionID } = event.data as ReportedEvent;
        updateCounts((draft) => {
          draft.bySession[sessionID] = (draft.bySession[sessionID] ?? 0) + 1;
        });
        for (const listener of listeners) listener();
      }),
      rpc.events.on("changed", (event) => {
        // SAFETY: SessionRetro validates changed event data against its declared event schema.
        const { status } = event.data as ChangedEvent;
        toast(`A fix chat marked its issue ${status}.`, "success");
        changed();
      }),
    );

    void refreshCounts();

    return () => {
      for (const c of cleanups) c();
    };
  },
});
