/** The server's API as the page sees it (architecture/server.md, "HTTP API" and "Live connection"). */

export type Effort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelInUse {
  provider: string;
  model: string;
  source: "settings" | "detected";
  /** Whether the model can see images; reported for the chat model. */
  vision?: boolean;
  /** The model's thinking levels, weakest first, its default, and the one in use; absent when it has none to choose. */
  effort?: { levels: Effort[]; default: Effort | null; current: Effort | null };
}

/** A model a provider offers for chat. */
export interface ListedModel {
  id: string;
  name?: string;
}

/** An image attached to a message, as the server stores it (`/api/attachments/<id>` serves it). */
export interface AttachmentView {
  id: string;
  name: string;
  media_type: string;
  width: number;
  height: number;
  bytes: number;
}

/** A lane closed with ×: its history stays readable and it can be opened again (web.md, "Sidebar"). */
export interface ClosedLane {
  id: string;
  number: number;
  openedAt: string;
  closedAt: string;
  /** The task it worked last. */
  task: string | null;
}

export interface Lane {
  id: string;
  number: number;
  openedAt: string;
  closedAt: string | null;
  running: boolean;
  waitingForApproval: boolean;
}

export interface Embeddings {
  provider: "ollama" | "openrouter" | "openai" | "custom";
  model: string | null;
  url: string | null;
}

/** The user's name and whether they finished onboarding. */
export interface Profile {
  name: string | null;
  onboarded: boolean;
}

export interface Status {
  home: string;
  ready: boolean;
  setup: string[];
  access: Access;
  profile: Profile;
  models: { chat: ModelInUse | null; router: ModelInUse | null; /** null: compaction uses the chat model. */ compactor: ModelInUse | null; /** Names standard-mode chats. */ titler?: ModelInUse | null };
  embeddings: Embeddings & { state: "ready" | "unavailable"; detail: string | null; index: { documents: number } | null };
  /** The memory decider: asked about each message ("ready"), switched "off", or without an OpenRouter key ("no_key"). */
  decider: "ready" | "off" | "no_key";
  /** Speaking to Socrates: ready with an OpenRouter key, the model that transcribes and its language; older servers leave it out. */
  voice?: { ready: boolean; model: string; language: string | null };
  timeZone: string;
  busy: boolean;
  lanes: Lane[];
  /** Lanes closed in the last week, newest first; older servers leave it out. */
  closedLanes?: ClosedLane[];
  /** The context limit in use and where compaction starts (trigger) and what it compacts to (target); older servers leave it out. */
  context?: { ceiling: number; trigger: number; target: number };
  workingFolder: { id: string; name: string; path: string } | null;
  seq: number;
}

export interface Access {
  scope: "folders" | "full";
  folders: string[];
  approvals: "ask" | "auto";
}

export interface ModelChoice {
  provider: string;
  model: string;
  /** The chat model's thinking level; null or absent is Socrates' default for it. */
  effort?: Effort | null;
}

export interface Settings {
  chat: ModelChoice | null;
  router: ModelChoice | null;
  /** The model that writes history checkpoints when a long turn is compacted; null uses the chat model. */
  compactor: ModelChoice | null;
  /** The model that names standard-mode chats; null: qwen3-30b-a3b-instruct on OpenRouter when there is a key, else the routing model. */
  titler?: ModelChoice | null;
  embeddings: Embeddings;
  inactiveTaskMonths?: number | null;
  timeZone: string | null;
  workingFolder: string | null;
  access: Access;
  profile: Profile;
  /** Memory's switches: save new memories, and show memories to Socrates. */
  memory: { save: boolean; use: boolean; decider: boolean };
  /** What a model costs, in US dollars per million tokens, by model id; over the list prices Socrates looks up. */
  prices: Record<string, { input: number; cachedInput: number | null; cacheWrite: number | null; output: number }>;
  /** The OpenRouter model that turns the microphone's speech into text, and its language (null: detected). */
  voice?: { model: string; language: string | null };
  /** The largest request Socrates sends, in tokens (default 180,000); compaction scales with it. */
  contextTokens?: number;
  /** Where a local Ollama listens. */
  ollama?: { url: string };
}

/** A model provider, its default models and the keys it reads. */
export interface Provider {
  name: string;
  main: string;
  router: string;
  keys: string[];
}

export interface Evidence {
  task: string;
  handle: string;
  tool: string;
  line: string;
  call?: CallView;
  status: "ok" | "error" | null;
  content: string | null;
  truncated: boolean;
  outputLost: boolean;
  captureComplete?: boolean | null;
  captureGap?: "cap" | "write_failed" | "interrupted" | null;
}

/** Standard mode's choice of where a message goes (architecture/server.md, "Live connection"): a goal (null: Chats) and its chat (null: a new one). */
export interface ChatChoice {
  goal: number | null;
  task: number | null;
}

/** What is archived (architecture/server.md, "HTTP API"). */
export interface ArchivedView {
  goals: { number: number; title: string; archivedAt: string; chats: number }[];
  tasks: { goal: { number: number; title: string }; number: number; title: string; archivedAt: string; archiveReason?: string | null }[];
}

export interface GoalView {
  number: number;
  title: string;
  objective: string | null;
  note: string | null;
  noteState?: { freshness: "current" | "outdated" | "unknown"; sourceTurn: string | null; reason: string | null; outcome: string | null };
  status: string;
  general: boolean;
  /** The goal standard mode shows as its plain chats, outside any goal. */
  chats?: boolean;
  workspace: string | null;
  tasks: { number: number; revision?: number; startedAt?: string; title: string; chats?: number; sessions?: {id: string; sequence: number; continuationOf: string | null; handoverRef: string | null; compactions: number; openedAt: string; closedAt: string | null; handover: unknown}[]; status: string; closed?: ClosedBy | null; note: string | null; noteState?: { freshness: "current" | "outdated" | "unknown"; sourceTurn: string | null; reason: string | null; outcome: string | null }; objective?: string; completionCriteria?: string | null }[];
}

/** A goal's or task's status: open, completed, or superseded (replaced by other work). */
export type LedgerStatus = "open" | "completed" | "superseded";

/** Who closed a task that is not open: the user, or Socrates with its reason. */
export interface ClosedBy {
  by: "user" | "socrates";
  reason: string | null;
  at: string;
}

/** Flow mode's "Keep my next message in this task": the task one message goes to, unrouted. */
export interface KeepChoice {
  goal: number;
  task: number;
}

export interface HistoryPart {
  turnId?: string;
  projectTurn: number;
  status: "in_progress" | "completed" | "interrupted" | "failed" | string;
  goal: { number: number; title: string };
  task: { number: number; title: string };
  chat: number;
  lane: number | null;
  /** That lane's id (older servers leave it out). */
  laneId?: string | null;
  handedOff: boolean;
  handoffReason?: "busy_task" | "parallel";
  /** The router's reason for this place, written for the user. */
  reason?: string;
  /** The router's readable thinking for this message (on its first part). */
  routingThinking?: string;
  answer: string | null;
  interrupted: string | null;
  /** Why a completed part ended: "final", or the limit it reached. */
  stop?: string | null;
  toolCalls: { handle: string; line: string; status: "ok" | "error" | null }[];
}

export interface ClarificationView {
  turnId: string;
  requestId: string;
  messageSeq: number;
  at: string;
  message: string;
  conversation: string;
  question: string;
  detail: string;
  answer: string | null;
  answerEventId: string | null;
  state: "pending" | "resuming" | "answered" | "cancelled";
  error: string | null;
}

export interface HistoryItem {
  attachments?: AttachmentView[];
  throughSeq?: number;
  activities?: Activity[];
  id: string;
  /** The message event's sequence number. */
  seq: number;
  pageSeq?: number;
  at: string;
  message: string;
  unrouted: boolean;
  /** Why the message never ran, when a restart left it unplaced. */
  dropped?: string;
  question: string | null;
  clarification?: ClarificationView | null;
  target?: Place | null;
  parts: HistoryPart[];
}

export interface History {
  seq?: number;
  items: HistoryItem[];
  next: number | null;
}

export interface Folders {
  path: string;
  parent: string | null;
  folders: { name: string; path: string }[];
}

/** A tool call in plain words (architecture/server.md, "Live activity"). */
export interface CallView {
  kind: "read" | "search" | "edit" | "terminal" | "memory" | "note" | "capability" | "other";
  /** The tool's own name ("read", "grep", "terminal_control"…); older servers leave it out. */
  tool?: string;
  verb: string;
  active: string;
  target: string;
  detail: string | null;
  /** A command's whole text (home as ~, a leading `cd` moved to `folder`); older servers leave these out. */
  command?: string;
  /** The folder a command ran in, or null for the working folder. */
  folder?: string | null;
  lines?: number;
}

/** What a tool call returned, in a form to read. */
export interface ResultView {
  summary: string | null;
  preview: string;
  truncated: boolean;
  diff: string | null;
  verb: string | null;
  /** A target only the result can tell (the capability a ref named); older servers leave it out. */
  target?: string;
  ms: number | null;
  /** Whether the call, or the command it ran, failed; older servers leave it out. */
  failed?: boolean;
  /** A command's output: how many lines it printed, and whether all of it is saved apart. */
  lines?: number | null;
  saved?: boolean;
}

/** A chat as the page names it: its goal, its task, and which chat of the task. */
export interface Place {
  goal: { number: number; title: string };
  task: { number: number; title: string };
  chat: number;
}

export type ActivityBody =
  | { kind: "message"; text: string; attachments?: AttachmentView[]; requestId?: string; target?: Place }
  | { kind: "routed"; turnId: string; messageSeq?: number | null; projectTurn: number; goal: { number: number; title: string }; task: { number: number; title: string }; chat?: number; lane: number | null; redoneFrom?: Place; clarification?: ClarificationView; reason?: string }
  /** The turn's question was asked again in another task; the turn is set aside. */
  | { kind: "redone"; turnId: string; to: Place }
  /** Memory changed in this turn: saved by its answer, or changed later on the Memory page. */
  | { kind: "memory"; turnId: string; change: "saved" | "edited" | "forgotten"; memory: { handle: string; number: number; text: string; kind: MemoryKind; everywhere: boolean } }
  /** The turn's step after the answer wrote or removed one of the project's notes. */
  | { kind: "note"; turnId: string; change: "saved" | "removed"; note: { level: "task" | "goal"; name: string; title: string } }
  | { kind: "question"; turnId: string; text: string; clarification?: ClarificationView }
  | { kind: "clarification_changed"; turnId: string; clarification: ClarificationView }
  | { kind: "step"; turnId: string; text: string; thinking?: string | null; thinkingTruncated?: boolean }
  | { kind: "tool_started"; turnId: string; task: string; handle: string; line: string; call: CallView }
  | { kind: "tool_finished"; turnId: string; task: string; handle: string; status: "ok" | "error"; result: ResultView }
  | { kind: "answer"; turnId: string; text: string }
  | { kind: "finished"; turnId: string; status: "completed" | "interrupted"; reason: string | null; partial?: string | null; stop?: string | null }
  | { kind: "handed_off"; turnId: string; lane: number; laneId?: string; goal?: { number: number; title: string }; task?: { number: number; title: string }; reason?: "busy_task" | "parallel" }
  /** A later message for the turn's task was folded into it while it ran. */
  | { kind: "steered"; turnId: string; steeredTurnId: string; steeredSeq?: number | null; text: string }
  | { kind: "lane"; laneId: string; number: number; state: "opened" | "closed" }
  | { kind: "approval_decided"; turnId: string | null; granted: boolean; detail: string; handle?: string | null }
  | { kind: "warning"; turnId: string | null; detail: string }
  | { kind: "ledger" };

export interface OriginalRequest {id: string; seq: number; at: string; message: string; attachments: AttachmentView[]}
export type Activity = { seq: number; at: string; conversation: string; requestSeq?: number; original?: OriginalRequest } & ActivityBody;

export interface PendingApproval {
  id: string;
  conversation: string;
  lane: number | null;
  turnId: string | null;
  task: string | null;
  kind: string;
  tool: string;
  detail: string;
  preview: string | null;
}

export interface LiveState {
  settings?: Settings;
  seq: number;
  ready: boolean;
  setup: string[];
  access: Access;
  busy: boolean;
  lanes: Lane[];
  closedLanes?: ClosedLane[];
  /** The tasks with a message working in them now (standard mode's busy chats). */
  working?: { goal: number; task: number }[];
  /** Waiting messages: for the main conversation, or for their standard-mode chat. */
  queue: { id: string; text: string; attachments?: AttachmentView[]; chat?: ChatChoice; replyTo?: string }[];
  approvals: PendingApproval[];
  routingQuestions?: ClarificationView[];
}

/** A terminal session the agent started, as the terminal panel lists it (apps/server/src/terminals.ts). */
/** Where a terminal was started: the user's own shell, or Socrates' in the main conversation, a lane or a standard-mode chat. */
export interface TerminalOwner {
  by: "agent" | "user";
  strand: "main" | "lane" | "chat" | null;
  lane: { id: string; number: number; open: boolean } | null;
  goal: string | null;
  goalNumber: number | null;
  taskNumber: number | null;
}

export interface TerminalView {
  id: string;
  name: string;
  command: string;
  cwd: string;
  /** The task that started it, by title. */
  task: string | null;
  /** Whose it is (web.md, "Whose terminal"). */
  owner: TerminalOwner;
  /** Socrates is waiting on it right now. */
  watched: boolean;
  status: "running" | "exited";
  exitCode: number | null;
  signal: string | null;
  reason: string | null;
  /** A terminal the user can type into; over pipes it only shows output. */
  pty: boolean;
  background: boolean;
  ready: boolean | null;
  inputRequired: boolean;
  ports: number[];
  cols: number | null;
  rows: number | null;
  startedAt: string;
  exitedAt: string | null;
}

/** What a message is doing before its first model step, as the server reports it (live only). */
export type ProgressStage = "remembering" | "recalling" | "routing" | "searching" | "rechecking" | "escalating" | "waiting" | "steering" | "slot" | "preparing" | "starting";
/** `detail`: for a search, what it looked for. */
export interface ProgressStep { stage: ProgressStage; at: string; detail?: string }

export type ServerMessage =
  | ({ type: "state" } & LiveState)
  | ({ type: "activity" } & Activity)
  | { type: "draft"; conversation: string; turnId: string; call: number; kind: "narration" | "answer" | "thinking" | "output"; handle?: string; text: string; length?: number }
  /** `seq`: the saved message, when it was bound at once (a standard-mode chat's), so a message queued and started later is known as this page's. */
  | { type: "accepted"; id: string; conversation: string; seq?: number }
  | ({ type: "approval" } & PendingApproval)
  | { type: "handed_off"; id: string; conversation: string; lane: number; mainReleased: boolean; reason?: "busy_task" | "parallel" }
  | { type: "status"; id: string; conversation: string; text: string }
  /** The stages so far of a message getting started; `seq` is its saved request, once recorded. */
  | { type: "progress"; id: string; conversation: string; seq?: number; trail: ProgressStep[]; /** The router's thinking so far (its end), and its whole length. */ thinking?: string; thinkingLength?: number }
  | { type: "result"; id: string; conversation: string; result: { kind: string; text: string; notices: string[] } }
  | { type: "error"; id?: string; conversation?: string; code: string; message: string }
  | { type: "reset"; seq: number }
  | { type: "terminals"; terminals: TerminalView[] }
  | { type: "terminal_replay"; session: string; data: string; cols: number | null; rows: number | null }
  | { type: "terminal_output"; session: string; data: string }
  | { type: "terminal_restarted"; session: string; next: string };

/** What a page sends on the live connection. */
export type Command =
  | { type: "hello"; after?: number }
  | { type: "send"; id: string; text: string; to: string; attachments?: { id: string; name: string }[]; chat?: ChatChoice; keep?: KeepChoice }
  | { type: "reply"; id: string; clarification: string; text: string }
  | { type: "cancel_question"; clarification: string }
  | { type: "queue"; id: string; text: string; attachments?: { id: string; name: string }[]; chat?: ChatChoice; keep?: KeepChoice }
  | { type: "redo"; id: string; turn: string; chat?: ChatChoice; general?: true }
  | { type: "queue_remove"; id: string }
  | { type: "queue_to_lane"; id: string }
  | { type: "cancel"; conversation: string; chat?: ChatChoice }
  | { type: "approve"; approval: string; granted: boolean }
  | { type: "close_lane"; lane: string }
  | { type: "reopen_lane"; lane: string }
  | { type: "terminal_open" | "terminal_shut" | "terminal_stop" | "terminal_restart" | "terminal_dismiss"; session: string }
  | { type: "terminal_input"; session: string; data: string }
  | { type: "terminal_resize"; session: string; cols: number; rows: number };

/** Lanes that may run at once beside the main conversation. */
export const MAX_RUNNING_LANES = 4;
/** Standard-mode chats that may run at once; another waits in the queue. */
export const MAX_RUNNING_CHATS = 4;

/** about: who the user is; preference: how they want work done; knowledge: a decision or fact for later. */
export type MemoryKind = "about" | "preference" | "knowledge";

/** A goal's or one task's work memory: its index and topics, newest first. */
export interface WorkMemoryPart {
  /** Its folder under the memory folder, such as goals/g4-socrates/tasks/t2-routing. */
  folder: string;
  index: string | null;
  topics: { name: string; text: string; updatedAt: string }[];
  updatedAt: string;
}

/** One goal's work memory, then each task's inside it, as Settings > Memory shows it. */
export interface WorkMemoryGoalView {
  goal: { number: number; title: string; general: boolean };
  /** The goal's own memory, or null when only its tasks hold some. */
  own: WorkMemoryPart | null;
  tasks: (WorkMemoryPart & { task: { number: number; title: string } })[];
  updatedAt: string;
}

/** One memory as the Memory page shows it. */
export interface MemoryView {
  number: number;
  handle: string;
  kind: MemoryKind;
  text: string;
  by: "agent" | "user";
  /** Null: it applies everywhere. */
  goal: { number: number; title: string; /** Its memory folder, under memory/ in the data folder. */ folder: string } | null;
  /** Where it was said, or null for one added on the page. */
  source: (Place & { at: string }) | null;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  /** Shown to Socrates in every request (in its goal, for a goal's own). */
  alwaysOn: boolean;
  /** How often it was offered beyond the always-on part, and when last. */
  uses: number;
  lastUsedAt: string | null;
}
