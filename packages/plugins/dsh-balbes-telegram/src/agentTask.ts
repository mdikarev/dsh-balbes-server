import { randomUUID } from "node:crypto";
import { brandString } from "@deepseek-ai/dsh-brand";
import { installModelSelection } from "@deepseek-ai/dsh-agent";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionSeq } from "@deepseek-ai/dsh-session";
import { createLiveAnswer, type AssistantFrameLike, type LiveAnswer } from "./answerStream.js";

/**
 * Workspace-aware runner of the stock dsh agent loop with one persistent
 * session per workspace (the task surface of the Telegram channel).
 *
 * Per key the runner keeps exactly one live AgentHandle (created on first
 * use, resumed from a caller-supplied sessionId after a restart) and
 * serializes turns FIFO: one active task per workspace, up to {@link
 * QUEUE_MAX_WAITING} waiting tasks, everything else refused. Sessions are
 * flushed after every successful turn so a restart can resume them.
 *
 * The dsh Agent/agents/sessions seams are consumed structurally (same
 * best-effort-against-public-d.ts posture as
 * packages/bundles/dsh-balbes-host/src/runner.ts); nothing from
 * @deepseek-ai/* is patched or imported beyond these entry helpers.
 */

/**
 * The producer-declared source kind of the extraction notice (p10g). This
 * channel owns the message, so it declares its own kind in its own module —
 * exactly what dsh's merge-extensible `MessageSourceMap` is for — and keeps the
 * notice shape type-checked: `form` and its required `summary` cannot go
 * missing or change silently.
 */
declare module "@deepseek-ai/dsh-llm/types" {
  interface MessageSourceMap {
    "balbes-memory-extraction": {
      readonly kind: "balbes-memory-extraction";
      readonly form: "notice";
      readonly summary: string;
    };
  }
}

export type WorkspaceRef = { scope: "home" } | { scope: "project"; name: string };

/** The state-mapping key for one workspace ("home" | "project:<name>"). */
export function workspaceRefKey(ref: WorkspaceRef): string {
  return ref.scope === "home" ? "home" : `project:${ref.name}`;
}

export type TaskResult =
  | { ok: true; text: string; sessionId: string }
  | {
      ok: false;
      code: "workspace-gone" | "agent-error" | "queue-full" | "busy" | "cancelled";
      message: string;
    };

/** One tool invocation of the turn a progress read describes. */
export interface TaskProgressStep {
  name: string;
  /**
   * At most one short argument, and only for a whitelisted tool (see {@link
   * PROGRESS_TARGET_ARG}); absent for everything else. Never file content.
   */
  target?: string;
  status: "running" | "ok" | "failed";
}

/** One entry of the agent's todo list of the turn a progress read describes. */
export interface TaskProgressTodo {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

/**
 * A read-only snapshot of one workspace's running turn, for the progress card.
 *
 * It is deliberately small and content-free: the step names plus one whitelisted
 * short argument each, the agent's own todo list, the step number, the start
 * time and the queue depth. Tool RESULTS are never read and the assistant's text
 * never appears — this is a sign of life, not a stream of the answer.
 */
export interface TaskProgress {
  /** The workspace's own turn: a task waiting in the queue has no phase. */
  phase: "idle" | "running";
  taskText?: string;
  startedAt?: number;
  step?: number;
  steps: TaskProgressStep[];
  todos?: TaskProgressTodo[];
  queued: number;
}

/**
 * Живой текст хода задачи этой workspace, для растущего сообщения потока.
 *
 * Отдельный от {@link TaskProgress} read намеренно: `TaskProgress` остаётся
 * content-free («the assistant's text never appears»), а текст модели живёт
 * здесь. Как и прогресс, снимок описывает ТОЛЬКО свой ход: у ожидающей задачи
 * фазы нет, у осевшей — тоже («a settled turn has no live state»).
 */
export interface LiveAnswerSnapshot {
  phase: "idle" | "running";
  /** Текст задачи, которой принадлежит ход: потребитель сверяется со своей. */
  taskText?: string;
  /** Накопленный хвост текста модели (<= LIVE_ANSWER_LIMIT). */
  text?: string;
}

export interface AgentTaskRunner {
  run(ref: WorkspaceRef, text: string, opts?: { sessionId?: string }): Promise<TaskResult>;
  reset(ref: WorkspaceRef): Promise<void>;
  /**
   * The soft stop: abort the active turn and drop every waiting task of one
   * workspace, but KEEP the agent handle and its session — the owner's next
   * task continues the same conversation. Contrast {@link reset}, which is the
   * hard stop that disposes the session. Returns whether a turn was actually
   * stopped and how many waiting tasks were dropped.
   */
  cancel(ref: WorkspaceRef): Promise<{ cancelled: boolean; dropped: number }>;
  /**
   * The summarised progress of this workspace's RUNNING turn, or an `idle`
   * snapshot with the queue depth when nothing of its own is running. Read-only
   * and cheap by construction: no I/O, no locks, no agent call — it reads the
   * live session log the runner already holds and never starts, waits for or
   * touches a turn.
   */
  progress(ref: WorkspaceRef): TaskProgress;
  /**
   * Живой текст хода задачи этой workspace, или `idle`. Read-only и дешёвый:
   * ни I/O, ни агентского вызова — только буфер, который наполняет
   * agent-scoped слушатель `agent/assistant-stream`.
   */
  answer(ref: WorkspaceRef): LiveAnswerSnapshot;
  sessionIdOf(ref: WorkspaceRef): string | undefined;
  /** Live session mapping, for persisting across restarts (tasks 8/11). */
  snapshot(): Array<{ key: string; sessionId: string }>;
}

/**
 * Structural seam the runner uses to compose an approval answerer on each
 * agent. The concrete gate (Task 3/Task 6) is supplied as an optional dep, so
 * this package never imports it: the runner only calls attach from the same
 * agent-scoped setup that installs the model selection.
 */
export interface ApprovalAttachment {
  attach(agentCtx: unknown, ref: WorkspaceRef): void;
}

/** Место извлечения (p10g): слой владеет поверхностью, канал — ходом. */
export interface MemoryExtractionHandleLike {
  qualifies(facts: { ok: boolean; toolCalls: number }): boolean;
  begin(): { message: string };
  end(): void;
}

export interface MemoryContextAttachmentLike {
  prepare(taskText: string): Promise<void>;
  extraction?: MemoryExtractionHandleLike;
}

/** Summary служебного сообщения извлечения; форма `notice` требует её. */
const EXTRACTION_NOTICE_SUMMARY = "memory extraction";

export interface MemoryContextServiceLike {
  attach(
    agentCtx: unknown,
    scope: { kind: "global" } | { kind: "project"; name: string },
    write?: { channel: string; sessionId: string; selection?: { provider: string; model: string } }
  ): MemoryContextAttachmentLike;
}

export interface AgentTaskDeps {
  loader?: { await(): Promise<void> };
  /** Structural slices of the dsh agent services (see runner.ts + Task 1 facts). */
  agents: {
    create(o: unknown): Promise<AgentHandleLike>;
    resume(o: {
      resumeSessionId: string;
      agentOptions: { provider: string; model: string };
      setup: (c: unknown) => void;
    }): Promise<AgentHandleLike>;
  };
  sessions: { flush(session: unknown): Promise<void> };
  defaultModel?: { currentSelection(): { provider: string; model: string } };
  /** The Task 4 workspaces service slice; only root() is consumed by the runner. */
  workspaces: BalbesWorkspacesService;
  /**
   * The approval gate (Task 3), attached per agent inside the shared setup so
   * every created/resumed session can surface a tool approval to the owner.
   * Absent when the channel runs without approvals.
   */
  approvals?: ApprovalAttachment;
  /**
   * Доставка долговременной памяти (p10c). Прикрепляется к агенту в общем
   * setup; prepare выполняется перед каждым followup. Отсутствует, когда
   * профиль не композирует плагин memory-context.
   */
  memory?: MemoryContextServiceLike;
  logger?: { warn(m: string): void };
}

/**
 * Structural slice of the Task 4 `BalbesWorkspacesService`
 * (packages/plugins/dsh-balbes-workspaces/src/service.ts). The telegram
 * package never imports the workspace plugin (the profile composes both); the
 * runner needs only root resolution, which throws `WorkspaceError` when the
 * referenced workspace cannot be resolved.
 */
interface BalbesWorkspacesService {
  list(): Promise<unknown>;
  root(scope: "home" | "project", name: string | undefined): Promise<string>;
  readDir(...args: unknown[]): Promise<unknown>;
  readFile(...args: unknown[]): Promise<unknown>;
}

/**
 * How many tasks may wait (not run) per workspace. Exported because the chat
 * copy of the `queue-full` reply has to state the same depth (Task 16 review
 * minor: the number was hardcoded in chat.ts).
 */
export const QUEUE_MAX_WAITING = 3;
const BUSY_MESSAGE = "a task for this workspace is already running";
const QUEUE_FULL_MESSAGE = `the workspace task queue is full (${QUEUE_MAX_WAITING} waiting tasks max)`;
const AGENT_ERROR_MESSAGE = "agent task failed";
/**
 * The two phrases a run interrupted by the owner's own «Сбросить контекст»
 * settles with: the turn that was in flight ("aborted") and a task that was
 * still waiting in the queue ("dropped"). A reset is not a stop — the session
 * is destroyed, and the chat answers with its own reset copy — but the runner
 * has no `reset` result code, so the reset path genuinely reports itself BY
 * MESSAGE.
 *
 * They are exported for exactly one reason: the chat matches them, and a
 * matcher that restated the literals could drift out of sync with the raiser
 * and start reporting an intentional reset as an agent crash. ONE source, two
 * readers — never a copy (the drift this file's own review flagged).
 */
export const RESET_DROP_MESSAGE = "task dropped because the workspace context was reset";
export const RESET_ABORT_MESSAGE = "task aborted because the workspace context was reset";
/**
 * The `cancelled` code and this message are what a deliberate owner stop
 * reports. It is deliberately NOT shaped like the reset phrases (chat.ts maps
 * those to the reset copy by exact string) and is never matched by string
 * anywhere in the runner: the outcome of a stop is decided by the turn's own
 * `aborted` reason, so a real agent failure can never be mistaken for a stop.
 */
export const CANCELLED_MESSAGE = "task cancelled by the owner";

interface SessionEventLike {
  type: string;
  data: {
    message?: {
      content?: Array<{ type: string; text?: string; toolCallId?: string; isError?: boolean }>;
      /**
       * dsh 0.1.7-rc.1: a tool result is a `role: "tool"` message that carries
       * its own `isError`; the `callId` lives on the source (`{ kind: "tool",
       * callId }`) — the event itself has none.
       */
      isError?: boolean;
      source?: { kind?: string; callId?: string };
    };
    reason?: unknown;
    step?: number;
    callId?: string;
    name?: string;
    /** The raw argument JSON string of a `tool/call`, exactly as the model wrote it. */
    arguments?: string;
    /** The harness failure identity of a `tool/result` (`{ name, code }`), when it has one. */
    error?: unknown;
    /** The whole-list snapshot of a `todo/write`; the latest write wins. */
    todos?: TaskProgressTodo[];
  };
}

/** Structural slice of the Agent returned by the agents registry (see runner.ts). */
interface AgentLike {
  whenIdle(): Promise<void>;
  followup(message: unknown): void;
  /**
   * Agent-owned model choice (dsh 0.2.2): `current()` resolves the durable
   * selection for the next step, `select()` records a new one. Optional because
   * test doubles and older hosts may not expose it.
   */
  model?: {
    current(): { provider: string; model: string } | undefined;
    select(selection: { provider: string; model: string }): void;
  };
  /**
   * The stock dsh seam for stopping work: it aborts the ACTIVE turn (or the
   * between-turn task) and clears queued/steering work unless `keepInbox` is
   * set, and is a no-op when the agent has no activity. It never tears the
   * session down — only `dispose()` does (Task 4 facts). `keepInbox: true` is
   * what makes the stop soft: work already sitting in the agent's own inbox (a
   * message the next task queued) survives, so the conversation continues.
   */
  cancel(cause: { kind: "user" }, options?: { keepInbox?: boolean }): void;
  session: {
    seq: number;
    eventAt(seq: unknown): SessionEventLike | undefined;
  };
}

/**
 * The owned handle `agents.create`/`agents.resume` resolve to
 * (`@deepseek-ai/dsh-agent` AgentHandle). `dispose()` stops the agent loop,
 * unregisters the agent and removes its session — the teardown a context
 * reset needs (Task 1 fact 9). Handles live in the per-key cache between
 * turns and are disposed only on reset or when a turn fails at driver level.
 */
interface AgentHandleLike {
  agent: AgentLike;
  dispose(): Promise<void>;
}

/** One accepted-but-waiting run for a key. */
interface PendingTask {
  ref: WorkspaceRef;
  text: string;
  opts: { sessionId?: string } | undefined;
  resolve(result: TaskResult): void;
}

interface KeyedEntry {
  handle: AgentHandleLike | undefined;
  sessionId: string | undefined;
  memory: MemoryContextAttachmentLike | undefined;
  /** Живой буфер ответа этого агента; окно открывает ход задачи. */
  liveAnswer: LiveAnswer | undefined;
  busy: boolean;
  /** The text of the task currently being executed (for dedupe). */
  activeText: string | undefined;
  queue: PendingTask[];
  /**
   * Set synchronously by reset() before the entry leaves the map. An
   * in-flight executeTurn checks it after every engine await so a reset that
   * lands mid-turn settles the run instead of driving a disposed agent
   * (hang risk) or disposing the same handle twice.
   */
  retired: boolean;
  /**
   * Set by cancel() for the current turn; cleared when that turn settles. A
   * SEPARATE flag from `retired` on purpose: a cancel keeps the entry, the
   * handle and the session alive, so the checkpoints answer "cancelled" where
   * the retired ones answer "reset aborted and the handle was disposed".
   */
  cancelled: boolean;
  /**
   * The session sequence the RUNNING turn starts at, and when it started. Both
   * are set for the moment the turn is submitted and cleared the moment it
   * settles, so a progress read can neither summarize a turn that is only being
   * set up nor one that is already over.
   */
  firstSeq: number | undefined;
  startedAt: number | undefined;
}

function errorMessage(error: unknown, fallback = "unknown error"): string {
  if (error instanceof Error && error.message !== "") return error.message;
  return typeof error === "string" && error !== "" ? error : fallback;
}

/**
 * Aggregate the owned event interval of one turn. Logic copied from
 * packages/bundles/dsh-balbes-host/src/runner.ts (`runPrompt`), which mirrors
 * @deepseek-ai/dsh-headless/lib/index.js minus its stdout/stderr stream and
 * process exit.
 */
interface TurnOutcome {
  text: string;
  reason?: { kind: string; code?: string; message?: string };
}

function summarizeTurn(session: AgentLike["session"], firstSeq: number): TurnOutcome {
  let started = false;
  let text = "";
  let reason: { kind: string; code?: string; message?: string } | undefined;
  const length = session.seq;
  for (let seq = firstSeq; seq < length; seq++) {
    const event = session.eventAt(SessionSeq(seq));
    if (event === undefined) continue;
    if (event.type === "turn/start") {
      started = true;
      continue;
    }
    if (!started) continue;
    if (event.type === "assistant/message") {
      const joined = (event.data.message?.content ?? [])
        .filter((block) => block.type === "text")
        .map((block) => block.text ?? "")
        .join("");
      if (joined !== "") text = joined;
    }
    if (event.type === "turn/end") {
      const r = event.data.reason as
        | { kind: string; error?: { code?: string; message?: string } }
        | undefined;
      if (r?.kind === "error") {
        const detail: { kind: string; code?: string; message?: string } = { kind: "error" };
        if (r.error?.code !== undefined) detail.code = r.error.code;
        if (r.error?.message !== undefined) detail.message = r.error.message;
        reason = detail;
      } else {
        reason = { kind: r?.kind ?? "completed" };
      }
    }
  }
  const outcome: TurnOutcome = { text };
  if (reason !== undefined) outcome.reason = reason;
  return outcome;
}

/**
 * Arguments worth showing in the progress card, by tool. Everything else is
 * omitted: `write`/`edit` arguments carry whole file bodies, and a card that
 * rendered them would push workspace content into the chat. The whitelist is
 * consulted FIRST, so no tool outside it can contribute an argument at all.
 *
 * A `Map` and not an object literal: `PROGRESS_TARGET_ARG["constructor"]` on a
 * plain object answers with an inherited member, so a tool the model named
 * after a prototype member would slip PAST the "whitelist first" rule and could
 * contribute an argument the card must never render. A Map has no prototype
 * chain to inherit from.
 */
const PROGRESS_TARGET_ARG = new Map<string, string>([
  ["read", "file_path"],
  ["read_image", "file_path"],
  ["write", "file_path"],
  ["edit", "file_path"],
  ["glob", "path"],
  ["grep", "path"],
  ["web_search", "query"]
]);
/** Longest target the card may show, before the ellipsis. */
const PROGRESS_TARGET_MAX = 80;
/** How many of the turn's newest steps a progress read returns. */
const PROGRESS_STEP_MAX = 5;

/**
 * The one argument of `tool` the card may show, or nothing.
 *
 * Every failure to answer is `undefined` — a tool outside the whitelist, a
 * malformed argument string (never re-parsed leniently), a missing or non-string
 * or blank value. The result is whitespace-collapsed and capped, because a path
 * may be long, multi-line or contain the model's own newlines.
 */
function progressTarget(tool: string, rawArguments: string): string | undefined {
  const argName = PROGRESS_TARGET_ARG.get(tool);
  if (argName === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArguments);
  } catch {
    return undefined;
  }
  const value = (parsed as Record<string, unknown> | undefined)?.[argName];
  if (typeof value !== "string" || value === "") return undefined;
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed === "") return undefined;
  return collapsed.length > PROGRESS_TARGET_MAX ? `${collapsed.slice(0, PROGRESS_TARGET_MAX)}…` : collapsed;
}

/**
 * The call identity of a `tool/result`. The engine puts it on the model-facing
 * result message, not on the event: `message.source.callId` is the required tool
 * source of that message (dsh 0.1.7-rc.1 `ToolMessageSource`, appended by
 * dsh-agent-loop's `appendToolResult`). A result whose identity cannot be read
 * is left unpaired — a step keeps reporting "running" rather than being
 * credited to the wrong call. The 0.1.5 `tool-result` content-block fallback is
 * kept only for reading older logs.
 */
function resultCallId(message: SessionEventLike["data"]["message"]): string | undefined {
  const source = message?.source;
  if (source?.kind === "tool" && typeof source.callId === "string") return source.callId;
  const block = message?.content?.[0];
  return block?.type === "tool-result" && typeof block.toolCallId === "string" ? block.toolCallId : undefined;
}

/**
 * A `tool/result` reports a failed call when the tool itself said so or when
 * the harness attached a failure identity. Both matter: a sandbox/approval
 * denial is an `isError` result with NO identity, so reading only the identity
 * would render a denied call as a success. dsh 0.1.7-rc.1 carries `isError` on
 * the result message itself; the block-level read is kept only for older logs.
 */
function resultFailed(event: SessionEventLike): boolean {
  return (
    event.data.message?.isError === true ||
    event.data.message?.content?.[0]?.isError === true ||
    event.data.error !== undefined
  );
}

/**
 * Steps, todo list and step number of one turn's event slice: the pure half of
 * {@link AgentTaskRunner.progress}. `firstSeq` is the session sequence the turn
 * started at, so the slice is exactly the turn's own events (the leading
 * `turn/start` is the gate the rest of the file uses too).
 *
 * Only tool NAMES, one whitelisted argument per call, todo text and step numbers
 * are read: no tool result, no assistant text, no event the slice does not own.
 * Steps are returned oldest first, capped to the newest `limit` of them.
 */
export function summarizeProgress(
  session: AgentLike["session"],
  firstSeq: number,
  limit = PROGRESS_STEP_MAX
): { steps: TaskProgressStep[]; todos?: TaskProgressTodo[]; step?: number } {
  const byCallId = new Map<string, TaskProgressStep>();
  const steps: TaskProgressStep[] = [];
  let todos: TaskProgressTodo[] | undefined;
  let step: number | undefined;
  let started = false;
  for (let seq = firstSeq; seq < session.seq; seq++) {
    const event = session.eventAt(SessionSeq(seq));
    if (event === undefined) continue;
    if (event.type === "turn/start") started = true;
    if (!started) continue;
    const data = event.data;
    if (event.type === "step/start" && typeof data.step === "number") step = data.step;
    if (event.type === "todo/write" && Array.isArray(data.todos)) {
      todos = data.todos.map((todo) => ({ content: todo.content, status: todo.status }));
    }
    if (event.type === "tool/call" && typeof data.callId === "string" && typeof data.name === "string") {
      const line: TaskProgressStep = { name: data.name, status: "running" };
      const target = progressTarget(data.name, data.arguments ?? "");
      if (target !== undefined) line.target = target;
      byCallId.set(data.callId, line);
      steps.push(line);
    }
    if (event.type === "tool/result") {
      const callId = resultCallId(data.message);
      const line = callId === undefined ? undefined : byCallId.get(callId);
      if (line !== undefined) line.status = resultFailed(event) ? "failed" : "ok";
    }
  }
  const out: { steps: TaskProgressStep[]; todos?: TaskProgressTodo[]; step?: number } = {
    steps: steps.slice(Math.max(0, steps.length - limit))
  };
  if (todos !== undefined) out.todos = todos;
  if (step !== undefined) out.step = step;
  return out;
}

/**
 * The current global default model. `agentOptions` needs a concrete pair at
 * create/resume time, and every later turn records the pair that is current
 * THEN, so a change made from the admin page or the chat reaches a session
 * that is already alive.
 */
function currentSelection(defaultModel: AgentTaskDeps["defaultModel"]): { provider: string; model: string } {
  return defaultModel?.currentSelection() ?? { provider: "", model: "" };
}

/**
 * Compose the agent-scoped setup every task session receives (create and
 * resume). dsh 0.2.2 owns the model choice inside the Agent (`agent.model`), so
 * this installs only dsh's model-switch notice and leaves the deployment's own
 * tool surface intact; the live default is recorded per turn in `executeTurn`.
 */
export function composeAgentSetup(agentCtx: unknown): void {
  installModelSelection(agentCtx as never);
}

export function createAgentTaskRunner(deps: AgentTaskDeps): AgentTaskRunner {
  const cache = new Map<string, KeyedEntry>();

  async function acquireHandle(
    root: string,
    ref: WorkspaceRef,
    opts: { sessionId?: string } | undefined
  ): Promise<{
    handle: AgentHandleLike;
    sessionId: string;
    memory: MemoryContextAttachmentLike | undefined;
    liveAnswer: LiveAnswer;
  }> {
    const initial = currentSelection(deps.defaultModel);
    const freshSessionId = brandString(`session-${randomUUID()}`);
    // The id the write context must carry is the session the task actually runs
    // in: the resumed one while a resume is in play, the fresh one once a failed
    // resume has abandoned it.
    let resumedSessionId: string | undefined = opts?.sessionId;
    let memory: MemoryContextAttachmentLike | undefined;
    /**
     * Живой поток ответа: agent-scoped слушатель получает кадры ТОЛЬКО этого
     * агента (scope-фильтрация движка) и снимается вместе со scope при
     * dispose. Окно открывает исключительно ход задачи (см. executeTurn),
     * поэтому дельты служебного хода извлечения памяти в буфер не попадают.
     */
    const liveAnswer = createLiveAnswer();
    const listenForAnswer = (agentCtx: unknown): void => {
      (
        agentCtx as {
          on(event: string, listener: (payload: { frame: AssistantFrameLike }) => void): () => void;
        }
      ).on("agent/assistant-stream", ({ frame }) => liveAnswer.accept(frame));
    };
    const setup = (agentCtx: unknown): void => {
      composeAgentSetup(agentCtx);
      deps.approvals?.attach(agentCtx, ref);
      listenForAnswer(agentCtx);
      memory = deps.memory?.attach(
        agentCtx,
        ref.scope === "home" ? { kind: "global" } : { kind: "project", name: ref.name },
        {
          channel: "telegram",
          sessionId: resumedSessionId ?? freshSessionId,
          selection: initial
        }
      );
    };
    if (opts?.sessionId !== undefined) {
      try {
        const handle = await deps.agents.resume({
          resumeSessionId: opts.sessionId,
          agentOptions: initial,
          setup
        });
        return { handle, sessionId: opts.sessionId, memory, liveAnswer };
      } catch (error) {
        // Session missing/corrupt on disk: warn and fall back to a fresh
        // session; the mapping is reset so the plugin repersists the new id.
        resumedSessionId = undefined;
        deps.logger?.warn(
          `dsh-balbes-telegram: resuming session "${opts.sessionId}" failed; creating a fresh session: ${errorMessage(error)}`
        );
      }
    }
    const sessionId = freshSessionId;
    const handle = await deps.agents.create({
      sessionId,
      meta: { cwd: root },
      agentOptions: initial,
      setup
    });
    return { handle, sessionId, memory, liveAnswer };
  }

  /**
   * Dispose one owned handle, never letting a teardown failure escape: the
   * caller has already decided the handle is doomed, and a throwing dispose
   * must not replace the run's real outcome with its own error.
   */
  async function disposeQuietly(handle: AgentHandleLike, what: string): Promise<void> {
    try {
      await handle.dispose();
    } catch (error) {
      deps.logger?.warn(`dsh-balbes-telegram: ${what}: ${errorMessage(error)}`);
    }
  }

  /** One serialized turn: root check, handle acquisition, followup, flush. */
  async function executeTurn(
    key: string,
    entry: KeyedEntry,
    ref: WorkspaceRef,
    text: string,
    opts: { sessionId?: string } | undefined
  ): Promise<TaskResult> {
    let root: string;
    try {
      root = await deps.workspaces.root(
        ref.scope === "home" ? "home" : "project",
        ref.scope === "project" ? ref.name : undefined
      );
    } catch (error) {
      return { ok: false, code: "workspace-gone", message: errorMessage(error, "workspace is unavailable") };
    }
    let handle: AgentHandleLike;
    let sessionId: string | undefined;
    try {
      if (entry.handle === undefined) {
        const acquired = await acquireHandle(root, ref, opts);
        handle = acquired.handle;
        sessionId = acquired.sessionId;
        // reset() may have landed while create/resume was still resolving. The
        // entry it retired had no handle yet, so nobody else can dispose this
        // one — settle the run AND dispose it here, or a registered agent leaks
        // until restart. Never reached twice: the return below skips the
        // error-path disposal, and that path also checks `entry.retired`.
        if (entry.retired) {
          await disposeQuietly(acquired.handle, "disposing the agent orphaned by a mid-create reset failed");
          return { ok: false, code: "agent-error", message: RESET_ABORT_MESSAGE };
        }
        entry.handle = handle;
        entry.sessionId = sessionId;
        entry.memory = acquired.memory;
        entry.liveAnswer = acquired.liveAnswer;
        // A cancel may have landed while create/resume was still resolving:
        // there was no handle to abort yet, only the entry flag. Keep the handle
        // (unlike the retired path above) so the session survives the stop.
        if (entry.cancelled) {
          entry.cancelled = false;
          return { ok: false, code: "cancelled", message: CANCELLED_MESSAGE };
        }
      } else {
        handle = entry.handle;
        sessionId = entry.sessionId;
      }
      const agent = handle.agent;
      await agent.whenIdle();
      // A reset may have retired the entry while the loop was starting (its
      // dispose aborts the parked agent — Task 1 fact 9). Stop here instead
      // of sending a followup into a dying agent: the teardown is owned by
      // reset, so the run settles as an abort, never hangs, and never double-
      // disposes.
      if (entry.retired) {
        return { ok: false, code: "agent-error", message: RESET_ABORT_MESSAGE };
      }
      // Checked AFTER the retired branch on purpose: when a reset and a cancel
      // race, the reset owns the outcome (its abort phrase, its disposal).
      if (entry.cancelled) {
        entry.cancelled = false;
        return { ok: false, code: "cancelled", message: CANCELLED_MESSAGE };
      }
      await entry.memory?.prepare(text);
      // Live default (dsh 0.2.2 owns the choice in the Agent): record the
      // CURRENT global default for this turn, before the first turn event.
      // `agent.model.current()` already resolves the Agent's own fallback, so an
      // unchanged default is a no-op and records nothing.
      const live = currentSelection(deps.defaultModel);
      if (live.provider !== "" && live.model !== "" && agent.model !== undefined) {
        const now = agent.model.current();
        if (now === undefined || now.provider !== live.provider || now.model !== live.model) {
          agent.model.select(live);
        }
      }
      const firstSeq = agent.session.seq;
      // The progress read of THIS turn starts here (progress() reads the pair
      // back); `agent.followup` below is what puts its first event into the log.
      entry.firstSeq = firstSeq;
      entry.startedAt = Date.now();
      // Поток ответа ограничен этим же ходом: служебный ход извлечения памяти
      // окно не открывает, поэтому в буфер не пишет.
      entry.liveAnswer?.startTurn();
      agent.followup(
        createUserMessage({
          content: [{ type: "text", text }],
          source: { kind: "user" }
        }) as never
      );
      await agent.whenIdle();
      if (entry.retired) {
        return { ok: false, code: "agent-error", message: RESET_ABORT_MESSAGE };
      }
      // No flag-only checkpoint here on purpose. Unlike the two checkpoints
      // above (where no turn exists yet, so the flag is the only evidence of a
      // stop), this point is reached with a turn that has an outcome of its
      // own: an owner stop that released this park aborted the turn, so the
      // turn carries the `aborted` reason and the reason gate below classifies
      // it — and when the stop erased the turn before its first step (no
      // `aborted` reason, no answer) that gate classifies it by its emptiness.
      // Deciding "cancelled" from the flag alone would let a cancel landing as
      // the turn was finishing discard a completed answer.
      await deps.sessions.flush(agent.session);

      const outcome = summarizeTurn(agent.session, firstSeq);
      // Отмена подтверждается ПРИЧИНОЙ turn'а, а не только флагом: cancel,
      // пришедший в момент, когда turn уже завершался, не должен превращать
      // успешный результат в «остановлено».
      //
      // The reason alone is not enough. A turn that stops before its first step
      // leaves a `turn/end` shaped exactly like the balanced no-op turns a
      // rejection or an empty claim produces — dsh's turn vocabulary cannot
      // express that case — so an owner stop landing in that window arrives here
      // with a non-`aborted` reason AND no answer. Answering `{ ok: true, text:
      // "" }` for it would report the task the owner deliberately stopped as a
      // completed empty one, which is the one user-visible lie this feature
      // exists to avoid. An empty turn the owner cancelled is therefore a stop,
      // while a turn that really answered keeps its result.
      if (entry.cancelled && (outcome.reason?.kind === "aborted" || outcome.text === "")) {
        return { ok: false, code: "cancelled", message: CANCELLED_MESSAGE };
      }
      if (entry.cancelled) entry.cancelled = false;
      if (outcome.reason?.kind === "error") {
        return {
          ok: false,
          code: "agent-error",
          message: outcome.reason.message ?? outcome.reason.code ?? AGENT_ERROR_MESSAGE
        };
      }
      if (sessionId === undefined) {
        return { ok: false, code: "agent-error", message: AGENT_ERROR_MESSAGE };
      }
      return { ok: true, text: outcome.text, sessionId };
    } catch (error) {
      // A driver-level failure (whenIdle rejected, flush threw, ...) may have
      // wedged the agent loop: dispose it and drop the session mapping so the
      // next run starts clean instead of failing forever. When the entry was
      // retired by reset() the disposal already happened there — never dispose
      // the same handle twice.
      if (!entry.retired && entry.handle !== undefined) {
        const doomed = entry.handle;
        entry.handle = undefined;
        entry.sessionId = undefined;
        entry.memory = undefined;
        entry.liveAnswer = undefined;
        await disposeQuietly(doomed, "disposing the wedged task agent failed");
      }
      return { ok: false, code: "agent-error", message: errorMessage(error, AGENT_ERROR_MESSAGE) };
    }
  }

  /**
   * The p10g service turn: after a successful task that did work, run ONE
   * extraction turn in the SAME session, so the agent proposes durable
   * knowledge through `propose_memory` (review queue, never truth). It never
   * changes the task's result: every failure is contained to a warning, and a
   * driver-level failure gets the same "wedged agent" policy the task path
   * uses. The workspace stays busy for its duration.
   */
  async function runExtractionTurn(entry: KeyedEntry, result: TaskResult): Promise<void> {
    const extraction = entry.memory?.extraction;
    if (!result.ok || extraction === undefined) return;
    if (entry.retired || entry.cancelled) return;
    const handle = entry.handle;
    const taskSeq = entry.firstSeq;
    if (handle === undefined || taskSeq === undefined) return;
    // The gate reads the TOOL CALLS of the task turn from the same window the
    // progress card uses: no model call is spent on the decision.
    const toolCalls = summarizeProgress(handle.agent.session, taskSeq).steps.length;
    if (!extraction.qualifies({ ok: true, toolCalls })) return;
    let directive: string;
    try {
      directive = extraction.begin().message;
    } catch (error) {
      deps.logger?.warn(
        `dsh-balbes-telegram: memory extraction could not start: ${errorMessage(error)}`
      );
      return;
    }
    // The progress read now describes THIS turn: the task's window is over and
    // its result was already computed.
    const extractionSeq = handle.agent.session.seq;
    entry.firstSeq = extractionSeq;
    entry.startedAt = Date.now();
    // Живое окно принадлежит ходу ЗАДАЧИ: служебный ход идёт тем же агентом,
    // поэтому его дельты должны застать окно уже закрытым — ровно как окно
    // прогресса только что передано ему. Иначе текст извлечения памяти попал бы
    // в растущее сообщение владельца, чего канон не допускает.
    entry.liveAnswer?.endTurn();
    try {
      handle.agent.followup(
        createUserMessage({
          content: [{ type: "text", text: directive }],
          // A producer-declared kind (MessageSourceMap is merge-extensible):
          // the session view renders the directive as context, never as an
          // owner prompt.
          source: {
            kind: "balbes-memory-extraction",
            form: "notice",
            summary: EXTRACTION_NOTICE_SUMMARY
          }
        }) as never
      );
      await handle.agent.whenIdle();
      await deps.sessions.flush(handle.agent.session);
      const outcome = summarizeTurn(handle.agent.session, extractionSeq);
      if (outcome.reason?.kind === "error" || outcome.reason?.kind === "aborted") {
        deps.logger?.warn(
          "dsh-balbes-telegram: memory extraction turn ended as " + outcome.reason.kind
        );
      }
    } catch (error) {
      // Driver-level failure: the agent loop is wedged, exactly as a failed
      // task turn leaves it. reset() owns the disposal when it retired the entry.
      if (!entry.retired && entry.handle === handle) {
        entry.handle = undefined;
        entry.sessionId = undefined;
        entry.memory = undefined;
        await disposeQuietly(handle, "disposing the agent wedged by a failed memory extraction turn failed");
      }
      deps.logger?.warn(`dsh-balbes-telegram: memory extraction turn failed: ${errorMessage(error)}`);
    } finally {
      extraction.end();
    }
  }

  /** Run one task, settle its promise, then start the next queued task (FIFO). */
  async function startTurn(key: string, entry: KeyedEntry, task: PendingTask): Promise<void> {
    entry.busy = true;
    entry.activeText = task.text;
    try {
      const result = await executeTurn(key, entry, task.ref, task.text, task.opts);
      // The owner's answer settles BEFORE the service turn: the result is
      // already computed and the caller must not wait for bookkeeping.
      task.resolve(result);
      await runExtractionTurn(entry, result);
    } catch (error) {
      task.resolve({ ok: false, code: "agent-error", message: errorMessage(error, AGENT_ERROR_MESSAGE) });
    } finally {
      entry.busy = false;
      entry.activeText = undefined;
      // The progress read is scoped to the turn that just settled: clearing it
      // BEFORE the next queued task is set up is what keeps a later read from
      // summarizing a turn that is over (the next task's own window has no
      // events yet, so it must report no phase at all).
      entry.firstSeq = undefined;
      entry.startedAt = undefined;
      // Осевший ход не оставляет живого текста: следующий тик чата не должен
      // подхватить чужой или уже доставленный ответ.
      entry.liveAnswer?.endTurn();
      // The stop flag is scoped to the turn it stopped: a cancel that landed as
      // this turn was settling must not misreport the NEXT queued task.
      entry.cancelled = false;
      const next = entry.queue.shift();
      if (next !== undefined && !entry.retired && cache.get(key) === entry) {
        void startTurn(key, entry, next);
      }
    }
  }

  return {
    async run(ref: WorkspaceRef, text: string, opts?: { sessionId?: string }): Promise<TaskResult> {
      await deps.loader?.await();
      const key = workspaceRefKey(ref);
      let entry = cache.get(key);
      if (entry === undefined) {
        entry = {
          handle: undefined,
          sessionId: undefined,
          memory: undefined,
          liveAnswer: undefined,
          busy: false,
          activeText: undefined,
          queue: [],
          retired: false,
          cancelled: false,
          firstSeq: undefined,
          startedAt: undefined
        };
        cache.set(key, entry);
      }
      if (entry.busy) {
        // The active task is never duplicated (a re-delivered message returns
        // busy instead of running the same text twice).
        if (text === entry.activeText || entry.queue.some((pending) => pending.text === text)) {
          return { ok: false, code: "busy", message: BUSY_MESSAGE };
        }
        if (entry.queue.length >= QUEUE_MAX_WAITING) {
          return { ok: false, code: "queue-full", message: QUEUE_FULL_MESSAGE };
        }
        return new Promise<TaskResult>((resolve) => {
          entry!.queue.push({ ref, text, opts, resolve });
        });
      }
      // A fresh task owns a deferred so its promise can settle before the
      // extraction turn that follows it.
      return new Promise<TaskResult>((resolve) => {
        void startTurn(key, entry, { ref, text, opts, resolve });
      });
    },

    async reset(ref: WorkspaceRef): Promise<void> {
      const key = workspaceRefKey(ref);
      const entry = cache.get(key);
      if (entry === undefined) return;
      // Retire FIRST (synchronously): an in-flight turn parked on the engine
      // checks entry.retired at its next checkpoint and settles as an abort
      // instead of driving the disposed agent or disposing it a second time.
      entry.retired = true;
      // Drop every waiting task so its caller never hangs, then dispose the
      // handle (stops the loop, unregisters the agent — Task 1 fact 9) and
      // forget the mapping; the next run starts a clean session.
      while (entry.queue.length > 0) {
        const pending = entry.queue.shift()!;
        pending.resolve({ ok: false, code: "agent-error", message: RESET_DROP_MESSAGE });
      }
      cache.delete(key);
      if (entry.handle !== undefined) {
        await disposeQuietly(entry.handle, "reset dispose failed");
      }
    },

    /**
     * The soft stop, the counterpart of reset(): abort the active turn of this
     * workspace and settle every waiting task as `cancelled`, but keep the
     * handle, the session and the transcript — the owner loses the task, never
     * the context. A cancel with nothing running (or nothing cached) is a no-op
     * that still drains the queue, so a caller can always await it safely.
     */
    async cancel(ref: WorkspaceRef): Promise<{ cancelled: boolean; dropped: number }> {
      // The same readiness gate run() waits on, and the reason it matters here:
      // a task accepted a moment ago is registered on that same tick, so the
      // drain below sees it and settles it as cancelled instead of letting it
      // start as the follow-up turn of a stop the owner already asked for.
      await deps.loader?.await();
      const key = workspaceRefKey(ref);
      const entry = cache.get(key);
      if (entry === undefined) return { cancelled: false, dropped: 0 };
      let dropped = 0;
      while (entry.queue.length > 0) {
        entry.queue.shift()!.resolve({ ok: false, code: "cancelled", message: CANCELLED_MESSAGE });
        dropped += 1;
      }
      if (!entry.busy) return { cancelled: false, dropped };
      // Мягкая отмена: сессия и хэндл остаются живыми, инбокс задач не чистится
      // (keepInbox), поэтому следующая задача продолжает ту же сессию.
      entry.cancelled = true;
      entry.handle?.agent.cancel({ kind: "user" }, { keepInbox: true });
      return { cancelled: true, dropped };
    },

    /**
     * The progress of the workspace's own running turn. Deliberately free of
     * side effects — no loader gate, no lock, no agent call — because a chat
     * poll may read it while a turn is mid-flight. The turn is summarized from
     * the live session log the runner already owns, from the sequence the turn
     * started at; a task that is merely WAITING is reported as queue depth, and
     * a task still being set up (no turn of its own yet) has no phase at all.
     */
    progress(ref: WorkspaceRef): TaskProgress {
      const entry = cache.get(workspaceRefKey(ref));
      if (entry === undefined) return { phase: "idle", steps: [], queued: 0 };
      const queued = entry.queue.length;
      if (!entry.busy || entry.handle === undefined || entry.firstSeq === undefined) {
        return { phase: "idle", steps: [], queued };
      }
      const summary = summarizeProgress(entry.handle.agent.session, entry.firstSeq);
      const out: TaskProgress = {
        phase: "running",
        steps: summary.steps,
        queued,
        startedAt: entry.startedAt ?? Date.now()
      };
      if (entry.activeText !== undefined) out.taskText = entry.activeText;
      if (summary.step !== undefined) out.step = summary.step;
      if (summary.todos !== undefined) out.todos = summary.todos;
      return out;
    },

    /**
     * Живой текст хода задачи. Свободен от побочных эффектов ровно как
     * `progress`: чат читает его, пока ход в полёте, и не должен ни ждать, ни
     * будить агента.
     *
     * Условие `running` — то же, что у `progress()` (`busy && handle &&
     * firstSeq`), ПЛЮС открытое окно хода задачи (спека, `§Архитектура →
     * Read-шов`): «вне хода — `idle`». Служебный ход извлечения памяти (p10g)
     * идёт тем же агентом, но окно на его передаче уже закрыто, поэтому он
     * честно `idle`, а не «running с пустым текстом».
     */
    answer(ref: WorkspaceRef): LiveAnswerSnapshot {
      const entry = cache.get(workspaceRefKey(ref));
      if (entry === undefined) return { phase: "idle" };
      if (!entry.busy || entry.handle === undefined || entry.firstSeq === undefined) {
        return { phase: "idle" };
      }
      const live = entry.liveAnswer;
      if (live === undefined || !live.isOpen()) return { phase: "idle" };
      const snapshot: LiveAnswerSnapshot = { phase: "running", text: live.text() };
      if (entry.activeText !== undefined) snapshot.taskText = entry.activeText;
      return snapshot;
    },

    sessionIdOf(ref: WorkspaceRef): string | undefined {
      return cache.get(workspaceRefKey(ref))?.sessionId;
    },

    snapshot(): Array<{ key: string; sessionId: string }> {
      const out: Array<{ key: string; sessionId: string }> = [];
      for (const [key, entry] of cache) {
        if (entry.sessionId !== undefined) out.push({ key, sessionId: entry.sessionId });
      }
      return out;
    }
  };
}
