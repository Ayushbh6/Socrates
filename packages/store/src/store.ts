import { DatabaseSync } from "node:sqlite";
import { CONTINUATION_NOTE_MAX_CHARS, GOAL_NOTE_MAX_CHARS, noteLength, type Attachment, type EventPayloads, type EventRefs, type EventType, MEMORY_PROFILE_MAX_TOKENS, MEMORY_TEXT_MAX_CHARS, type MemoryAuthor, type MemoryKind, type StoredEvent, type TurnStop } from "@socrates/contracts";
import { type Clock, countTokens, newId, systemClock, truncateToTokens } from "@socrates/shared";
import { MIGRATIONS, SCHEMA_SQL, SCHEMA_VERSION } from "./schema";

export type LedgerStatus = "open" | "completed" | "superseded";

export interface Workspace {
  id: string;
  name: string;
  rootPath: string | null;
  createdAt: string;
}

export interface Goal {
  id: string;
  number: number;
  workspaceId: string | null;
  title: string;
  status: LedgerStatus;
  general: boolean;
  /** The durable outcome the goal works toward; null for goals created before objectives existed. */
  objective: string | null;
  note: string | null;
  noteRevision: number;
  createdAt: string;
  updatedAt: string;
  /** When it was archived; null while it is in use. */
  archivedAt: string | null;
}

export interface Task {
  id: string;
  goalId: string;
  number: number;
  title: string;
  objective: string;
  /** How the task's outcome is known to be done; null when it was never proposed. */
  completionCriteria: string | null;
  status: LedgerStatus;
  general: boolean;
  continuationNote: string | null;
  revision: number;
  startedAt: string;
  updatedAt: string;
  completedAt: string | null;
  /** When it was archived; null while it is in use. */
  archivedAt: string | null;
}

export interface Chat {
  id: string;
  taskId: string;
  ordinal: number;
  continuationOf: string | null;
  handoverRef: string | null;
  compactionCount: number;
  openedAt: string;
  closedAt: string | null;
}

export interface Turn {
  id: string;
  projectTurn: number;
  kind: "task" | "clarification";
  goalId: string | null;
  taskId: string | null;
  chatId: string | null;
  partOrder: number | null;
  userEventId: string;
  responseEventId: string | null;
  workspaceConfidence: "high" | "low" | null;
  gateArmed: boolean;
  status: "in_progress" | "completed" | "interrupted";
  createdAt: string;
  completedAt: string | null;
  /** The lane the turn ran in; null for the main conversation. */
  laneId: string | null;
}

/** A routing question inside one durable request. Internal turn records remain exact. */
export interface Clarification {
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

/** A parallel lane (agent-harness.md, "Lanes"). */
export interface Lane {
  id: string;
  number: number;
  openedAt: string;
  closedAt: string | null;
}

export interface Anchor {
  id: string;
  goalId: string;
  path: string;
  role: string;
  status: "provisional" | "active" | "superseded";
  summary: string;
}

/** One stored user message with its visible response and every turn it was bound to. */
export interface Exchange {
  userEventId: string;
  userMessage: string;
  /** Names of the images the user attached to the message. */
  attachments: string[];
  response: string;
  at: string;
  projectTurns: number[];
  kind: "task" | "clarification";
  bindings: { goalId: string; taskId: string }[];
}

export interface CurrentBinding {
  goal: Goal;
  task: Task;
  chat: Chat;
}

export interface FtsHit {
  entity: "goal" | "task";
  entityId: string;
  goalId: string;
  /** SQLite bm25(): lower (more negative) is better. */
  bm25: number;
}

/** Event references of work bound to a task. */
export interface TaskRefs extends EventRefs {
  goal_id: string;
  task_id: string;
}

/** One persisted tool call and its result, addressed by its permanent task-local handle. */
export interface Evidence {
  taskId: string;
  number: number;
  handle: string;
  callId: string;
  tool: string;
  turnId: string | null;
  input: unknown;
  status: "ok" | "error" | null;
  result: EventPayloads["tool_completed"] | null;
  createdAt: string;
}

/** One completed Q&A pair as `context_retrieve search` returns it. */
export interface ExchangeHit {
  turnId: string;
  projectTurn: number;
  taskId: string;
  goalId: string;
  at: string;
  userMessage: string;
  response: string;
}

export interface ActiveCapability {
  goalId: string;
  kind: "skill" | "mcp";
  name: string;
  version: string;
  digest: string;
  activatedAt: string;
}

export interface TaskFact {
  kind: "file_changed" | "command" | "test" | "capability";
  value: string;
  createdAt: string;
}

/** A history checkpoint or handover capsule of a task, addressed as `hc-N`. */
export interface HistoryRecord {
  taskId: string;
  number: number;
  handle: string;
  kind: "checkpoint" | "handover";
  chatId: string;
  turnId: string | null;
  /** Covered project-turn range; 0/0 when the record covers no turns. */
  from: number;
  to: number;
  content: unknown;
  mechanical: boolean;
  createdAt: string;
}

/** One thing Socrates remembers about the user (agent-harness.md, "Memory"). */
/** A goal's or one task's index, or one of its topics, as it stands now (agent-harness.md, "Work memory"). */
export interface WorkMemoryEntry {
  goalId: string;
  /** Null for the goal's own memory; the task's id for a task's. */
  taskId: string | null;
  /** Null for the index; the topic's name otherwise. */
  name: string | null;
  text: string;
  /** The turn whose step wrote it last. */
  turnId: string | null;
  updatedAt: string;
}

export interface Memory {
  id: string;
  number: number;
  /** The permanent handle, "m4". */
  handle: string;
  kind: MemoryKind;
  /** Null: it applies everywhere; else the one goal it belongs to. */
  goalId: string | null;
  text: string;
  by: MemoryAuthor;
  /** The turn it was said in, or null for one the user added on the Memory page. */
  sourceTurnId: string | null;
  createdAt: string;
  updatedAt: string;
  forgottenAt: string | null;
  /** How often it was offered to the agent beyond the always-on part, and when last. */
  uses: number;
  lastUsedAt: string | null;
}

export interface TaskWithGoal {
  task: Task;
  goal: Goal;
  workspace: Workspace | null;
}

type Row = Record<string, unknown>;

const str = (v: unknown): string => String(v);
const toWorkMemory = (r: Row): WorkMemoryEntry => {
  const key = String(r.key);
  return { goalId: String(r.goal_id), taskId: r.scope === "goal" ? null : String(r.scope), name: key === "index" ? null : key.slice("topic:".length), text: String(r.text), turnId: r.turn_id === null || r.turn_id === undefined ? null : String(r.turn_id), updatedAt: String(r.updated_at) };
};
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
/** The turns of one conversation: the main one (null) or a lane, which takes one parameter. */
const channel = (laneId: string | null): string => (laneId ? "lane_id = ?" : "lane_id IS NULL");
const num = (v: unknown): number => Number(v);

/** A turn of a goal and task that are not archived, for queries on `turns`. */
const LIVE_TURN = "(turns.task_id IS NULL OR (turns.task_id NOT IN (SELECT id FROM tasks WHERE archived_at IS NOT NULL) AND turns.goal_id NOT IN (SELECT id FROM goals WHERE archived_at IS NOT NULL)))";

/** A main-conversation turn, or one asked there and moved to a lane (`turn_moved_to_lane`). */
const MOVED_FROM_MAIN = "(turns.lane_id IS NULL OR turns.id IN (SELECT turn_id FROM events WHERE type = 'turn_moved_to_lane' AND turn_id IS NOT NULL))";

/** A turn not set aside by a redo (`turn_redone`). */
const NOT_REDONE = "turns.id NOT IN (SELECT turn_id FROM events WHERE type = 'turn_redone' AND turn_id IS NOT NULL)";

/**
 * What looks like a credential: API keys and tokens of the common providers,
 * private keys, JWTs, "password: ..." and any long run of letters and digits.
 * Memory refuses them (agent-harness.md, "Memory").
 */
const SECRET_PATTERNS = [
  /\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./,
  /\b(?:password|passwd|passphrase|api[_ -]?key|secret|token)\s*(?:is|[:=])\s*\S{4,}/i,
  /(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}/,
];

export function looksSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

/** A memory as it is kept: one line, trimmed, short, and never a secret. */
function memoryText(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) throw new StoreError("A memory cannot be empty.");
  if (clean.length > MEMORY_TEXT_MAX_CHARS) throw new StoreError(`A memory is at most ${MEMORY_TEXT_MAX_CHARS} characters; this one has ${clean.length}.`);
  if (looksSecret(clean)) throw new StoreError("That looks like a password, key or token; Socrates does not remember secrets.");
  return clean;
}

/** A name the user typed: trimmed, on one line, and not empty. */
function chosenTitle(title: string): string {
  const text = title.replace(/\s+/g, " ").trim();
  if (!text) throw new StoreError("A name cannot be empty.");
  return text;
}

function toGoal(r: Row): Goal {
  return {
    id: str(r.id),
    number: num(r.goal_number),
    workspaceId: strOrNull(r.workspace_id),
    title: str(r.title),
    status: str(r.status) as LedgerStatus,
    general: num(r.is_general) === 1,
    objective: strOrNull(r.objective),
    note: strOrNull(r.note),
    noteRevision: num(r.note_revision),
    createdAt: str(r.created_at),
    updatedAt: str(r.updated_at),
    archivedAt: strOrNull(r.archived_at),
  };
}

function toTask(r: Row): Task {
  return {
    id: str(r.id),
    goalId: str(r.goal_id),
    number: num(r.task_number),
    title: str(r.title),
    objective: str(r.objective),
    completionCriteria: strOrNull(r.completion_criteria),
    status: str(r.status) as LedgerStatus,
    general: num(r.is_general) === 1,
    continuationNote: strOrNull(r.continuation_note),
    revision: num(r.revision),
    startedAt: str(r.started_at),
    updatedAt: str(r.updated_at),
    completedAt: strOrNull(r.completed_at),
    archivedAt: strOrNull(r.archived_at),
  };
}

function toChat(r: Row): Chat {
  return {
    id: str(r.id),
    taskId: str(r.task_id),
    ordinal: num(r.ordinal),
    continuationOf: strOrNull(r.continuation_of),
    handoverRef: strOrNull(r.handover_ref),
    compactionCount: num(r.compaction_count),
    openedAt: str(r.opened_at),
    closedAt: strOrNull(r.closed_at),
  };
}

function toTurn(r: Row): Turn {
  return {
    id: str(r.id),
    projectTurn: num(r.project_turn),
    kind: str(r.kind) as Turn["kind"],
    goalId: strOrNull(r.goal_id),
    taskId: strOrNull(r.task_id),
    chatId: strOrNull(r.chat_id),
    partOrder: r.part_order === null ? null : num(r.part_order),
    userEventId: str(r.user_event_id),
    responseEventId: strOrNull(r.response_event_id),
    workspaceConfidence: strOrNull(r.workspace_confidence) as Turn["workspaceConfidence"],
    gateArmed: num(r.gate_armed) === 1,
    status: str(r.status) as Turn["status"],
    createdAt: str(r.created_at),
    completedAt: strOrNull(r.completed_at),
    laneId: strOrNull(r.lane_id),
  };
}

function toLane(r: Row): Lane {
  return { id: str(r.id), number: num(r.lane_number), openedAt: str(r.opened_at), closedAt: strOrNull(r.closed_at) };
}

function toHistoryRecord(r: Row): HistoryRecord {
  return {
    taskId: str(r.task_id),
    number: num(r.number),
    handle: `hc-${num(r.number)}`,
    kind: str(r.kind) as HistoryRecord["kind"],
    chatId: str(r.chat_id),
    turnId: strOrNull(r.turn_id),
    from: num(r.from_turn),
    to: num(r.to_turn),
    content: JSON.parse(str(r.content)),
    mechanical: num(r.mechanical) === 1,
    createdAt: str(r.created_at),
  };
}

function toMemory(r: Row): Memory {
  return {
    id: str(r.id),
    number: num(r.number),
    handle: `m${num(r.number)}`,
    kind: str(r.kind) as MemoryKind,
    goalId: strOrNull(r.goal_id),
    text: str(r.text),
    by: str(r.author) as MemoryAuthor,
    sourceTurnId: strOrNull(r.source_turn_id),
    createdAt: str(r.created_at),
    updatedAt: str(r.updated_at),
    forgottenAt: strOrNull(r.forgotten_at),
    uses: num(r.use_count ?? 0),
    lastUsedAt: strOrNull(r.last_used_at),
  };
}

function toWorkspace(r: Row): Workspace {
  return { id: str(r.id), name: str(r.name), rootPath: strOrNull(r.root_path), createdAt: str(r.created_at) };
}

export class StoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreError";
  }
}

export const GENERAL_GOAL_TITLE = "General conversation";
export const GENERAL_TASK_TITLE = "General";

/** A day's general task: "General · Thu 9 Oct". */
export function generalTaskTitle(at: Date, timeZone: string): string {
  return `${GENERAL_TASK_TITLE} · ${new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone }).format(at)}`;
}

function localDay(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone }).format(at);
}

export interface OpenStoreOptions {
  /** File path, or ":memory:" for an ephemeral store. */
  path: string;
  clock?: Clock;
}

/**
 * The event log and ledger. Every mutation runs in a transaction that appends
 * its event first and then advances the projections, so the projections can
 * always be explained by the log.
 */
export class LedgerStore {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  private txDepth = 0;
  private readonly listeners = new Set<(event: StoredEvent) => void>();
  /** Events written inside the open transaction, announced only once it commits. */
  private uncommitted: StoredEvent[] = [];
  private announcing = false;
  private readonly announcements: StoredEvent[] = [];

  private constructor(db: DatabaseSync, clock: Clock) {
    this.db = db;
    this.clock = clock;
  }

  static open(options: OpenStoreOptions): LedgerStore {
    const db = new DatabaseSync(options.path);
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      if (options.path !== ":memory:") db.exec("PRAGMA journal_mode = WAL;");
      db.exec(SCHEMA_SQL);
      const store = new LedgerStore(db, options.clock ?? systemClock);
      const version = store.getMeta("schema_version");
      if (version === null) store.setMeta("schema_version", String(SCHEMA_VERSION));
      else {
        let current = Number(version);
        const from = current;
        if (current > SCHEMA_VERSION) throw new StoreError(`Unsupported store schema version ${version}; expected ${SCHEMA_VERSION}.`);
        store.transaction(() => {
          while (current < SCHEMA_VERSION) {
            const migration = MIGRATIONS[current];
            if (migration === undefined) throw new StoreError(`No migration from store schema version ${current}.`);
            if (typeof migration === "function") migration(db);
            else db.exec(migration);
            current++;
            store.setMeta("schema_version", String(current));
          }
          if (from < 3) store.rebuildExchangeIndex();
          if (from < 8) store.rebuildMemoryIndex();
        });
      }
      return store;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  now(): string {
    return this.clock.now().toISOString();
  }

  /** Run `fn` atomically. Nested calls use savepoints. */
  transaction<T>(fn: () => T): T {
    const depth = this.txDepth;
    const savepoint = `sp_${depth}`;
    const mark = this.uncommitted.length;
    this.db.exec(depth === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${savepoint}`);
    this.txDepth++;
    let committed = false;
    try {
      const result = fn();
      this.db.exec(depth === 0 ? "COMMIT" : `RELEASE ${savepoint}`);
      committed = depth === 0;
      return result;
    } catch (error) {
      this.db.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
      // Events of a rolled-back transaction or savepoint never happened.
      this.uncommitted.length = mark;
      throw error;
    } finally {
      this.txDepth--;
      if (committed) this.announce(this.uncommitted.splice(0));
    }
  }

  /**
   * Be told of every event once it is durable: right after it is written, or
   * when its transaction commits; never for a rolled-back one. Listeners run
   * synchronously and must be cheap; their errors are ignored. Returns the
   * unsubscribe function. Events restored from a log are not announced.
   */
  onEvent(listener: (event: StoredEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private announce(events: StoredEvent[]): void {
    for (const event of events) this.announcements.push(event);
    if (this.announcing) return;
    this.announcing = true;
    try {
      // A listener may write another event. Deliver the committed batch first,
      // preserving sequence order for every listener and reconnect cursor.
      for (let i = 0; i < this.announcements.length; i++) {
        for (const listener of this.listeners) {
          try { listener(this.announcements[i]!); } catch {}
        }
      }
    } finally {
      this.announcements.length = 0;
      this.announcing = false;
    }
  }

  private all(sql: string, ...params: (string | number | null)[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }

  private get(sql: string, ...params: (string | number | null)[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }

  private run(sql: string, ...params: (string | number | null)[]): void {
    this.db.prepare(sql).run(...params);
  }

  getMeta(key: string): string | null {
    const row = this.get("SELECT value FROM meta WHERE key = ?", key);
    return row ? str(row.value) : null;
  }

  setMeta(key: string, value: string): void {
    this.run("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
  }

  // ── Event log ────────────────────────────────────────────────────────────

  appendEvent<T extends EventType>(type: T, payload: EventPayloads[T], refs: EventRefs = {}): StoredEvent<T> {
    const id = newId("evt");
    const at = this.now();
    this.run(
      "INSERT INTO events (id, type, at, goal_id, task_id, chat_id, turn_id, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      type,
      at,
      refs.goal_id ?? null,
      refs.task_id ?? null,
      refs.chat_id ?? null,
      refs.turn_id ?? null,
      JSON.stringify(payload),
    );
    const row = this.get("SELECT seq FROM events WHERE id = ?", id);
    const event: StoredEvent<T> = {
      seq: num(row?.seq),
      id,
      type,
      at,
      goal_id: refs.goal_id ?? null,
      task_id: refs.task_id ?? null,
      chat_id: refs.chat_id ?? null,
      turn_id: refs.turn_id ?? null,
      payload,
    };
    if (this.txDepth > 0) this.uncommitted.push(event as StoredEvent);
    else this.announce([event as StoredEvent]);
    return event;
  }

  getEvent(id: string): StoredEvent | null {
    const r = this.get("SELECT * FROM events WHERE id = ?", id);
    return r ? this.toEvent(r) : null;
  }

  /** The event with this sequence number, as activities name it. */
  getEventBySeq(seq: number): StoredEvent | null {
    const r = this.get("SELECT * FROM events WHERE seq = ?", seq);
    return r ? this.toEvent(r) : null;
  }

  listEvents(filter: { type?: EventType; turnId?: string; taskId?: string; goalId?: string; afterSeq?: number } = {}): StoredEvent[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.afterSeq !== undefined) (where.push("seq > ?"), params.push(filter.afterSeq));
    if (filter.type) (where.push("type = ?"), params.push(filter.type));
    if (filter.turnId) (where.push("turn_id = ?"), params.push(filter.turnId));
    if (filter.taskId) (where.push("task_id = ?"), params.push(filter.taskId));
    if (filter.goalId) (where.push("goal_id = ?"), params.push(filter.goalId));
    const sql = `SELECT * FROM events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY seq`;
    return this.all(sql, ...params).map((r) => this.toEvent(r));
  }

  private toEvent(r: Row): StoredEvent {
    return {
      seq: num(r.seq),
      id: str(r.id),
      type: str(r.type) as EventType,
      at: str(r.at),
      goal_id: strOrNull(r.goal_id),
      task_id: strOrNull(r.task_id),
      chat_id: strOrNull(r.chat_id),
      turn_id: strOrNull(r.turn_id),
      payload: JSON.parse(str(r.payload)),
    };
  }

  /** Persist the exact user message before anything else happens to it. */
  recordUserMessage(text: string, laneId: string | null = null, attachments: Attachment[] = [], redoOf: string | null = null, metadata: Pick<EventPayloads["user_message"], "chosen_task_id" | "context_from_task" | "received_at"> = {}): StoredEvent<"user_message"> {
    return this.appendEvent("user_message", { text, ...(laneId ? { lane_id: laneId } : {}), ...(attachments.length ? { attachments } : {}), ...(redoOf ? { redo_of: redoOf } : {}), ...metadata });
  }

  /** Resolve both explicit replies and the links recorded by older versions. */
  requestRoot(userEventId: string): StoredEvent<"user_message"> {
    const event = this.getEvent(userEventId);
    if (!event || event.type !== "user_message") throw new StoreError("The original request is missing.");
    const p = event.payload as EventPayloads["user_message"];
    const bound = this.get("SELECT json_extract(payload, '$.request_event_id') AS request_id FROM events WHERE type = 'turn_bound' AND json_extract(payload, '$.user_event_id') = ? LIMIT 1", userEventId);
    const root = p.reply_to ? this.requireTurn(p.reply_to).userEventId : strOrNull(bound?.request_id) ?? userEventId;
    return root === userEventId ? {...event, at: p.received_at ?? event.at} as StoredEvent<"user_message"> : this.requestRoot(root);
  }

  requestMessages(requestId: string): StoredEvent<"user_message">[] {
    const root = this.requestRoot(requestId);
    const turns = this.turnsForUserEvent(root.id).filter(t => t.kind === "clarification");
    const ids = new Set([root.id]);
    for (const t of turns) {
      for (const e of this.all("SELECT id FROM events WHERE type = 'user_message' AND json_extract(payload, '$.reply_to') = ?", t.id)) ids.add(str(e.id));
      for (const e of this.all("SELECT json_extract(payload, '$.user_event_id') AS id FROM events WHERE type = 'turn_bound' AND json_extract(payload, '$.clarification_turn_id') = ?", t.id)) ids.add(str(e.id));
    }
    return [...ids].map(id => this.getEvent(id) as StoredEvent<"user_message">).sort((a,b) => a.seq-b.seq);
  }

  requestTurns(requestId: string): Turn[] {
    return this.requestMessages(requestId).flatMap(e => this.turnsForUserEvent(e.id)).sort((a,b) => a.projectTurn-b.projectTurn);
  }

  clarification(turnId: string): Clarification {
    const turn = this.requireTurn(turnId);
    if (turn.kind !== "clarification") throw new StoreError("That turn is not a routing question.");
    const root = this.requestRoot(turn.userEventId);
    const asked = this.listEvents({turnId, type: "clarification_asked"})[0]?.payload as EventPayloads["clarification_asked"] | undefined;
    const failed = this.listEvents({turnId, type: "clarification_reply_failed"});
    const failures = new Set(failed.map(e => (e.payload as EventPayloads["clarification_reply_failed"]).answer_event_id));
    const bound = this.get("SELECT json_extract(payload, '$.user_event_id') AS id FROM events WHERE type = 'turn_bound' AND json_extract(payload, '$.clarification_turn_id') = ? LIMIT 1", turnId);
    const replies = this.requestMessages(root.id).filter(e => e.id !== root.id && !failures.has(e.id));
    const answer = bound ? this.getEvent(str(bound.id)) as StoredEvent<"user_message"> : replies.at(-1) ?? null;
    const cancelled = this.listEvents({turnId, type: "clarification_cancelled"}).length > 0;
    const detail = turn.responseEventId ? (this.getEvent(turn.responseEventId)?.payload as EventPayloads["assistant_response"])?.text ?? "" : "";
    return {turnId, requestId: root.id, messageSeq: root.seq, at: root.at, message: root.payload.text, conversation: root.payload.lane_id ?? "main", question: asked?.question ?? detail, detail, answer: answer?.payload.text ?? null, answerEventId: answer?.id ?? null,
      state: cancelled ? "cancelled" : bound ? "answered" : answer ? "resuming" : "pending", error: answer ? null : (failed.at(-1)?.payload as EventPayloads["clarification_reply_failed"] | undefined)?.reason ?? null};
  }

  clarifications(): Clarification[] {
    return this.all("SELECT id FROM turns WHERE kind = 'clarification' ORDER BY project_turn").map(r => this.clarification(str(r.id)));
  }

  recordClarificationReply(turnId: string, text: string): StoredEvent<"user_message"> {
    return this.transaction(() => {
      const q = this.clarification(turnId);
      if (q.state !== "pending") throw new StoreError("That routing question is no longer waiting for a reply.");
      if (!text.trim()) throw new StoreError("Write a reply to the routing question.");
      return this.appendEvent("user_message", {text, reply_to: turnId, ...(q.conversation !== "main" ? {lane_id: q.conversation} : {})});
    });
  }

  cancelClarification(turnId: string): void {
    if (this.clarification(turnId).state !== "pending") throw new StoreError("That routing question is no longer waiting for a reply.");
    this.appendEvent("clarification_cancelled", {}, {turn_id: turnId});
  }

  failClarificationReply(answerEventId: string, reason: string): void {
    const p = this.getEvent(answerEventId)?.payload as EventPayloads["user_message"] | undefined;
    if (!p?.reply_to || this.turnsForUserEvent(answerEventId).some(t => t.kind === "task")) return;
    if (this.listEvents({turnId: p.reply_to, type: "clarification_reply_failed"}).some(e => (e.payload as EventPayloads["clarification_reply_failed"]).answer_event_id === answerEventId)) return;
    this.appendEvent("clarification_reply_failed", {answer_event_id: answerEventId, reason}, {turn_id: p.reply_to});
  }

  /**
   * After a restart: every message that was saved but never placed in a task
   * (it was routing, waiting its turn or queued in a lane when the app
   * stopped) will not run, so it is marked dropped instead of showing as
   * working forever. Replies to routing questions are recovered separately.
   */
  dropUnplacedMessages(reason = "Socrates restarted before this message was placed. Please send it again."): number {
    const dropped = new Set(this.listEvents({ type: "message_dropped" }).map(e => (e.payload as EventPayloads["message_dropped"]).user_event_id));
    let count = 0;
    for (const e of this.listEvents({ type: "user_message" })) {
      const p = e.payload as EventPayloads["user_message"];
      if (p.reply_to || dropped.has(e.id) || this.turnsForUserEvent(e.id).length) continue;
      this.appendEvent("message_dropped", { user_event_id: e.id, reason });
      count++;
    }
    return count;
  }

  /** Why a saved message never ran, when it was dropped. */
  droppedReason(userEventId: string): string | null {
    const e = this.listEvents({ type: "message_dropped" }).find(d => (d.payload as EventPayloads["message_dropped"]).user_event_id === userEventId);
    return e ? (e.payload as EventPayloads["message_dropped"]).reason : null;
  }

  recoverClarificationReplies(): void {
    for (const q of this.clarifications()) if (q.state === "resuming" && q.answerEventId) this.failClarificationReply(q.answerEventId, "The app restarted before routing finished. Please send your reply again.");
  }

  // ── Redone turns ─────────────────────────────────────────────────────────

  /**
   * Set a turn aside because its question was asked again in another task
   * (`redo_turn_id`). Its task and goal forget what it wrote into them: their
   * notes go back to what they were before it, and a task it closed reopens.
   * Only a task's latest turn is redone, so nothing later depends on those.
   */
  markTurnRedone(turnId: string, redoTurnId: string): void {
    this.transaction(() => {
      const turn = this.requireTurn(turnId);
      if (turn.kind !== "task" || !turn.taskId || !turn.goalId) throw new StoreError("Only a task's turn can be redone.");
      if (this.redoneTo(turnId)) throw new StoreError("That question was already asked again in another task.");
      const since = this.listEvents({ turnId, type: "turn_bound" })[0]?.seq ?? 0;
      const before = (type: EventType, column: "task_id" | "goal_id", id: string) => {
        const r = this.get(`SELECT payload FROM events WHERE type = ? AND ${column} = ? AND seq < ? ORDER BY seq DESC LIMIT 1`, type, id, since);
        return r ? JSON.parse(str(r.payload)) : null;
      };
      const task = this.requireTask(turn.taskId);
      const was = before("task_revised", "task_id", task.id) as EventPayloads["task_revised"] | null ?? before("task_created", "task_id", task.id) as { continuation_note?: null } | null;
      const userSetStatus = !!this.get("SELECT 1 FROM events WHERE type = 'task_status_set' AND task_id = ? AND seq > ? LIMIT 1", task.id, since);
      const note = was?.continuation_note ?? null;
      const reopen = task.status === "completed" && (was && "status" in was ? was.status : "open") === "open" && !userSetStatus;
      if (note !== task.continuationNote || reopen) this.reviseTask(task.id, { continuationNote: note, ...(reopen ? { status: "open" as const } : {}) });
      const goal = this.requireGoal(turn.goalId);
      const goalNote = (before("goal_note_revised", "goal_id", goal.id) as EventPayloads["goal_note_revised"] | null)?.note ?? null;
      if (!goal.general && (goalNote ?? "") !== (goal.note ?? "")) this.reviseGoalNote(goal.id, goalNote ?? "");
      // A task that held only this question, such as one the router made for it, is archived (restorable).
      if (!task.general && !this.turnsForTask(task.id).some((t) => t.id !== turnId)) this.archiveTask(task.id);
      this.appendEvent("turn_redone", { redo_turn_id: redoTurnId }, { goal_id: turn.goalId, task_id: turn.taskId, chat_id: turn.chatId, turn_id: turnId });
      this.unprojectWorkMemoryOf(turnId);
    });
  }

  /** Every turn set aside by a redo. */
  redoneTurnIds(): Set<string> {
    return new Set(this.all("SELECT turn_id FROM events WHERE type = 'turn_redone'").map((r) => str(r.turn_id)));
  }

  /** Turns the user asked in the main conversation that ran in a lane (handed to it, or placed beside busy main); they stay part of main's stream. */
  movedTurnIds(): Set<string> {
    return new Set(this.all("SELECT turn_id FROM events WHERE type = 'turn_moved_to_lane' AND turn_id IS NOT NULL").map((r) => str(r.turn_id)));
  }

  /** The turn that asked this turn's question again, when it was redone. */
  redoneTo(turnId: string): Turn | null {
    const r = this.get("SELECT payload FROM events WHERE type = 'turn_redone' AND turn_id = ? LIMIT 1", turnId);
    return r ? this.getTurn((JSON.parse(str(r.payload)) as EventPayloads["turn_redone"]).redo_turn_id) : null;
  }

  /** The turn whose question this turn asks again, when it is a redo. */
  redoOf(turnId: string): Turn | null {
    const turn = this.getTurn(turnId);
    const p = turn ? (this.getEvent(turn.userEventId)?.payload as EventPayloads["user_message"] | undefined) : undefined;
    return p?.redo_of ? this.getTurn(p.redo_of) : null;
  }

  /**
   * The user's message before `beforeSeq` in the same conversation (main, or one lane), for the
   * router's candidate search: one with words, sent there and routed (not a reply to a routing
   * question, not a Standard chat's message).
   */
  previousUserMessage(beforeSeq: number, laneId: string | null = null): string | null {
    const rows = this.all(
      `SELECT payload FROM events WHERE type = 'user_message' AND seq < ? AND coalesce(json_extract(payload, '$.lane_id'), '') = ? ORDER BY seq DESC LIMIT 20`,
      beforeSeq, laneId ?? "",
    );
    for (const row of rows) {
      const p = JSON.parse(str(row.payload)) as EventPayloads["user_message"];
      if (p.reply_to || p.chosen_task_id || !p.text.trim()) continue;
      return p.text;
    }
    return null;
  }

  /** The latest unanswered question in this channel, independent of intervening work. */
  pendingClarification(laneId: string | null = null): Turn | null {
    const q = this.clarifications().findLast(q => q.conversation === (laneId ?? "main") && q.state === "pending");
    return q ? this.requireTurn(q.turnId) : null;
  }

  /** Exact request and clarification records for the worker handoff. */
  requestForTurn(turnId: string): { request: string; attachments: Attachment[]; clarification: { requestEventId: string; questionEventId: string; answerEventId: string; question: string; answer: string } | null } {
    const turn = this.requireTurn(turnId);
    const bound = this.listEvents({ turnId, type: "turn_bound" })[0];
    const p = bound?.payload as EventPayloads["turn_bound"] | undefined;
    const requestEventId = p?.request_event_id ?? turn.userEventId;
    const request = this.getEvent(requestEventId)?.payload as EventPayloads["user_message"] | undefined;
    if (!request || typeof request.text !== "string") throw new StoreError("Request event is missing.");
    const text = p?.request_range ? request.text.slice(...p.request_range) : request.text;
    const attachments = request.attachments ?? [];
    if (!p?.clarification_turn_id) return { request: text, attachments, clarification: null };
    const clarification = this.requireTurn(p.clarification_turn_id);
    const question = this.getEvent(clarification.responseEventId!)!.payload as EventPayloads["assistant_response"];
    const answer = this.getEvent(turn.userEventId)!.payload as EventPayloads["user_message"];
    return { request: text, attachments, clarification: { requestEventId, questionEventId: clarification.responseEventId!, answerEventId: turn.userEventId, question: question.text, answer: answer.text } };
  }

  /** Restore into an empty store using only the append-only log. No IDs or
   * timestamps are regenerated; malformed/legacy incomplete logs fail atomically. */
  restoreEvents(events: StoredEvent[]): void {
    if (this.listEvents().length || this.listGoals().length || this.all("SELECT id FROM workspaces LIMIT 1").length) {
      throw new StoreError("Event restoration requires an empty store.");
    }
    this.transaction(() => {
      let previous = 0;
      for (const e of events) {
        if (e.seq <= previous) throw new StoreError("Events must be in ascending sequence order.");
        previous = e.seq;
        this.run("INSERT INTO events (seq, id, type, at, goal_id, task_id, chat_id, turn_id, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", e.seq, e.id, e.type, e.at, e.goal_id, e.task_id, e.chat_id, e.turn_id, JSON.stringify(e.payload));
        this.projectEvent(e);
      }
      for (const g of this.listGoals()) this.indexGoal(g.id);
      for (const t of this.allTasks()) this.indexTask(t.task.id);
      this.rebuildExchangeIndex();
      this.rebuildMemoryIndex();
    });
  }

  private projectEvent(e: StoredEvent): void {
    switch (e.type) {
      case "workspace_created": {
        const p = e.payload as EventPayloads["workspace_created"];
        if (!p.workspace_id) throw new StoreError("Legacy workspace event has no identity.");
        this.run("INSERT INTO workspaces (id, name, root_path, created_at) VALUES (?, ?, ?, ?)", p.workspace_id, p.name, p.root_path, e.at); break;
      }
      case "goal_created": {
        const p = e.payload as EventPayloads["goal_created"];
        this.run("INSERT INTO goals (id, goal_number, workspace_id, title, status, is_general, objective, note_revision, created_at, updated_at) VALUES (?, ?, ?, ?, 'open', ?, ?, 0, ?, ?)", e.goal_id, p.goal_number, p.workspace_id, p.title, p.general ? 1 : 0, p.objective ?? null, e.at, e.at); break;
      }
      case "goal_workspace_bound": {
        const p = e.payload as EventPayloads["goal_workspace_bound"];
        this.run("UPDATE goals SET workspace_id = ?, updated_at = ? WHERE id = ?", p.workspace_id, e.at, e.goal_id); break;
      }
      case "goal_note_revised": {
        const p = e.payload as EventPayloads["goal_note_revised"];
        this.run("INSERT INTO goal_note_revisions (goal_id, revision, note, event_id, created_at) VALUES (?, ?, ?, ?, ?)", e.goal_id, p.revision, p.note, e.id, e.at);
        this.run("UPDATE goals SET note = ?, note_revision = ?, updated_at = ? WHERE id = ?", p.note, p.revision, e.at, e.goal_id); break;
      }
      case "task_created": {
        const p = e.payload as EventPayloads["task_created"];
        this.run("INSERT INTO tasks (id, goal_id, task_number, title, objective, completion_criteria, status, is_general, revision, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, 1, ?, ?)", e.task_id, e.goal_id, p.task_number, p.title, p.objective, p.completion_criteria ?? null, p.general ? 1 : 0, p.started_at ?? e.at, e.at);
        this.run("INSERT INTO task_revisions (task_id, revision, title, objective, completion_criteria, status, event_id, created_at) VALUES (?, 1, ?, ?, ?, 'open', ?, ?)", e.task_id, p.title, p.objective, p.completion_criteria ?? null, e.id, e.at);
        this.run("UPDATE goals SET updated_at = ? WHERE id = ?", e.at, e.goal_id); break;
      }
      case "task_revised": {
        const p = e.payload as EventPayloads["task_revised"];
        const task = this.requireTask(e.task_id!);
        const completed = p.status === "completed" ? task.completedAt ?? e.at : null;
        const criteria = p.completion_criteria === undefined ? task.completionCriteria : p.completion_criteria;
        this.run("INSERT INTO task_revisions (task_id, revision, title, objective, completion_criteria, status, continuation_note, event_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", e.task_id, p.revision, p.title, p.objective, criteria, p.status, p.continuation_note, e.id, e.at);
        this.run("UPDATE tasks SET title = ?, objective = ?, completion_criteria = ?, status = ?, continuation_note = ?, revision = ?, updated_at = ?, completed_at = ? WHERE id = ?", p.title, p.objective, criteria, p.status, p.continuation_note, p.revision, e.at, completed, e.task_id);
        this.run("UPDATE goals SET updated_at = ? WHERE id = ?", e.at, e.goal_id); break;
      }
      case "goal_renamed": {
        const p = e.payload as EventPayloads["goal_renamed"];
        this.run("UPDATE goals SET title = ?, updated_at = ? WHERE id = ?", p.title, e.at, e.goal_id); break;
      }
      // The new title is already in the task_revised before it; this marks it as the user's.
      case "task_renamed": break;
      case "goal_status_set": {
        const p = e.payload as EventPayloads["goal_status_set"];
        this.run("UPDATE goals SET status = ?, updated_at = ? WHERE id = ?", p.status, e.at, e.goal_id); break;
      }
      // The new status is already in the task_revised before it; this marks it as the user's.
      case "task_status_set": break;
      case "goal_archived": this.run("UPDATE goals SET archived_at = ? WHERE id = ?", e.at, e.goal_id); break;
      case "goal_restored": this.run("UPDATE goals SET archived_at = NULL WHERE id = ?", e.goal_id); break;
      case "task_archived": this.run("UPDATE tasks SET archived_at = ? WHERE id = ?", e.at, e.task_id); break;
      case "task_restored": this.run("UPDATE tasks SET archived_at = NULL WHERE id = ?", e.task_id); break;
      case "chat_opened": {
        const p = e.payload as EventPayloads["chat_opened"];
        this.run("INSERT INTO chats (id, task_id, ordinal, continuation_of, handover_ref, compaction_count, opened_at) VALUES (?, ?, ?, ?, ?, 0, ?)", e.chat_id, e.task_id, p.ordinal, p.continuation_of, p.handover_ref ?? null, e.at); break;
      }
      case "turn_bound": {
        const p = e.payload as EventPayloads["turn_bound"];
        if (!p.user_event_id) throw new StoreError("Legacy turn event has no user-message linkage.");
        this.run("INSERT INTO turns (id, project_turn, kind, goal_id, task_id, chat_id, part_order, user_event_id, workspace_confidence, gate_armed, status, created_at, lane_id) VALUES (?, ?, 'task', ?, ?, ?, ?, ?, ?, ?, 'in_progress', ?, ?)", e.turn_id, p.project_turn, e.goal_id, e.task_id, e.chat_id, p.part_order, p.user_event_id, p.workspace_confidence, p.first_mutation_gate_armed ? 1 : 0, e.at, this.laneOfMessage(p.user_event_id)); break;
      }
      case "clarification_bound": {
        const p = e.payload as EventPayloads["clarification_bound"];
        this.run("INSERT INTO turns (id, project_turn, kind, user_event_id, gate_armed, status, created_at, lane_id) VALUES (?, ?, 'clarification', ?, 0, 'in_progress', ?, ?)", e.turn_id, p.project_turn, p.user_event_id, e.at, this.laneOfMessage(p.user_event_id)); break;
      }
      case "lane_opened": {
        const p = e.payload as EventPayloads["lane_opened"];
        this.run("INSERT INTO lanes (id, lane_number, opened_at) VALUES (?, ?, ?)", p.lane_id, p.lane_number, e.at); break;
      }
      case "lane_closed": {
        const p = e.payload as EventPayloads["lane_closed"];
        this.run("UPDATE lanes SET closed_at = ? WHERE id = ?", e.at, p.lane_id); break;
      }
      case "lane_reopened": {
        const p = e.payload as EventPayloads["lane_reopened"];
        this.run("UPDATE lanes SET closed_at = NULL WHERE id = ?", p.lane_id); break;
      }
      case "turn_moved_to_lane": {
        const p = e.payload as EventPayloads["turn_moved_to_lane"];
        this.run("UPDATE turns SET lane_id = ? WHERE id = ?", p.lane_id, e.turn_id); break;
      }
      case "turn_completed": {
        const p = e.payload as EventPayloads["turn_completed"];
        if (this.getEvent(p.response_event_id)?.type !== "assistant_response") throw new StoreError("Completion response is missing.");
        this.run("UPDATE turns SET response_event_id = ?, status = 'completed', completed_at = ? WHERE id = ?", p.response_event_id, e.at, e.turn_id); break;
      }
      case "history_record_created": {
        const p = e.payload as EventPayloads["history_record_created"];
        this.insertHistoryRecord(e as StoredEvent<"history_record_created">, p);
        break;
      }
      case "compaction_recorded": {
        const p = e.payload as EventPayloads["compaction_recorded"];
        this.run("UPDATE chats SET compaction_count = ? WHERE id = ?", p.count, e.chat_id);
        break;
      }
      case "chat_closed":
        this.run("UPDATE chats SET closed_at = ? WHERE id = ?", e.at, e.chat_id); break;
      case "turn_interrupted":
        this.run("UPDATE turns SET status = 'interrupted', completed_at = ? WHERE id = ?", e.at, e.turn_id); break;
      case "anchor_revised": {
        const p = e.payload as EventPayloads["anchor_revised"];
        this.run("INSERT INTO anchors (id, goal_id, path, role, status, summary, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, summary = excluded.summary, updated_at = excluded.updated_at", p.anchor_id, e.goal_id, p.path, p.role, p.status, p.summary, e.at, e.at); break;
      }
      case "tool_called": {
        const p = e.payload as EventPayloads["tool_called"];
        this.insertEvidence(e as StoredEvent<"tool_called">, handleNumber(p.handle)); break;
      }
      case "tool_completed":
        this.projectToolResult(e as StoredEvent<"tool_completed">); break;
      case "capability_activated": {
        const p = e.payload as EventPayloads["capability_activated"];
        this.run("INSERT INTO active_capabilities (goal_id, kind, name, version, digest, activated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(goal_id, name) DO UPDATE SET kind = excluded.kind, version = excluded.version, digest = excluded.digest, activated_at = excluded.activated_at", e.goal_id, p.kind, p.name, p.version, p.digest, e.at); break;
      }
      case "capability_deactivated": {
        const p = e.payload as EventPayloads["capability_deactivated"];
        this.run("DELETE FROM active_capabilities WHERE goal_id = ? AND name = ?", e.goal_id, p.name); break;
      }
      case "user_message": case "assistant_response": case "clarification_asked": case "routing_completed":
      case "terminal_exited": {
        const p = e.payload as EventPayloads["terminal_exited"];
        if (e.task_id && p.facts?.length) {
          for (const [index, f] of p.facts.entries()) this.run("INSERT INTO task_facts (id, task_id, kind, value, event_id, created_at) VALUES (?, ?, ?, ?, ?, ?)", `fact_${e.id}_${index}`, e.task_id, f.kind, f.value, e.id, e.at);
          this.indexTask(e.task_id);
        }
        break;
      }
      case "memory_saved": case "memory_edited": case "memory_forgotten": case "memory_surfaced": this.projectMemory(e); break;
      case "work_memory_written": this.projectWorkMemory(e); break;
      case "work_memory_step": break;
      case "turn_redone": if (e.turn_id) this.unprojectWorkMemoryOf(e.turn_id); break;
      case "file_changed": case "terminal_started": case "approval_decided": case "history_omitted": case "agent_warning": case "agent_message": case "anchor_question": case "anchor_decided":
      case "note_outcome": case "context_diagnostics": case "mcp_tools_listed": case "skill_shelf_frozen": case "clarification_cancelled": case "clarification_reply_failed": case "message_dropped": case "general_day_set": break;
      default: throw new StoreError(`Unsupported event type: ${e.type}`);
    }
  }

  // ── Memory ───────────────────────────────────────────────────────────────

  /**
   * Remember one thing (agent-harness.md, "Memory"). The text is kept on one
   * line and refused when empty, too long or secret-like. An entry with the
   * same words in the same place already exists: it is returned, unchanged.
   * `refs.turn_id` is the turn it was said in.
   */
  saveMemory(input: { kind: MemoryKind; goalId: string | null; text: string; by: MemoryAuthor }, refs: EventRefs = {}): { memory: Memory; created: boolean } {
    const text = memoryText(input.text);
    return this.transaction(() => {
      if (input.goalId) this.requireGoal(input.goalId);
      const same = this.all("SELECT * FROM memories WHERE forgotten_at IS NULL AND goal_id IS ? AND lower(text) = lower(?)", input.goalId, text)[0];
      if (same) return { memory: toMemory(same), created: false };
      const number = num(this.get("SELECT COALESCE(MAX(number), 0) + 1 AS next FROM memories")?.next);
      const event = this.appendEvent("memory_saved", { memory_id: newId("mem"), number, kind: input.kind, goal_id: input.goalId, text, by: input.by }, refs);
      this.projectMemory(event);
      return { memory: this.requireMemory(event.payload.memory_id), created: true };
    });
  }

  /** Change an entry's words or kind. */
  editMemory(id: string, change: { text?: string; kind?: MemoryKind }, by: MemoryAuthor, refs: EventRefs = {}): Memory {
    return this.transaction(() => {
      const memory = this.requireMemory(id);
      if (memory.forgottenAt) throw new StoreError(`Memory ${memory.handle} was forgotten.`);
      const text = change.text === undefined ? memory.text : memoryText(change.text);
      const kind = change.kind ?? memory.kind;
      if (text === memory.text && kind === memory.kind) return memory;
      this.projectMemory(this.appendEvent("memory_edited", { memory_id: id, text, kind, by }, refs));
      return this.requireMemory(id);
    });
  }

  /**
   * Entries the user removed themselves (Undo under an answer, or Forget in
   * Settings), newest removal first: those that apply everywhere and those of
   * `goalId`. The agent is shown them so it does not save them again from the
   * same conversation.
   */
  memoriesRemovedByUser(goalId: string | null, limit = 10): Memory[] {
    const removed: Memory[] = [];
    for (const e of this.listEvents({ type: "memory_forgotten" }).reverse()) {
      const p = e.payload as EventPayloads["memory_forgotten"];
      if (p.by !== "user") continue;
      const memory = this.getMemory(p.memory_id);
      if (!memory?.forgottenAt || (memory.goalId && memory.goalId !== goalId)) continue;
      // Said again since, and kept: no longer removed.
      if (this.all("SELECT 1 FROM memories WHERE forgotten_at IS NULL AND lower(text) = lower(?)", memory.text).length) continue;
      if (!removed.some((m) => m.text.toLowerCase() === memory.text.toLowerCase())) removed.push(memory);
      if (removed.length >= limit) break;
    }
    return removed;
  }

  /** Leave an entry out of everything Socrates uses. Forgetting a forgotten one changes nothing. */
  forgetMemory(id: string, by: MemoryAuthor, refs: EventRefs = {}): Memory {
    return this.transaction(() => {
      const memory = this.requireMemory(id);
      if (memory.forgottenAt) return memory;
      this.projectMemory(this.appendEvent("memory_forgotten", { memory_id: id, by }, refs));
      return this.requireMemory(id);
    });
  }

  private projectMemory(e: StoredEvent): void {
    switch (e.type) {
      case "memory_saved": {
        const p = e.payload as EventPayloads["memory_saved"];
        this.run("INSERT INTO memories (id, number, kind, goal_id, text, author, source_turn_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", p.memory_id, p.number, p.kind, p.goal_id, p.text, p.by, e.turn_id, e.at, e.at);
        this.indexMemory(p.memory_id);
        break;
      }
      case "memory_edited": {
        const p = e.payload as EventPayloads["memory_edited"];
        this.run("UPDATE memories SET text = ?, kind = ?, updated_at = ? WHERE id = ?", p.text, p.kind, e.at, p.memory_id);
        this.indexMemory(p.memory_id);
        break;
      }
      case "memory_forgotten": {
        const id = (e.payload as EventPayloads["memory_forgotten"]).memory_id;
        this.run("UPDATE memories SET forgotten_at = ?, updated_at = ? WHERE id = ?", e.at, e.at, id);
        this.indexMemory(id);
        break;
      }
      case "memory_surfaced":
        for (const id of (e.payload as EventPayloads["memory_surfaced"]).memory_ids) this.run("UPDATE memories SET use_count = use_count + 1, last_used_at = ? WHERE id = ?", e.at, id);
        break;
    }
  }

  // ── Work memory ──────────────────────────────────────────────────────────

  /**
   * Write a goal's or one task's index or one topic, whole, or remove a topic
   * (`text` null) (agent-harness.md, "Work memory"). Returns what it now holds.
   */
  recordWorkMemoryWrite(refs: EventRefs, payload: { level: "goal" | "task"; goal_id: string; task_id: string | null; target: "index" | "topic"; name: string | null; text: string | null; by?: MemoryAuthor }): WorkMemoryEntry | null {
    if ((payload.level === "task") !== !!payload.task_id) throw new StoreError("A task's memory names its task; a goal's names none.");
    return this.transaction(() => {
      this.projectWorkMemory(this.appendEvent("work_memory_written", payload, refs));
      const taskId = payload.level === "task" ? payload.task_id : null;
      return payload.target === "index" ? this.workMemoryIndex(payload.goal_id, taskId) : this.workTopic(payload.goal_id, taskId, payload.name!);
    });
  }

  /**
   * The user removes one topic in Settings > Memory: first its lines from
   * that level's index ("→ topic <name>"; an index left empty goes too),
   * then the topic. False when there is no such topic.
   */
  removeWorkTopic(input: { goalId: string; taskId: string | null; name: string }): boolean {
    const { goalId, taskId, name } = input;
    if (!this.workTopic(goalId, taskId, name)) return false;
    const refs: EventRefs = { goal_id: goalId, ...(taskId ? { task_id: taskId } : {}) };
    const level = taskId ? "task" : "goal";
    return this.transaction(() => {
      const index = this.workMemoryIndex(goalId, taskId)?.text;
      const names = (line: string) => [...line.matchAll(/→ topic ([a-z0-9][a-z0-9-]*)/g)].some((m) => m[1] === name);
      if (index !== undefined && index.split("\n").some(names)) {
        const kept = index.split("\n").filter((line) => !names(line)).join("\n").trim();
        this.recordWorkMemoryWrite(refs, { level, goal_id: goalId, task_id: taskId, target: "index", name: null, text: kept || null, by: "user" });
      }
      this.recordWorkMemoryWrite(refs, { level, goal_id: goalId, task_id: taskId, target: "topic", name, text: null, by: "user" });
      return true;
    });
  }

  /** How a turn's work-memory step stands: queued, then how it ended. */
  recordWorkMemoryStep(refs: EventRefs, payload: EventPayloads["work_memory_step"]): void {
    this.appendEvent("work_memory_step", payload, refs);
  }

  /** A folder's memory (no `level`) is retired, and a turn set aside by a redo keeps nothing it wrote. */
  private projectWorkMemory(e: StoredEvent): void {
    const p = e.payload as EventPayloads["work_memory_written"];
    if (!p.level || !p.goal_id) return;
    if (e.turn_id && this.get("SELECT 1 FROM events WHERE type = 'turn_redone' AND turn_id = ? LIMIT 1", e.turn_id)) return;
    this.applyWorkMemory(p, e.turn_id, e.at);
  }

  private applyWorkMemory(p: EventPayloads["work_memory_written"], turnId: string | null, at: string): void {
    const scope = p.level === "task" ? p.task_id! : "goal";
    const key = p.target === "index" ? "index" : `topic:${p.name}`;
    const goalId = p.goal_id!;
    if (p.target === "topic") this.run("DELETE FROM goal_memory_fts WHERE goal_id = ? AND scope = ? AND name = ?", goalId, scope, p.name);
    if (p.text === null) {
      this.run("DELETE FROM goal_memory WHERE goal_id = ? AND scope = ? AND key = ?", goalId, scope, key);
      return;
    }
    this.run("INSERT INTO goal_memory (goal_id, scope, key, text, turn_id, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (goal_id, scope, key) DO UPDATE SET text = excluded.text, turn_id = excluded.turn_id, updated_at = excluded.updated_at", goalId, scope, key, p.text, turnId, at);
    if (p.target === "topic") this.run("INSERT INTO goal_memory_fts (goal_id, scope, name, text) VALUES (?, ?, ?, ?)", goalId, scope, p.name, `${p.name!.replace(/-/g, " ")}\n${p.text}`);
  }

  /** A turn was set aside by a redo: everything it wrote goes back to what was there before it. */
  private unprojectWorkMemoryOf(turnId: string): void {
    const writes = this.listEvents({ type: "work_memory_written" });
    const keyOf = (p: EventPayloads["work_memory_written"]) => `${p.goal_id}|${p.level === "task" ? p.task_id : "goal"}|${p.target === "index" ? "index" : p.name}`;
    const touched = new Set(writes.filter((e) => e.turn_id === turnId && (e.payload as EventPayloads["work_memory_written"]).level).map((e) => keyOf(e.payload as EventPayloads["work_memory_written"])));
    if (!touched.size) return;
    const redone = this.redoneTurnIds();
    const last = new Map<string, StoredEvent>();
    for (const e of writes) {
      const p = e.payload as EventPayloads["work_memory_written"];
      if (p.level && touched.has(keyOf(p)) && !(e.turn_id && redone.has(e.turn_id))) last.set(keyOf(p), e);
    }
    for (const key of touched) {
      const [goalId, scope, name] = key.split("|") as [string, string, string];
      const target = name === "index" ? "index" : "topic";
      const kept = last.get(key);
      if (kept) this.applyWorkMemory(kept.payload as EventPayloads["work_memory_written"], kept.turn_id, kept.at);
      else this.applyWorkMemory({ level: scope === "goal" ? "goal" : "task", goal_id: goalId, task_id: scope === "goal" ? null : scope, target, name: target === "index" ? null : name, text: null }, null, this.now());
    }
  }

  /** A goal's index (`taskId` null) or one of its tasks' index. */
  workMemoryIndex(goalId: string, taskId: string | null): WorkMemoryEntry | null {
    const r = this.get("SELECT * FROM goal_memory WHERE goal_id = ? AND scope = ? AND key = 'index'", goalId, taskId ?? "goal");
    return r ? toWorkMemory(r) : null;
  }

  workTopic(goalId: string, taskId: string | null, name: string): WorkMemoryEntry | null {
    const r = this.get("SELECT * FROM goal_memory WHERE goal_id = ? AND scope = ? AND key = ?", goalId, taskId ?? "goal", `topic:${name}`);
    return r ? toWorkMemory(r) : null;
  }

  /**
   * Topics, newest first: of every goal, of one goal and all its tasks, or,
   * with `taskId`, of the goal alone (null) or of one task.
   */
  listWorkTopics(filter: { goalId?: string; taskId?: string | null } = {}): WorkMemoryEntry[] {
    const where: string[] = ["key LIKE 'topic:%'"];
    const args: string[] = [];
    if (filter.goalId !== undefined) { where.push("goal_id = ?"); args.push(filter.goalId); }
    if (filter.taskId !== undefined) { where.push("scope = ?"); args.push(filter.taskId ?? "goal"); }
    return this.all(`SELECT * FROM goal_memory WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, key`, ...args).map(toWorkMemory);
  }

  /** Every index and topic of one goal and its tasks. */
  listWorkMemory(goalId: string): WorkMemoryEntry[] {
    return this.all("SELECT * FROM goal_memory WHERE goal_id = ? ORDER BY scope, key", goalId).map(toWorkMemory);
  }

  /** Every goal that holds work memory, its own or a task's. */
  listWorkMemoryGoals(): string[] {
    return this.all("SELECT DISTINCT goal_id FROM goal_memory").map((r) => str(r.goal_id));
  }

  /** One goal's topics (its own and its tasks') whose words match an FTS expression, best first by BM25. */
  searchWorkTopics(fts: string, goalId: string, limit: number): WorkMemoryEntry[] {
    return this.all("SELECT w.* FROM goal_memory_fts f JOIN goal_memory w ON w.goal_id = f.goal_id AND w.scope = f.scope AND w.key = 'topic:' || f.name WHERE goal_memory_fts MATCH ? AND f.goal_id = ? ORDER BY bm25(goal_memory_fts) LIMIT ?", fts, goalId, limit).map(toWorkMemory);
  }

  /**
   * Work-memory steps that were queued and never ended: the app stopped
   * while they waited or ran. Each is recorded as skipped; called once at
   * startup, before any step can be queued.
   */
  skipUnfinishedWorkMemorySteps(): number {
    const latest = new Map<string, StoredEvent>();
    for (const e of this.listEvents({ type: "work_memory_step" })) if (e.turn_id) latest.set(e.turn_id, e);
    let skipped = 0;
    for (const e of latest.values()) {
      const p = e.payload as EventPayloads["work_memory_step"];
      if (p.outcome !== "pending") continue;
      this.recordWorkMemoryStep({ goal_id: e.goal_id, task_id: e.task_id, chat_id: e.chat_id, turn_id: e.turn_id }, { ...(p.project_id ? { project_id: p.project_id } : {}), outcome: "skipped", detail: "Socrates stopped before the step ended", writes: 0 });
      skipped++;
    }
    return skipped;
  }

  /** Keep one active entry's words in the keyword index; a forgotten one leaves it. */
  private indexMemory(id: string): void {
    this.run("DELETE FROM memory_fts WHERE memory_id = ?", id);
    const r = this.get("SELECT text FROM memories WHERE id = ? AND forgotten_at IS NULL", id);
    if (r) this.run("INSERT INTO memory_fts (memory_id, text) VALUES (?, ?)", id, str(r.text));
  }

  rebuildMemoryIndex(): void {
    this.run("DELETE FROM memory_fts");
    for (const r of this.all("SELECT id FROM memories WHERE forgotten_at IS NULL")) this.indexMemory(str(r.id));
  }

  /**
   * Active entries whose words match an FTS expression, best first by BM25,
   * that apply in `goalId` (everywhere, or that goal); all goals when it is
   * undefined.
   */
  searchMemories(fts: string, options: { goalId?: string | null; limit: number }): Memory[] {
    const scope = options.goalId === undefined ? "" : " AND (m.goal_id IS NULL OR m.goal_id IS ?)";
    const params: (string | number | null)[] = [fts, ...(options.goalId === undefined ? [] : [options.goalId]), options.limit];
    return this.all(`SELECT m.* FROM memory_fts f JOIN memories m ON m.id = f.memory_id WHERE memory_fts MATCH ? AND m.forgotten_at IS NULL${scope} ORDER BY bm25(memory_fts), m.number DESC LIMIT ?`, ...params).map(toMemory);
  }

  /** Record the entries offered to the agent this turn beyond `<MEMORY>` (`refs` is the turn). */
  recordMemoriesSurfaced(ids: string[], how: EventPayloads["memory_surfaced"]["how"], refs: EventRefs): void {
    if (!ids.length) return;
    this.transaction(() => this.projectMemory(this.appendEvent("memory_surfaced", { memory_ids: [...new Set(ids)], how }, refs)));
  }

  getMemory(id: string): Memory | null {
    const r = this.get("SELECT * FROM memories WHERE id = ?", id);
    return r ? toMemory(r) : null;
  }

  requireMemory(id: string): Memory {
    const memory = this.getMemory(id);
    if (!memory) throw new StoreError(`Unknown memory: ${id}`);
    return memory;
  }

  getMemoryByNumber(number: number): Memory | null {
    const r = this.get("SELECT * FROM memories WHERE number = ?", number);
    return r ? toMemory(r) : null;
  }

  /** Every entry, newest first; forgotten ones only when asked. */
  listMemories(options: { includeForgotten?: boolean } = {}): Memory[] {
    return this.all(`SELECT * FROM memories${options.includeForgotten ? "" : " WHERE forgotten_at IS NULL"} ORDER BY number DESC`).map(toMemory);
  }

  /**
   * The always-on part of memory for work in `goalId` (agent-harness.md,
   * "Memory"): who the user is and how they want work done, everywhere and in
   * this goal, newest first while they fit in `maxTokens`. Knowledge entries
   * are never always on. Returned in the order taken.
   */
  profileMemories(goalId: string | null, maxTokens = MEMORY_PROFILE_MAX_TOKENS): Memory[] {
    const rows = this.all("SELECT * FROM memories WHERE forgotten_at IS NULL AND kind IN ('about', 'preference') AND (goal_id IS NULL OR goal_id IS ?) ORDER BY number DESC", goalId).map(toMemory);
    const taken: Memory[] = [];
    let used = 0;
    for (const memory of rows) {
      // As `<MEMORY>` shows it: "- text [mN]".
      const cost = countTokens(`- ${memory.text} [${memory.handle}]`) + 1;
      if (used + cost > maxTokens) continue;
      taken.push(memory);
      used += cost;
    }
    return taken;
  }

  // ── Workspaces ───────────────────────────────────────────────────────────

  createWorkspace(name: string, rootPath: string | null = null): Workspace {
    return this.transaction(() => {
      const id = newId("ws");
      const event = this.appendEvent("workspace_created", { workspace_id: id, name, root_path: rootPath });
      const createdAt = event.at;
      this.run("INSERT INTO workspaces (id, name, root_path, created_at) VALUES (?, ?, ?, ?)", id, name, rootPath, createdAt);
      return { id, name, rootPath, createdAt };
    });
  }

  getWorkspace(id: string): Workspace | null {
    const r = this.get("SELECT * FROM workspaces WHERE id = ?", id);
    return r ? toWorkspace(r) : null;
  }

  listWorkspaces(): Workspace[] {
    return this.all("SELECT * FROM workspaces ORDER BY created_at, name").map(toWorkspace);
  }

  findWorkspaceByName(name: string): Workspace | null {
    const r = this.get("SELECT * FROM workspaces WHERE name = ? COLLATE NOCASE", name);
    return r ? toWorkspace(r) : null;
  }

  // ── Goals ────────────────────────────────────────────────────────────────

  createGoal(input: { title: string; objective?: string | null; workspaceId?: string | null; general?: boolean }): Goal {
    input = { ...input, title: truncateToTokens(input.title, 15).text };
    const objective = input.objective ? truncateToTokens(input.objective, 40).text : null;
    return this.transaction(() => {
      const id = newId("goal");
      const next = num(this.get("SELECT COALESCE(MAX(goal_number), 0) + 1 AS n FROM goals")?.n);
      const workspaceId = input.workspaceId ?? null;
      const general = input.general ?? false;
      const event = this.appendEvent(
        "goal_created",
        { goal_number: next, title: input.title, workspace_id: workspaceId, general, objective },
        { goal_id: id },
      );
      const at = event.at;
      this.run(
        `INSERT INTO goals (id, goal_number, workspace_id, title, status, is_general, objective, note, note_revision, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'open', ?, ?, NULL, 0, ?, ?)`,
        id,
        next,
        workspaceId,
        input.title,
        general ? 1 : 0,
        objective,
        at,
        at,
      );
      this.indexGoal(id);
      return this.requireGoal(id);
    });
  }

  getGoal(id: string): Goal | null {
    const r = this.get("SELECT * FROM goals WHERE id = ?", id);
    return r ? toGoal(r) : null;
  }

  requireGoal(id: string): Goal {
    const goal = this.getGoal(id);
    if (!goal) throw new StoreError(`Goal ${id} does not exist.`);
    return goal;
  }

  getGoalByNumber(goalNumber: number): Goal | null {
    const r = this.get("SELECT * FROM goals WHERE goal_number = ?", goalNumber);
    return r ? toGoal(r) : null;
  }

  getGeneralGoal(): Goal | null {
    const r = this.get("SELECT * FROM goals WHERE is_general = 1");
    return r ? toGoal(r) : null;
  }

  /** Every goal in the order they were made, leaving out archived ones unless asked. */
  listGoals(options: { includeArchived?: boolean } = {}): Goal[] {
    return this.all(`SELECT * FROM goals ${options.includeArchived ? "" : "WHERE archived_at IS NULL"} ORDER BY goal_number`).map(toGoal);
  }

  /** Rename a goal as the user chose; the new name is never changed by the router or the agent. */
  renameGoal(goalId: string, title: string): Goal {
    const next = chosenTitle(title);
    return this.transaction(() => {
      const goal = this.requireGoal(goalId);
      if (goal.general) throw new StoreError("The general conversation cannot be renamed.");
      const event = this.appendEvent("goal_renamed", { title: next }, { goal_id: goalId });
      this.run("UPDATE goals SET title = ?, updated_at = ? WHERE id = ?", next, event.at, goalId);
      this.indexGoal(goalId);
      return this.requireGoal(goalId);
    });
  }

  /** Rename a task (a standard-mode chat) as the user chose; from then on nothing else changes its name. */
  renameTask(taskId: string, title: string): Task {
    const next = chosenTitle(title);
    return this.transaction(() => {
      const task = this.requireTask(taskId);
      if (task.general) throw new StoreError("The general conversation cannot be renamed.");
      this.reviseTask(taskId, { title: next });
      this.appendEvent("task_renamed", { title: this.requireTask(taskId).title }, { goal_id: task.goalId, task_id: taskId });
      return this.requireTask(taskId);
    });
  }

  /** Set a goal's status as the user chose. Its tasks keep theirs. */
  setGoalStatus(goalId: string, status: LedgerStatus): Goal {
    return this.transaction(() => {
      const goal = this.requireGoal(goalId);
      if (goal.general) throw new StoreError("The general conversation has no status.");
      if (goal.status === status) return goal;
      const event = this.appendEvent("goal_status_set", { status }, { goal_id: goalId });
      this.run("UPDATE goals SET status = ?, updated_at = ? WHERE id = ?", status, event.at, goalId);
      return this.requireGoal(goalId);
    });
  }

  /**
   * Set a task's status as the user chose (architecture/agent-harness.md,
   * "Task status"). It is recorded as the user's, so the agent is told when
   * the user reopened a task, and the page can say who closed one.
   */
  setTaskStatus(taskId: string, status: LedgerStatus, authority: { source?: "ui" | "message"; request_id?: string; reason?: string } = { source: "ui" }): Task {
    return this.transaction(() => {
      const task = this.requireTask(taskId);
      if (task.general) throw new StoreError("The general conversation has no status.");
      if (task.status !== status) this.reviseTask(taskId, { status });
      this.appendEvent("task_status_set", { status, ...authority }, { goal_id: task.goalId, task_id: taskId });
      return this.requireTask(taskId);
    });
  }

  /**
   * Who last set the task's status, and why: the user (`task_status_set`), or
   * Socrates closing it with a reason at the end of a turn. Null when neither
   * has (a task the router or a chat reopened is open by default).
   */
  statusSource(taskId: string): { by: "user" | "socrates"; status: LedgerStatus; reason: string | null; at: string } | null {
    const row = this.get(
      `SELECT type, payload, at FROM events WHERE task_id = ? AND (type = 'task_status_set' OR (type = 'turn_completed' AND json_extract(payload, '$.task_complete_reason') IS NOT NULL)) ORDER BY seq DESC LIMIT 1`,
      taskId,
    );
    if (!row) return null;
    const payload = JSON.parse(str(row.payload)) as { status?: LedgerStatus; task_complete_reason?: string; reason?: string };
    return str(row.type) === "task_status_set"
      ? { by: "user", status: payload.status!, reason: payload.reason ?? null, at: str(row.at) }
      : { by: "socrates", status: "completed", reason: payload.task_complete_reason ?? null, at: str(row.at) };
  }

  /** How a turn was bound: "standard" and "standard_new" are standard-mode chats, "pinned" a message the user kept in its task. */
  turnRoute(turnId: string): string | null {
    const row = this.get("SELECT json_extract(payload, '$.route') AS route FROM events WHERE turn_id = ? AND type = 'turn_bound' ORDER BY seq LIMIT 1", turnId);
    return row ? strOrNull(row.route) : null;
  }

  /** Whether the user chose this task's name. */
  titleSetByUser(taskId: string): boolean {
    return this.get("SELECT 1 FROM events WHERE type = 'task_renamed' AND task_id = ? LIMIT 1", taskId) !== undefined;
  }

  /** Hide a goal everywhere but the archive. Its tasks and history stay exactly as they were. */
  archiveGoal(goalId: string): Goal {
    return this.transaction(() => {
      const goal = this.requireGoal(goalId);
      if (goal.general) throw new StoreError("The general conversation cannot be archived.");
      if (goal.archivedAt) return goal;
      const event = this.appendEvent("goal_archived", {}, { goal_id: goalId });
      this.run("UPDATE goals SET archived_at = ? WHERE id = ?", event.at, goalId);
      this.unindexGoal(goalId);
      return this.requireGoal(goalId);
    });
  }

  restoreGoal(goalId: string): Goal {
    return this.transaction(() => {
      const goal = this.requireGoal(goalId);
      if (!goal.archivedAt) return goal;
      this.appendEvent("goal_restored", {}, { goal_id: goalId });
      this.run("UPDATE goals SET archived_at = NULL WHERE id = ?", goalId);
      this.indexGoal(goalId);
      for (const task of this.listTasks(goalId)) this.indexTask(task.id);
      return this.requireGoal(goalId);
    });
  }

  /** Hide a task (a standard-mode chat) everywhere but the archive. */
  archiveTask(taskId: string, metadata: { source?: "inactivity"; months?: number; last_activity_at?: string } = {}): Task {
    return this.transaction(() => {
      const task = this.requireTask(taskId);
      if (task.general) throw new StoreError("The general conversation cannot be archived.");
      if (task.archivedAt) return task;
      const event = this.appendEvent("task_archived", metadata, { goal_id: task.goalId, task_id: taskId });
      this.run("UPDATE tasks SET archived_at = ? WHERE id = ?", event.at, taskId);
      this.run("DELETE FROM ledger_fts WHERE entity = 'task' AND entity_id = ?", taskId);
      return this.requireTask(taskId);
    });
  }

  /** User-visible activity only: background notes and automatic archival do not reset inactivity. */
  taskLastActivity(taskId: string): string {
    const row = this.get("SELECT MAX(at) AS at FROM events WHERE task_id = ? AND type IN ('task_created', 'turn_bound', 'turn_completed', 'turn_interrupted', 'task_status_set', 'task_restored', 'task_renamed')", taskId);
    return row?.at ? str(row.at) : this.requireTask(taskId).startedAt;
  }

  restoreTask(taskId: string): Task {
    return this.transaction(() => {
      const task = this.requireTask(taskId);
      if (!task.archivedAt) return task;
      this.appendEvent("task_restored", {}, { goal_id: task.goalId, task_id: taskId });
      this.run("UPDATE tasks SET archived_at = NULL WHERE id = ?", taskId);
      this.indexTask(taskId);
      return this.requireTask(taskId);
    });
  }

  /** Whether a goal or task is archived, or belongs to an archived goal. */
  isArchived(ref: { goalId?: string | null; taskId?: string | null }): boolean {
    if (ref.taskId && this.get("SELECT 1 FROM tasks WHERE id = ? AND archived_at IS NOT NULL", ref.taskId)) return true;
    const goalId = ref.goalId ?? (ref.taskId ? this.getTask(ref.taskId)?.goalId : null);
    return !!goalId && !!this.get("SELECT 1 FROM goals WHERE id = ? AND archived_at IS NOT NULL", goalId);
  }

  /** What is archived: goals, and tasks whose goal is not (a task of an archived goal is hidden with it). */
  listArchived(): { goals: Goal[]; tasks: { task: Task; goal: Goal }[] } {
    const goals = this.all("SELECT * FROM goals WHERE archived_at IS NOT NULL ORDER BY archived_at DESC").map(toGoal);
    const tasks = this.all("SELECT t.* FROM tasks t JOIN goals g ON g.id = t.goal_id WHERE t.archived_at IS NOT NULL AND g.archived_at IS NULL ORDER BY t.archived_at DESC").map(toTask);
    return { goals, tasks: tasks.map((task) => ({ task, goal: this.requireGoal(task.goalId) })) };
  }

  /** A goal's workspace binding is permanent once set (Goal-router.md, rule 11). */
  bindGoalWorkspace(goalId: string, workspaceId: string): Goal {
    return this.transaction(() => {
      const goal = this.requireGoal(goalId);
      if (goal.workspaceId === workspaceId) return goal;
      if (goal.workspaceId !== null) throw new StoreError(`Goal g${goal.number} is already bound to a workspace.`);
      if (goal.general) throw new StoreError("The general goal has no workspace.");
      const event = this.appendEvent("goal_workspace_bound", { workspace_id: workspaceId }, { goal_id: goalId });
      this.run("UPDATE goals SET workspace_id = ?, updated_at = ? WHERE id = ?", workspaceId, event.at, goalId);
      this.indexGoal(goalId);
      for (const task of this.listTasks(goalId)) this.indexTask(task.id);
      return this.requireGoal(goalId);
    });
  }

  /** Append a goal-note revision and advance the goal projection. */
  reviseGoalNote(goalId: string, note: string): Goal {
    note = note.trim();
    if (noteLength(note) > GOAL_NOTE_MAX_CHARS) throw new Error("Goal note exceeds accepted character limit");
    return this.transaction(() => {
      const goal = this.requireGoal(goalId);
      const revision = goal.noteRevision + 1;
      const event = this.appendEvent("goal_note_revised", { revision, note }, { goal_id: goalId });
      const at = event.at;
      this.run(
        "INSERT INTO goal_note_revisions (goal_id, revision, note, event_id, created_at) VALUES (?, ?, ?, ?, ?)",
        goalId,
        revision,
        note,
        event.id,
        at,
      );
      this.run("UPDATE goals SET note = ?, note_revision = ?, updated_at = ? WHERE id = ?", note, revision, at, goalId);
      this.indexGoal(goalId);
      return this.requireGoal(goalId);
    });
  }

  listGoalNoteRevisions(goalId: string): { revision: number; note: string; createdAt: string }[] {
    return this.all("SELECT revision, note, created_at FROM goal_note_revisions WHERE goal_id = ? ORDER BY revision", goalId).map(
      (r) => ({ revision: num(r.revision), note: str(r.note), createdAt: str(r.created_at) }),
    );
  }

  // ── Tasks ────────────────────────────────────────────────────────────────

  createTask(goalId: string, input: { title: string; objective?: string; completionCriteria?: string | null; general?: boolean; startedAt?: Date; generalDay?: string }): Task {
    return this.transaction(() => {
      this.requireGoal(goalId);
      const id = newId("task");
      const next = num(this.get("SELECT COALESCE(MAX(task_number), 0) + 1 AS n FROM tasks WHERE goal_id = ?", goalId)?.n);
      const title = truncateToTokens(input.title, 15).text;
      const objective = truncateToTokens(input.objective ?? title, 25).text;
      const completionCriteria = input.completionCriteria ? truncateToTokens(input.completionCriteria, 35).text : null;
      const general = input.general ?? false;
      const event = this.appendEvent(
        "task_created",
        { task_number: next, title, objective, general, completion_criteria: completionCriteria, ...(input.startedAt ? {started_at: input.startedAt.toISOString()} : {}), ...(input.generalDay ? {general_day: input.generalDay} : {}) },
        { goal_id: goalId, task_id: id },
      );
      const at = event.at;
      this.run(
        `INSERT INTO tasks (id, goal_id, task_number, title, objective, completion_criteria, status, is_general, continuation_note, revision, started_at, updated_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, 'open', ?, NULL, 1, ?, ?, NULL)`,
        id,
        goalId,
        next,
        title,
        objective,
        completionCriteria,
        general ? 1 : 0,
        input.startedAt?.toISOString() ?? at,
        at,
      );
      this.run(
        `INSERT INTO task_revisions (task_id, revision, title, objective, completion_criteria, status, continuation_note, event_id, created_at)
         VALUES (?, 1, ?, ?, ?, 'open', NULL, ?, ?)`,
        id,
        title,
        objective,
        completionCriteria,
        event.id,
        at,
      );
      this.run("UPDATE goals SET updated_at = ? WHERE id = ?", at, goalId);
      this.indexTask(id);
      return this.requireTask(id);
    });
  }

  getTask(id: string): Task | null {
    const r = this.get("SELECT * FROM tasks WHERE id = ?", id);
    return r ? toTask(r) : null;
  }

  requireTask(id: string): Task {
    const task = this.getTask(id);
    if (!task) throw new StoreError(`Task ${id} does not exist.`);
    return task;
  }

  getTaskByNumber(goalId: string, taskNumber: number): Task | null {
    const r = this.get("SELECT * FROM tasks WHERE goal_id = ? AND task_number = ?", goalId, taskNumber);
    return r ? toTask(r) : null;
  }

  /** Tasks of a goal, most recently updated first. */
  listTasks(goalId: string, options: { status?: LedgerStatus; includeArchived?: boolean } = {}): Task[] {
    const live = options.includeArchived ? "" : " AND archived_at IS NULL";
    const rows = options.status
      ? this.all(`SELECT * FROM tasks WHERE goal_id = ? AND status = ?${live} ORDER BY updated_at DESC, task_number DESC`, goalId, options.status)
      : this.all(`SELECT * FROM tasks WHERE goal_id = ?${live} ORDER BY updated_at DESC, task_number DESC`, goalId);
    return rows.map(toTask);
  }

  /**
   * Append a ledger revision for a task and advance its current projection.
   * Every completed turn calls this, even when no field changed, so the
   * revision history records each turn.
   */
  reviseTask(
    taskId: string,
    changes: { status?: LedgerStatus; continuationNote?: string | null; title?: string; objective?: string; completionCriteria?: string | null },
  ): Task {
    return this.transaction(() => {
      const task = this.requireTask(taskId);
      const revision = task.revision + 1;
      const next = {
        title: truncateToTokens(changes.title ?? task.title, 15).text,
        objective: truncateToTokens(changes.objective ?? task.objective, 25).text,
        completionCriteria:
          changes.completionCriteria === undefined
            ? task.completionCriteria
            : changes.completionCriteria === null
              ? null
              : truncateToTokens(changes.completionCriteria, 35).text,
        status: changes.status ?? task.status,
        continuationNote: changes.continuationNote === undefined ? task.continuationNote : changes.continuationNote === null ? null : checkedContinuationNote(changes.continuationNote),
      };
      const event = this.appendEvent(
        "task_revised",
        {
          revision,
          status: next.status,
          continuation_note: next.continuationNote,
          title: next.title,
          objective: next.objective,
          completion_criteria: next.completionCriteria,
        },
        { goal_id: task.goalId, task_id: taskId },
      );
      const at = event.at;
      this.run(
        `INSERT INTO task_revisions (task_id, revision, title, objective, completion_criteria, status, continuation_note, event_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        taskId,
        revision,
        next.title,
        next.objective,
        next.completionCriteria,
        next.status,
        next.continuationNote,
        event.id,
        at,
      );
      const completedAt = next.status === "completed" ? (task.completedAt ?? at) : null;
      this.run(
        `UPDATE tasks SET title = ?, objective = ?, completion_criteria = ?, status = ?, continuation_note = ?, revision = ?, updated_at = ?, completed_at = ?
         WHERE id = ?`,
        next.title,
        next.objective,
        next.completionCriteria,
        next.status,
        next.continuationNote,
        revision,
        at,
        completedAt,
        taskId,
      );
      this.run("UPDATE goals SET updated_at = ? WHERE id = ?", at, task.goalId);
      this.indexTask(taskId);
      return this.requireTask(taskId);
    });
  }

  listTaskRevisions(taskId: string): { revision: number; status: string; continuationNote: string | null }[] {
    return this.all("SELECT revision, status, continuation_note FROM task_revisions WHERE task_id = ? ORDER BY revision", taskId).map(
      (r) => ({ revision: num(r.revision), status: str(r.status), continuationNote: strOrNull(r.continuation_note) }),
    );
  }

  /**
   * The single general goal and today's general task, each created on first
   * use. One-off asks are grouped by day: the first one of a day, in the
   * user's time zone, starts that day's task, named by its date.
   */
  ensureGeneral(timeZone = "UTC", requestAt = this.clock.now(), requestDay?: string): { goal: Goal; task: Task } {
    return this.transaction(() => {
      const goal =
        this.getGeneralGoal() ??
        this.createGoal({
          title: GENERAL_GOAL_TITLE,
          objective: "Greetings, small talk, and quick questions that belong to no project.",
          general: true,
        });
      const now = requestAt;
      const day = requestDay ?? localDay(now, timeZone);
      const existing = this.listTasks(goal.id).find(t => t.general && (this.generalDay(t.id) ?? localDay(new Date(t.startedAt), timeZone)) === day);
      const task = existing
        ? existing
        : this.createTask(goal.id, {
            title: generalTaskTitle(new Date(`${day}T12:00:00Z`), "UTC"),
            objective: "Conversation and quick questions without a task anchor, for one day.",
            general: true,
            startedAt: now,
            generalDay: day,
          });
      return { goal: this.requireGoal(goal.id), task };
    });
  }

  /** The day is metadata, independent of later timezone changes and task labels. */
  generalDay(taskId: string): string | null {
    const row = this.get("SELECT CASE WHEN type = 'general_day_set' THEN json_extract(payload, '$.day') ELSE json_extract(payload, '$.general_day') END AS day FROM events WHERE task_id = ? AND type IN ('general_day_set', 'task_created') ORDER BY seq DESC LIMIT 1", taskId);
    return strOrNull(row?.day);
  }

  /** Date legacy default General labels without moving any historical work. */
  dateGeneralTasks(timeZone: string): void {
    const goal = this.getGeneralGoal();
    if (!goal) return;
    for (const task of this.listTasks(goal.id)) if (task.general) {
      if (!this.generalDay(task.id)) this.appendEvent("general_day_set", {day: localDay(new Date(task.startedAt), timeZone)}, {task_id: task.id, goal_id: goal.id});
      if (task.title === GENERAL_TASK_TITLE && !this.titleSetByUser(task.id)) this.reviseTask(task.id, {title: generalTaskTitle(new Date(task.startedAt), timeZone)});
    }
  }

  // ── Chats ────────────────────────────────────────────────────────────────

  openChat(taskId: string, options: { continuationOf?: string | null; handoverRef?: string | null } = {}): Chat {
    return this.transaction(() => {
      const task = this.requireTask(taskId);
      const id = newId("chat");
      const ordinal = num(this.get("SELECT COALESCE(MAX(ordinal), 0) + 1 AS n FROM chats WHERE task_id = ?", taskId)?.n);
      const continuationOf = options.continuationOf ?? null;
      const event = this.appendEvent(
        "chat_opened",
        { ordinal, continuation_of: continuationOf, handover_ref: options.handoverRef ?? null },
        { goal_id: task.goalId, task_id: taskId, chat_id: id },
      );
      this.run(
        "INSERT INTO chats (id, task_id, ordinal, continuation_of, handover_ref, compaction_count, opened_at, closed_at) VALUES (?, ?, ?, ?, ?, 0, ?, NULL)",
        id,
        taskId,
        ordinal,
        continuationOf,
        options.handoverRef ?? null,
        event.at,
      );
      return this.requireChat(id);
    });
  }

  requireChat(id: string): Chat {
    const r = this.get("SELECT * FROM chats WHERE id = ?", id);
    if (!r) throw new StoreError(`Chat ${id} does not exist.`);
    return toChat(r);
  }

  /** Every chat of a task, the first first: a long task is a chain of them, each continuing the last after a rollover. */
  listChats(taskId: string): Chat[] {
    return this.all("SELECT * FROM chats WHERE task_id = ? ORDER BY ordinal", taskId).map(toChat);
  }

  /** The open chat of a task, opening the first one if none exists. */
  currentChat(taskId: string): Chat {
    const r = this.get("SELECT * FROM chats WHERE task_id = ? AND closed_at IS NULL ORDER BY ordinal DESC LIMIT 1", taskId);
    return r ? toChat(r) : this.openChat(taskId);
  }

  // ── History checkpoints and rollover ─────────────────────────────────────

  /** Store a checkpoint or handover capsule under the task's next handle `hc-N`. */
  recordHistoryRecord(refs: TaskRefs & { chat_id: string }, input: { kind: HistoryRecord["kind"]; from: number; to: number; content: unknown; mechanical?: boolean }): HistoryRecord {
    return this.transaction(() => {
      const number = num(this.get("SELECT COALESCE(MAX(number), 0) + 1 AS n FROM history_records WHERE task_id = ?", refs.task_id)?.n);
      const payload: EventPayloads["history_record_created"] = { number, kind: input.kind, from: input.from, to: input.to, content: input.content, mechanical: input.mechanical ?? false };
      const event = this.appendEvent("history_record_created", payload, refs);
      this.insertHistoryRecord(event, payload);
      return this.historyRecord(refs.task_id, number)!;
    });
  }

  private insertHistoryRecord(event: StoredEvent, p: EventPayloads["history_record_created"]): void {
    if (!event.task_id || !event.chat_id) throw new StoreError("History records must be bound to a task chat.");
    this.run(
      "INSERT INTO history_records (task_id, number, kind, chat_id, turn_id, from_turn, to_turn, content, mechanical, event_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      event.task_id, p.number, p.kind, event.chat_id, event.turn_id, p.from, p.to, JSON.stringify(p.content), p.mechanical ? 1 : 0, event.id, event.at,
    );
  }

  historyRecord(taskId: string, number: number): HistoryRecord | null {
    const r = this.get("SELECT * FROM history_records WHERE task_id = ? AND number = ?", taskId, number);
    return r ? toHistoryRecord(r) : null;
  }

  /** The task's newest checkpoint or capsule: the one in the prompt. Older ones are superseded. */
  latestHistoryRecord(taskId: string): HistoryRecord | null {
    const r = this.get("SELECT * FROM history_records WHERE task_id = ? ORDER BY number DESC LIMIT 1", taskId);
    return r ? toHistoryRecord(r) : null;
  }

  historyRecordCount(taskId: string): number {
    return num(this.get("SELECT COUNT(*) AS n FROM history_records WHERE task_id = ?", taskId)?.n);
  }

  /** Record one compaction of a chat and advance its count. */
  recordCompaction(refs: TaskRefs & { chat_id: string }, payload: Omit<EventPayloads["compaction_recorded"], "count">): Chat {
    return this.transaction(() => {
      const chat = this.requireChat(refs.chat_id);
      const full = { ...payload, count: chat.compactionCount + 1 };
      this.appendEvent("compaction_recorded", full, refs);
      this.run("UPDATE chats SET compaction_count = ? WHERE id = ?", full.count, chat.id);
      return this.requireChat(chat.id);
    });
  }

  /** Record turns a failed checkpoint leaves out of the prompt. */
  recordOmission(refs: TaskRefs & { chat_id: string }, range: EventPayloads["history_omitted"]): void {
    this.appendEvent("history_omitted", range, refs);
  }

  /**
   * Turns omitted by a failed checkpoint that no later checkpoint or capsule
   * has absorbed yet. The next successful one covers them again.
   */
  pendingOmission(taskId: string): { from: number; to: number } | null {
    const latest = this.latestHistoryRecord(taskId);
    const omitted = this.listEvents({ taskId, type: "history_omitted" }).at(-1)?.payload as EventPayloads["history_omitted"] | undefined;
    return omitted && omitted.to > (latest?.to ?? 0) ? omitted : null;
  }

  /**
   * Automatic rollover (Goal-router.md, "Task rollover"): close the chat and
   * open its continuation, linked to the old chat and its handover capsule.
   */
  rolloverChat(chatId: string, handover: HistoryRecord): Chat {
    return this.transaction(() => {
      const chat = this.requireChat(chatId);
      if (chat.closedAt) throw new StoreError("The chat is already closed.");
      const task = this.requireTask(chat.taskId);
      const event = this.appendEvent("chat_closed", { reason: "rollover", handover: handover.handle }, { goal_id: task.goalId, task_id: task.id, chat_id: chat.id });
      this.run("UPDATE chats SET closed_at = ? WHERE id = ?", event.at, chat.id);
      return this.openChat(task.id, { continuationOf: chat.id, handoverRef: handover.handle });
    });
  }

  // ── Turns ────────────────────────────────────────────────────────────────

  private nextProjectTurn(): number {
    return num(this.get("SELECT COALESCE(MAX(project_turn), 0) + 1 AS n FROM turns")?.n);
  }

  /** Bind a stored user message to one task (one part of it, for compound messages). */
  bindTurn(input: {
    userEventId: string;
    taskId: string;
    partOrder?: number | null;
    workspaceConfidence?: "high" | "low" | null;
    gateArmed?: boolean;
    route: string;
    reason?: string;
    requestEventId?: string;
    requestRange?: [number, number] | null;
    clarificationTurnId?: string | null;
    dependsOn?: number[];
  }): Turn {
    return this.transaction(() => {
      const task = this.requireTask(input.taskId);
      const chat = this.currentChat(task.id);
      const id = newId("turn");
      const projectTurn = this.nextProjectTurn();
      const gateArmed = input.gateArmed ?? false;
      const event = this.appendEvent(
        "turn_bound",
        {
          project_turn: projectTurn,
          part_order: input.partOrder ?? null,
          workspace_confidence: input.workspaceConfidence ?? null,
          first_mutation_gate_armed: gateArmed,
          route: input.route,
          ...(input.reason ? { reason: input.reason } : {}),
          user_event_id: input.userEventId,
          request_event_id: input.requestEventId ?? input.userEventId,
          request_range: input.requestRange ?? null,
          clarification_turn_id: input.clarificationTurnId ?? null,
          depends_on: input.dependsOn ?? [],
        },
        { goal_id: task.goalId, task_id: task.id, chat_id: chat.id, turn_id: id },
      );
      this.run(
        `INSERT INTO turns (id, project_turn, kind, goal_id, task_id, chat_id, part_order, user_event_id, response_event_id,
                            workspace_confidence, gate_armed, status, created_at, completed_at, lane_id)
         VALUES (?, ?, 'task', ?, ?, ?, ?, ?, NULL, ?, ?, 'in_progress', ?, NULL, ?)`,
        id,
        projectTurn,
        task.goalId,
        task.id,
        chat.id,
        input.partOrder ?? null,
        input.userEventId,
        input.workspaceConfidence ?? null,
        gateArmed ? 1 : 0,
        event.at,
        this.laneOfMessage(input.userEventId),
      );
      return this.requireTurn(id);
    });
  }

  /**
   * Complete the internal routing phase without binding a task. Its logical
   * request remains waiting; after a linked reply it is projected together
   * with the worker's final answer in the chosen task.
   */
  recordClarification(userEventId: string, questionText: string): Turn {
    return this.transaction(() => {
      const id = newId("turn");
      const projectTurn = this.nextProjectTurn();
      const bound = this.appendEvent("clarification_bound", { project_turn: projectTurn, user_event_id: userEventId }, { turn_id: id });
      const response = this.appendEvent("assistant_response", { text: questionText }, { turn_id: id });
      const completed = this.appendEvent("turn_completed", { project_turn: projectTurn, response_event_id: response.id }, { turn_id: id });
      this.run(
        `INSERT INTO turns (id, project_turn, kind, goal_id, task_id, chat_id, part_order, user_event_id, response_event_id,
                            workspace_confidence, gate_armed, status, created_at, completed_at, lane_id)
         VALUES (?, ?, 'clarification', NULL, NULL, NULL, NULL, ?, ?, NULL, 0, 'completed', ?, ?, ?)`,
        id,
        projectTurn,
        userEventId,
        response.id,
        bound.at,
        completed.at,
        this.laneOfMessage(userEventId),
      );
      return this.requireTurn(id);
    });
  }

  getTurn(id: string): Turn | null {
    const r = this.get("SELECT * FROM turns WHERE id = ?", id);
    return r ? toTurn(r) : null;
  }

  requireTurn(id: string): Turn {
    const turn = this.getTurn(id);
    if (!turn) throw new StoreError(`Turn ${id} does not exist.`);
    return turn;
  }

  getTurnByNumber(projectTurn: number): Turn | null {
    const r = this.get("SELECT * FROM turns WHERE project_turn = ?", projectTurn);
    return r ? toTurn(r) : null;
  }

  turnsForUserEvent(userEventId: string): Turn[] {
    return this.all("SELECT * FROM turns WHERE user_event_id = ? ORDER BY project_turn", userEventId).map(toTurn);
  }

  /** The task turn before this one in the same conversation (the main one or one lane): where the work stood before this message. */
  previousTurn(turn: Turn): Turn | null {
    return this.all("SELECT * FROM turns WHERE project_turn < ? AND lane_id IS ? AND kind = 'task' ORDER BY project_turn DESC LIMIT 1", turn.projectTurn, turn.laneId).map(toTurn)[0] ?? null;
  }

  /** Store a visible answer. Each compound part records its own, shown together in part order. */
  recordResponse(text: string, refs: EventRefs = {}): StoredEvent<"assistant_response"> {
    return this.appendEvent("assistant_response", { text }, refs);
  }

  /**
   * Finish one bound turn: link its visible response, append the task's ledger
   * revision with the agent's continuation note, record an optional goal-note
   * update, and record an optional task-completion proposal.
   */
  completeTurn(
    turnId: string,
    input: { responseEventId: string; continuationNote?: string | null; goalNote?: string | null; taskComplete?: boolean; taskCompleteReason?: string | null; stop?: TurnStop; steeredInto?: string },
  ): Turn {
    return this.transaction(() => {
      const turn = this.requireInProgressTurn(turnId);
      if (this.getEvent(input.responseEventId)?.type !== "assistant_response") throw new StoreError("Expected an assistant response event.");
      this.reviseTask(turn.taskId!, {
        ...(input.continuationNote !== undefined && input.continuationNote !== null ? { continuationNote: input.continuationNote } : {}),
        ...(input.taskComplete !== undefined ? { status: input.taskComplete ? "completed" as const : "open" as const } : {}),
      });
      if (input.goalNote) this.reviseGoalNote(turn.goalId!, input.goalNote);
      const completed = this.appendEvent(
        "turn_completed",
        {
          project_turn: turn.projectTurn,
          response_event_id: input.responseEventId,
          ...(input.stop ? { stop: input.stop, ...(input.steeredInto ? { steered_into: input.steeredInto } : {}) } : {}),
          ...(input.taskCompleteReason !== undefined ? { task_complete_reason: input.taskCompleteReason } : {}),
        },
        { goal_id: turn.goalId, task_id: turn.taskId, chat_id: turn.chatId, turn_id: turn.id },
      );
      this.run("UPDATE turns SET response_event_id = ?, status = 'completed', completed_at = ? WHERE id = ?", input.responseEventId, completed.at, turnId);
      this.indexExchange(turnId);
      return this.requireTurn(turnId);
    });
  }

  /**
   * End a bound turn that produced no final answer (agent-harness.md, "Safety
   * and long-running work"): record why, and keep the task's ledger entry
   * truthful with a mechanical continuation note.
   */
  /** `steeredInto`: the turn was folded into that running turn, which was interrupted; the task's note is that turn's, left as it is. */
  interruptTurn(turnId: string, input: { reason: "cancelled" | "failed" | "restarted"; toolCalls: number; continuationNote: string; partialAnswer?: string; steeredInto?: string }): Turn {
    return this.transaction(() => {
      const turn = this.requireInProgressTurn(turnId);
      const task = input.steeredInto ? this.requireTask(turn.taskId!) : this.reviseTask(turn.taskId!, { continuationNote: input.continuationNote });
      const event = this.appendEvent(
        "turn_interrupted",
        { project_turn: turn.projectTurn, reason: input.reason, tool_calls: input.toolCalls, continuation_note: task.continuationNote ?? input.continuationNote, ...(input.partialAnswer ? { partial_answer: input.partialAnswer } : {}), ...(input.steeredInto ? { steered_into: input.steeredInto } : {}) },
        { goal_id: turn.goalId, task_id: turn.taskId, chat_id: turn.chatId, turn_id: turn.id },
      );
      this.run("UPDATE turns SET status = 'interrupted', completed_at = ? WHERE id = ?", event.at, turnId);
      return this.requireTurn(turnId);
    });
  }

  /** Audit metadata is separate from the accepted note text. Older notes remain unknown. */
  noteState(taskId: string): { freshness: "current" | "outdated" | "unknown"; sourceTurn: string | null; reason: string | null; outcome: string | null } {
    const redone = this.redoneTurnIds();
    const event = this.listEvents({ taskId, type: "note_outcome" }).filter(e => !redone.has(e.turn_id ?? "") && (e.payload as EventPayloads["note_outcome"]).field === "continuation_note").at(-1);
    const review = this.listEvents({ taskId, type: "agent_warning" }).filter(e => (e.payload as EventPayloads["agent_warning"]).kind === "note_review").at(-1);
    if (review && !redone.has(review.turn_id ?? "") && (!event || (review.seq > event.seq && (this.getTurn(review.turn_id!)?.projectTurn ?? 0) >= (this.getTurn(event.turn_id!)?.projectTurn ?? 0)))) return { freshness: "outdated", sourceTurn: review.turn_id, reason: (review.payload as EventPayloads["agent_warning"]).detail, outcome: "review" };
    if (!event) return { freshness: "unknown", sourceTurn: null, reason: null, outcome: null };
    const note = event.payload as EventPayloads["note_outcome"];
    return { freshness: note.outcome === "failed" ? "outdated" : "current", sourceTurn: note.source_turn, reason: note.reason, outcome: note.outcome };
  }

  goalNoteState(goalId: string): ReturnType<LedgerStore["noteState"]> {
    const redone = this.redoneTurnIds();
    const event = this.listEvents({ goalId, type: "note_outcome" }).filter(e => {
      const n = e.payload as EventPayloads["note_outcome"];
      return !redone.has(e.turn_id ?? "") && n.field === "goal_note" && (n.outcome === "failed" || (n.length ?? 0) > 0);
    }).at(-1);
    if (!event) return { freshness: "unknown", sourceTurn: null, reason: null, outcome: null };
    const n = event.payload as EventPayloads["note_outcome"];
    return { freshness: n.outcome === "failed" ? "outdated" : "current", sourceTurn: n.source_turn, reason: n.reason, outcome: n.outcome };
  }

  /** Record an operational warning about a turn. It never changes the ledger. */
  recordWarning(refs: EventRefs, payload: EventPayloads["agent_warning"]): void {
    this.appendEvent("agent_warning", payload, refs);
  }

  /** The interruption record of a turn, when it ended without an answer. */
  /** Why a completed turn ended: its own final answer, or the limit it reached; null for a turn that has not completed (or predates the record). */
  stopOf(turnId: string): TurnStop | null {
    const event = this.listEvents({ turnId, type: "turn_completed" })[0];
    return event ? ((event.payload as EventPayloads["turn_completed"]).stop ?? null) : null;
  }

  interruption(turnId: string): EventPayloads["turn_interrupted"] | null {
    const event = this.listEvents({ turnId, type: "turn_interrupted" })[0];
    return event ? (event.payload as EventPayloads["turn_interrupted"]) : null;
  }

  private requireInProgressTurn(turnId: string): Turn {
    const turn = this.requireTurn(turnId);
    if (turn.kind !== "task" || !turn.taskId || !turn.goalId) throw new StoreError("Only task turns can be completed.");
    if (turn.status !== "in_progress") throw new StoreError(`Turn ${turn.projectTurn} is already ${turn.status}.`);
    return turn;
  }

  // ── Lanes ────────────────────────────────────────────────────────────────

  openLane(): Lane {
    return this.transaction(() => {
      const id = newId("lane");
      const number = num(this.get("SELECT COALESCE(MAX(lane_number), 0) + 1 AS n FROM lanes")!.n);
      const event = this.appendEvent("lane_opened", { lane_id: id, lane_number: number });
      this.run("INSERT INTO lanes (id, lane_number, opened_at) VALUES (?, ?, ?)", id, number, event.at);
      return this.requireLane(id);
    });
  }

  closeLane(laneId: string): Lane {
    return this.transaction(() => {
      const lane = this.requireLane(laneId);
      if (lane.closedAt) return lane;
      const event = this.appendEvent("lane_closed", { lane_id: laneId });
      this.run("UPDATE lanes SET closed_at = ? WHERE id = ?", event.at, laneId);
      return this.requireLane(laneId);
    });
  }

  /** A closed lane opened again: the same number and history, open for new messages. */
  reopenLane(laneId: string): Lane {
    return this.transaction(() => {
      const lane = this.requireLane(laneId);
      if (!lane.closedAt) return lane;
      this.appendEvent("lane_reopened", { lane_id: laneId });
      this.run("UPDATE lanes SET closed_at = NULL WHERE id = ?", laneId);
      return this.requireLane(laneId);
    });
  }

  getLane(id: string): Lane | null {
    const r = this.get("SELECT * FROM lanes WHERE id = ?", id);
    return r ? toLane(r) : null;
  }

  requireLane(id: string): Lane {
    const lane = this.getLane(id);
    if (!lane) throw new StoreError(`Lane ${id} does not exist.`);
    return lane;
  }

  /** Lanes in the order they were opened; open ones only unless asked. */
  listLanes(options: { includeClosed?: boolean } = {}): Lane[] {
    return this.all(`SELECT * FROM lanes ${options.includeClosed ? "" : "WHERE closed_at IS NULL"} ORDER BY lane_number`).map(toLane);
  }

  /** Task turns still marked in progress, oldest first: after a restart, turns the stopped process never finished. */
  unfinishedTurns(): Turn[] {
    return this.all("SELECT * FROM turns WHERE status = 'in_progress' ORDER BY project_turn").map(toTurn);
  }

  /**
   * One conversation's exact messages, newest first, before an event sequence.
   * Include messages still routing or queued, with no turn yet. The page's
   * turn budget expands to keep each compound message together.
   */
  conversationMessages(laneId: string | null, options: { before?: number; limit: number; rootsOnly?: boolean }): (StoredEvent<"user_message"> & {pageSeq?: number})[] {
    const where = laneId
      ? "(json_extract(e.payload, '$.lane_id') = ? OR EXISTS (SELECT 1 FROM turns lane WHERE lane.lane_id = ? AND (lane.user_event_id = e.id OR EXISTS (SELECT 1 FROM events b WHERE b.type = 'turn_bound' AND b.turn_id = lane.id AND json_extract(b.payload, '$.request_event_id') = e.id))))"
      : "json_extract(e.payload, '$.lane_id') IS NULL";
    if (options.rootsOnly) {
      const rows = this.all(`WITH roots AS (
        SELECT e.*, MAX(e.seq, COALESCE((SELECT MAX(answer.seq) FROM events answer WHERE answer.type = 'user_message' AND (
          EXISTS (SELECT 1 FROM turns q WHERE q.kind = 'clarification' AND q.user_event_id = e.id AND json_extract(answer.payload, '$.reply_to') = q.id)
          OR EXISTS (SELECT 1 FROM events b WHERE b.type = 'turn_bound' AND json_extract(b.payload, '$.request_event_id') = e.id AND json_extract(b.payload, '$.user_event_id') = answer.id)
        )), e.seq)) AS order_seq FROM events e WHERE e.type = 'user_message' AND ${where}
        AND json_extract(e.payload, '$.reply_to') IS NULL
        AND NOT EXISTS (SELECT 1 FROM events b WHERE b.type = 'turn_bound' AND json_extract(b.payload, '$.user_event_id') = e.id AND json_extract(b.payload, '$.request_event_id') <> e.id)
      ), candidates AS (SELECT * FROM roots WHERE order_seq < ? ORDER BY order_seq DESC LIMIT ?), messages AS (
        SELECT e.*, MAX(1, COUNT(t.id)) AS parts FROM candidates e LEFT JOIN turns t ON t.kind = 'task' AND (
          t.user_event_id = e.id OR EXISTS (SELECT 1 FROM events b WHERE b.type = 'turn_bound' AND b.turn_id = t.id AND json_extract(b.payload, '$.request_event_id') = e.id)
        ) ${laneId ? "AND t.lane_id = ?" : ""} GROUP BY e.id
      ), page AS (SELECT *, COALESCE(SUM(parts) OVER (ORDER BY order_seq DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS preceding FROM messages)
      SELECT * FROM page WHERE preceding < ? ORDER BY order_seq DESC`, ...(laneId ? [laneId, laneId] : []), options.before ?? Number.MAX_SAFE_INTEGER, options.limit, ...(laneId ? [laneId] : []), options.limit);
      return rows.map(row => ({...this.toEvent(row) as StoredEvent<"user_message">, pageSeq: num(row.order_seq)}));
    }
    return this.all(
      `WITH candidates AS (
         SELECT e.* FROM events e WHERE e.type = 'user_message' AND e.seq < ? AND ${where}
         ORDER BY e.seq DESC LIMIT ?
       ), messages AS (
         SELECT e.*, MAX(1, COUNT(t.id)) AS parts FROM candidates e
         LEFT JOIN turns t ON t.user_event_id = e.id ${laneId ? "AND t.lane_id = ?" : ""}
         GROUP BY e.id
       ), page AS (
         SELECT *, COALESCE(SUM(parts) OVER (ORDER BY seq DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS preceding
         FROM messages
       )
       SELECT * FROM page WHERE preceding < ? ORDER BY seq DESC`,
      options.before ?? Number.MAX_SAFE_INTEGER,
      ...(laneId ? [laneId, laneId] : []),
      options.limit,
      ...(laneId ? [laneId] : []),
      options.limit,
    ).map((row) => this.toEvent(row) as StoredEvent<"user_message">);
  }

  /** The earliest unfinished turn in a lane, otherwise its most recently finished turn.
   * Queued handoffs and later cancelled turns must not hide work still in progress.
   * Runtime-aware callers can disable that preference and use the latest stored activity.
   */
  latestLaneTurn(laneId: string, unfinishedFirst = true): Turn | null {
    const r = this.get(`SELECT * FROM turns WHERE lane_id = ? ORDER BY
      ${unfinishedFirst ? "(status = 'in_progress') DESC, CASE WHEN status = 'in_progress' THEN project_turn END ASC," : ""}
      COALESCE(completed_at, created_at) DESC, project_turn DESC LIMIT 1`, laneId);
    return r ? toTurn(r) : null;
  }

  /** A later message for the task, folded into this running turn (agent-harness.md, "Steering"). */
  recordSteer(turnId: string, steer: { steeredTurnId: string; userEventId: string; text: string }): StoredEvent<"turn_steered"> {
    const turn = this.requireInProgressTurn(turnId);
    return this.appendEvent("turn_steered", { steered_turn_id: steer.steeredTurnId, user_event_id: steer.userEventId, text: steer.text }, { goal_id: turn.goalId, task_id: turn.taskId, chat_id: turn.chatId, turn_id: turn.id });
  }

  /** The messages folded into this turn while it ran, oldest first. */
  steersOf(turnId: string): { steeredTurnId: string; userEventId: string; text: string; at: string }[] {
    return this.listEvents({ turnId, type: "turn_steered" }).map((e) => {
      const p = e.payload as EventPayloads["turn_steered"];
      return { steeredTurnId: p.steered_turn_id, userEventId: p.user_event_id, text: p.text, at: e.at };
    });
  }

  /** The running turn this turn was folded into, or null. */
  steeredInto(turnId: string): Turn | null {
    const ended = this.listEvents({ turnId, type: "turn_completed" })[0] ?? this.listEvents({ turnId, type: "turn_interrupted" })[0];
    const into = ended ? (ended.payload as { steered_into?: string }).steered_into : undefined;
    return into ? this.getTurn(into) : null;
  }

  /** Hand a main-conversation turn to the lane whose run holds its task. */
  moveTurnToLane(turnId: string, laneId: string, reason: "busy_task" | "parallel" = "busy_task"): Turn {
    return this.transaction(() => {
      const turn = this.requireTurn(turnId);
      this.requireLane(laneId);
      this.appendEvent("turn_moved_to_lane", { lane_id: laneId, reason }, { goal_id: turn.goalId, task_id: turn.taskId, chat_id: turn.chatId, turn_id: turnId });
      this.run("UPDATE turns SET lane_id = ? WHERE id = ?", laneId, turnId);
      return this.requireTurn(turnId);
    });
  }

  private laneOfMessage(userEventId: string): string | null {
    const payload = this.getEvent(userEventId)?.payload as EventPayloads["user_message"] | undefined;
    return payload?.lane_id ?? null;
  }

  /**
   * The goal, task, and chat of the conversation's most recent task turn:
   * the main conversation's by default, or a lane's. "Current" is global
   * across workspaces; a lane's work never changes the main conversation's.
   */
  currentBinding(laneId: string | null = null): CurrentBinding | null {
    const r = this.get(`SELECT * FROM turns WHERE kind = 'task' AND ${channel(laneId)} AND ${LIVE_TURN} ORDER BY project_turn DESC LIMIT 1`, ...(laneId ? [laneId] : []));
    if (!r) return null;
    const turn = toTurn(r);
    const goal = this.requireGoal(turn.goalId!);
    const task = this.requireTask(turn.taskId!);
    return { goal, task, chat: this.currentChat(task.id) };
  }

  /**
   * Completed exchanges of the given conversations (the main one by default),
   * newest first. Each user message appears once even when a compound route
   * bound it to several tasks.
   */
  *recentExchanges(lanes: (string | null)[] = [null]): Generator<Exchange> {
    const batch = 50;
    const ids = lanes.filter((l): l is string => l !== null);
    // The main stream is what the user asked there, including turns that ran in a lane after being handed or placed there.
    const where = [...(lanes.includes(null) ? [`${MOVED_FROM_MAIN.replaceAll("turns.", "t.")}`] : []), ...(ids.length ? [`t.lane_id IN (${ids.map(() => "?").join(", ")})`] : [])].join(" OR ") || "0";
    let before = Number.MAX_SAFE_INTEGER;
    const seen = new Set<string>();
    while (true) {
      const rows = this.all(
        `SELECT t.*, ue.payload AS user_payload, ue.at AS user_at, re.payload AS response_payload
           FROM turns t
           JOIN events ue ON ue.id = t.user_event_id
           JOIN events re ON re.id = t.response_event_id
          WHERE t.response_event_id IS NOT NULL AND t.project_turn < ? AND (${where}) AND ${LIVE_TURN.replaceAll("turns.", "t.")} AND ${NOT_REDONE.replaceAll("turns.", "t.")}
          ORDER BY t.project_turn DESC
          LIMIT ?`,
        before,
        ...ids,
        batch,
      );
      if (rows.length === 0) return;
      for (const r of rows) {
        before = Math.min(before, num(r.project_turn));
        const root = this.requestRoot(str(r.user_event_id));
        const userEventId = root.id;
        if (seen.has(userEventId)) continue;
        seen.add(userEventId);
        const redone = this.redoneTurnIds();
        const moved = lanes.includes(null) ? this.movedTurnIds() : new Set<string>();
        const turns = this.requestTurns(userEventId).filter(turn => (lanes.includes(turn.laneId) || moved.has(turn.id)) && !redone.has(turn.id));
        const work = turns.filter(t => t.kind === "task" && t.responseEventId);
        const clarification = turns.find(t => t.kind === "clarification");
        const q = clarification ? this.clarification(clarification.id) : null;
        const responseIds = [...new Set((work.length ? work : turns).map(t => t.responseEventId).filter((id): id is string => id !== null))];
        const answers = responseIds.map(id => (this.getEvent(id)!.payload as EventPayloads["assistant_response"]).text).join("\n\n");
        const response = work.length && q?.answer ? `Routing clarification: ${q.detail}\nUser's clarification reply: ${q.answer}\nFinal answer: ${answers}` : answers;
        yield {
          userEventId, userMessage: root.payload.text,
          attachments: (root.payload.attachments ?? []).map(a => a.name),
          response, at: root.at, projectTurns: turns.map(t => t.projectTurn),
          kind: work.length ? "task" : str(r.kind) as Exchange["kind"],
          bindings: work.map(t => ({goalId: t.goalId!, taskId: t.taskId!})),
        };
      }
    }
  }

  // ── Anchors ──────────────────────────────────────────────────────────────

  upsertAnchor(input: { goalId: string; path: string; role: string; summary: string; status?: Anchor["status"] }, refs: EventRefs = {}): Anchor {
    return this.transaction(() => {
      const existing = this.get("SELECT id FROM anchors WHERE goal_id = ? AND path = ? AND role = ?", input.goalId, input.path, input.role);
      const id = existing ? str(existing.id) : newId("anchor");
      const status = input.status ?? "provisional";
      input = { ...input, summary: truncateToTokens(input.summary, 100).text };
      const event = this.appendEvent("anchor_revised", { anchor_id: id, path: input.path, role: input.role, status, summary: input.summary }, { ...refs, goal_id: input.goalId });
      const at = event.at;
      if (existing) {
        this.run("UPDATE anchors SET summary = ?, status = ?, updated_at = ? WHERE id = ?", input.summary, status, at, id);
      } else {
        this.run(
          "INSERT INTO anchors (id, goal_id, path, role, status, summary, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          id,
          input.goalId,
          input.path,
          input.role,
          status,
          input.summary,
          at,
          at,
        );
      }
      this.indexGoal(input.goalId);
      return { id, goalId: input.goalId, path: input.path, role: input.role, status, summary: input.summary };
    });
  }

  listAnchors(goalId: string): Anchor[] {
    return this.all("SELECT * FROM anchors WHERE goal_id = ? AND status != 'superseded' ORDER BY path", goalId).map((r) => ({
      id: str(r.id),
      goalId: str(r.goal_id),
      path: str(r.path),
      role: str(r.role),
      status: str(r.status) as Anchor["status"],
      summary: str(r.summary),
    }));
  }

  // ── Tool evidence ────────────────────────────────────────────────────────

  /**
   * Persist one tool call as the model emitted it and assign its permanent
   * task-local evidence handle (`e1`, `e2`, ...).
   */
  recordToolCall(refs: TaskRefs, input: { callId: string; tool: string; input: unknown }): Evidence {
    return this.transaction(() => {
      const row = this.get("SELECT COALESCE(MAX(number), 0) + 1 AS next FROM evidence WHERE task_id = ?", refs.task_id);
      const number = num(row?.next);
      const event = this.appendEvent("tool_called", { call_id: input.callId, tool: input.tool, input: input.input, handle: `e${number}` }, refs);
      this.insertEvidence(event, number);
      return this.requireEvidence(refs.task_id, number);
    });
  }

  /** Persist the complete result of a recorded call, its observed file hashes, and its derived task facts. */
  recordToolResult(refs: TaskRefs, payload: EventPayloads["tool_completed"]): Evidence {
    return this.transaction(() => {
      const event = this.appendEvent("tool_completed", payload, refs);
      this.projectToolResult(event);
      return this.requireEvidence(refs.task_id, handleNumber(payload.handle));
    });
  }

  recordFileChange(refs: EventRefs, payload: EventPayloads["file_changed"]): void {
    this.appendEvent("file_changed", payload, refs);
  }

  recordTerminalStarted(refs: EventRefs, payload: EventPayloads["terminal_started"]): void {
    this.appendEvent("terminal_started", payload, refs);
  }

  /** Record a session's exit and the facts derived from it, attributed to the launching task. */
  recordTerminalExited(refs: EventRefs, payload: EventPayloads["terminal_exited"]): void {
    this.transaction(() => this.projectEvent(this.appendEvent("terminal_exited", payload, refs)));
  }

  recordApproval(refs: EventRefs, payload: EventPayloads["approval_decided"]): void {
    this.appendEvent("approval_decided", payload, refs);
  }

  /**
   * Whether the first-mutation gate (Goal-router.md, "Workspace resolution")
   * still applies to this task: some turn of the task was bound with low
   * workspace confidence, and the user has not yet confirmed a mutation.
   */
  firstMutationGatePending(taskId: string): boolean {
    if (!this.get("SELECT 1 AS x FROM turns WHERE task_id = ? AND gate_armed = 1 LIMIT 1", taskId)) return false;
    return !this.all("SELECT payload FROM events WHERE task_id = ? AND type = 'approval_decided'", taskId).some((r) => {
      const p = JSON.parse(str(r.payload)) as EventPayloads["approval_decided"];
      return p.kind === "first_mutation" && p.granted;
    });
  }

  private insertEvidence(event: StoredEvent<"tool_called">, number: number): void {
    if (!event.task_id) throw new StoreError("Tool calls must be bound to a task.");
    this.run(
      "INSERT INTO evidence (task_id, number, call_id, tool, turn_id, call_event_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      event.task_id,
      number,
      event.payload.call_id,
      event.payload.tool,
      event.turn_id,
      event.id,
      event.at,
    );
  }

  private projectToolResult(event: StoredEvent<"tool_completed">): void {
    const p = event.payload;
    const taskId = event.task_id;
    if (!taskId) throw new StoreError("Tool results must be bound to a task.");
    const number = handleNumber(p.handle);
    const existing = this.get("SELECT result_event_id FROM evidence WHERE task_id = ? AND number = ?", taskId, number);
    if (!existing) throw new StoreError(`Tool result ${p.handle} has no recorded call.`);
    if (existing.result_event_id !== null) throw new StoreError(`Tool result ${p.handle} is already recorded.`);
    this.run("UPDATE evidence SET result_event_id = ?, status = ? WHERE task_id = ? AND number = ?", event.id, p.status, taskId, number);
    for (const o of p.observed) {
      this.run(
        "INSERT INTO file_observations (task_id, path, hash, event_id, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(task_id, path) DO UPDATE SET hash = excluded.hash, event_id = excluded.event_id, updated_at = excluded.updated_at",
        taskId,
        o.path,
        o.hash,
        event.id,
        event.at,
      );
    }
    for (const [index, f] of p.facts.entries()) {
      this.run("INSERT INTO task_facts (id, task_id, kind, value, event_id, created_at) VALUES (?, ?, ?, ?, ?, ?)", `fact_${event.id}_${index}`, taskId, f.kind, f.value, event.id, event.at);
    }
    if (p.facts.length) this.indexTask(taskId);
  }

  private requireEvidence(taskId: string, number: number): Evidence {
    const evidence = this.getEvidence(taskId, number);
    if (!evidence) throw new StoreError(`Evidence e${number} does not exist for this task.`);
    return evidence;
  }

  /** One tool call of a task by its permanent handle number, with its result when recorded. */
  getEvidence(taskId: string, number: number): Evidence | null {
    const r = this.get("SELECT * FROM evidence WHERE task_id = ? AND number = ?", taskId, number);
    return r ? this.toEvidence(r) : null;
  }

  /** Every tool call of one turn, in call order. */
  evidenceForTurn(turnId: string): Evidence[] {
    return this.all("SELECT * FROM evidence WHERE turn_id = ? ORDER BY number", turnId).map((r) => this.toEvidence(r));
  }

  /** The number of tool calls recorded for a task, which is also its newest handle number. */
  evidenceCount(taskId: string): number {
    return num(this.get("SELECT COUNT(*) AS n FROM evidence WHERE task_id = ?", taskId)?.n);
  }

  private toEvidence(r: Row): Evidence {
    const call = this.getEvent(str(r.call_event_id)) as StoredEvent<"tool_called">;
    const result = r.result_event_id === null ? null : (this.getEvent(str(r.result_event_id)) as StoredEvent<"tool_completed">);
    return {
      taskId: str(r.task_id),
      number: num(r.number),
      handle: `e${num(r.number)}`,
      callId: str(r.call_id),
      tool: str(r.tool),
      turnId: strOrNull(r.turn_id),
      input: call.payload.input,
      status: strOrNull(r.status) as Evidence["status"],
      result: result?.payload ?? null,
      createdAt: str(r.created_at),
    };
  }

  /** The content hash this task last observed for a workspace-relative path, if any. */
  observedHash(taskId: string, path: string): { hash: string | null } | null {
    const r = this.get("SELECT hash FROM file_observations WHERE task_id = ? AND path = ?", taskId, path);
    return r ? { hash: strOrNull(r.hash) } : null;
  }

  /** Mechanically derived facts of a task, newest first. */
  taskFacts(taskId: string, limit = 200): TaskFact[] {
    return this.all("SELECT kind, value, created_at FROM task_facts WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?", taskId, limit).map((r) => ({
      kind: str(r.kind) as TaskFact["kind"],
      value: str(r.value),
      createdAt: str(r.created_at),
    }));
  }

  // ── Capabilities ─────────────────────────────────────────────────────────

  activateCapability(goalId: string, input: { kind: "skill" | "mcp"; name: string; version: string; digest: string }, refs: EventRefs = {}): ActiveCapability {
    return this.transaction(() => {
      const event = this.appendEvent("capability_activated", input, { ...refs, goal_id: goalId });
      this.projectEvent(event);
      return this.listActiveCapabilities(goalId).find((c) => c.name === input.name)!;
    });
  }

  deactivateCapability(goalId: string, name: string, refs: EventRefs = {}): boolean {
    return this.transaction(() => {
      const active = this.listActiveCapabilities(goalId).find((c) => c.name === name);
      if (!active) return false;
      const event = this.appendEvent("capability_deactivated", { kind: active.kind, name }, { ...refs, goal_id: goalId });
      this.projectEvent(event);
      return true;
    });
  }

  /** Whether the user approved this MCP tool for the goal; approval is asked once per tool per goal. */
  mcpToolApproved(goalId: string, name: string): boolean {
    return this.all("SELECT payload FROM events WHERE goal_id = ? AND type = 'approval_decided'", goalId).some((r) => {
      const p = JSON.parse(str(r.payload)) as EventPayloads["approval_decided"];
      return p.kind === "mcp_tool" && p.subject === name && p.granted;
    });
  }

  /** How often each Skill was activated, across all goals, for the Skill shelf. */
  skillActivationCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const r of this.all("SELECT payload FROM events WHERE type = 'capability_activated'")) {
      const p = JSON.parse(str(r.payload)) as EventPayloads["capability_activated"];
      if (p.kind === "skill") counts.set(p.name, (counts.get(p.name) ?? 0) + 1);
    }
    return counts;
  }

  /** The goal's frozen Skill shelf, or null when none has been resolved yet. */
  skillShelf(goalId: string): EventPayloads["skill_shelf_frozen"]["skills"] | null {
    const event = this.listEvents({ goalId, type: "skill_shelf_frozen" }).at(-1);
    return event ? (event.payload as EventPayloads["skill_shelf_frozen"]).skills : null;
  }

  freezeSkillShelf(goalId: string, skills: EventPayloads["skill_shelf_frozen"]["skills"]): void {
    this.appendEvent("skill_shelf_frozen", { skills }, { goal_id: goalId });
  }

  /** The latest tools/list snapshot of each MCP server. */
  mcpToolSnapshots(): Map<string, EventPayloads["mcp_tools_listed"]> {
    const latest = new Map<string, EventPayloads["mcp_tools_listed"]>();
    for (const e of this.listEvents({ type: "mcp_tools_listed" })) {
      const p = e.payload as EventPayloads["mcp_tools_listed"];
      latest.set(p.server, p);
    }
    return latest;
  }

  /** Record a server's tools/list when it differs from its latest snapshot. */
  recordMcpToolSnapshot(payload: EventPayloads["mcp_tools_listed"]): boolean {
    if (this.mcpToolSnapshots().get(payload.server)?.digest === payload.digest) return false;
    this.appendEvent("mcp_tools_listed", payload);
    return true;
  }

  listActiveCapabilities(goalId: string): ActiveCapability[] {
    return this.all("SELECT * FROM active_capabilities WHERE goal_id = ? ORDER BY name", goalId).map((r) => ({
      goalId: str(r.goal_id),
      kind: str(r.kind) as ActiveCapability["kind"],
      name: str(r.name),
      version: str(r.version),
      digest: str(r.digest),
      activatedAt: str(r.activated_at),
    }));
  }

  // ── Exchange index ───────────────────────────────────────────────────────

  private indexExchange(turnId: string): void {
    const turn = this.requireTurn(turnId);
    if (turn.kind !== "task" || !turn.responseEventId) return;
    const response = this.getEvent(turn.responseEventId)?.payload as EventPayloads["assistant_response"] | undefined;
    this.run("DELETE FROM exchange_fts WHERE turn_id = ?", turnId);
    this.run(
      "INSERT INTO exchange_fts (turn_id, task_id, goal_id, user_text, response_text) VALUES (?, ?, ?, ?, ?)",
      turnId,
      turn.taskId,
      turn.goalId,
      // Attached images are searchable by name, and a found exchange says where each is stored.
      searchableRequest(this.requestForTurn(turnId)),
      response?.text ?? "",
    );
  }

  /** Rebuild the derived Q&A index from completed turns. */
  rebuildExchangeIndex(): void {
    this.run("DELETE FROM exchange_fts");
    for (const r of this.all("SELECT id FROM turns WHERE kind = 'task' AND status = 'completed' ORDER BY project_turn")) this.indexExchange(str(r.id));
  }

  /**
   * Completed Q&A pairs, filtered by task or goal and by completion time
   * (`fromIso` inclusive, `beforeIso` exclusive) before any limit applies.
   * With an FTS expression results are ranked by BM25 and then recency; with
   * `exact` they are case-insensitive literal matches after the same Unicode
   * normalization on both sides; with neither they are the newest pairs.
   */
  searchExchanges(input: {
    fts?: string;
    exact?: string;
    taskIds?: string[];
    goalIds?: string[];
    fromIso?: string;
    beforeIso?: string;
    /** Exclude exchanges still attached to history before ranking and limiting. */
    throughTurn?: number;
    limit: number;
    /** Also find turns set aside by a redo, which only `context_retrieve` shows (marked). */
    includeRedone?: boolean;
  }): ExchangeHit[] {
    const where: string[] = [LIVE_TURN.replaceAll("turns.", "t."), ...(input.includeRedone ? [] : [NOT_REDONE.replaceAll("turns.", "t.")])];
    const params: (string | number)[] = [];
    if (input.fts) (where.push("exchange_fts MATCH ?"), params.push(input.fts));
    if (input.taskIds) (where.push(`x.task_id IN (${input.taskIds.map(() => "?").join(", ") || "NULL"})`), params.push(...input.taskIds));
    if (input.goalIds) (where.push(`x.goal_id IN (${input.goalIds.map(() => "?").join(", ") || "NULL"})`), params.push(...input.goalIds));
    if (input.fromIso) (where.push("t.completed_at >= ?"), params.push(input.fromIso));
    if (input.beforeIso) (where.push("t.completed_at < ?"), params.push(input.beforeIso));
    if (input.throughTurn !== undefined) (where.push("t.project_turn <= ?"), params.push(input.throughTurn));
    const order = input.fts ? "bm25(exchange_fts, 0.0, 0.0, 0.0, 1.0, 1.0), t.completed_at DESC" : "t.completed_at DESC";
    const sql = `SELECT x.turn_id, x.task_id, x.goal_id, x.user_text, x.response_text, t.project_turn, t.completed_at
         FROM exchange_fts x JOIN turns t ON t.id = x.turn_id
        ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY ${order}, t.project_turn DESC`;
    const toHit = (r: Row): ExchangeHit => ({
      turnId: str(r.turn_id),
      projectTurn: num(r.project_turn),
      taskId: str(r.task_id),
      goalId: str(r.goal_id),
      at: str(r.completed_at),
      userMessage: str(r.user_text),
      response: str(r.response_text),
    });
    if (!input.exact) return this.all(`${sql} LIMIT ?`, ...params, input.limit).map(toHit);
    const needle = foldText(input.exact);
    const hits: ExchangeHit[] = [];
    for (const r of this.db.prepare(sql).iterate(...params) as Iterable<Row>) {
      if (!foldText(str(r.user_text)).includes(needle) && !foldText(str(r.response_text)).includes(needle)) continue;
      hits.push(toHit(r));
      if (hits.length >= input.limit) break;
    }
    return hits;
  }

  /** One searchable exchange, exactly as the keyword index holds it, or null when the turn has none. */
  exchangeForTurn(turnId: string): ExchangeHit | null {
    const r = this.get(
      `SELECT x.turn_id, x.task_id, x.goal_id, x.user_text, x.response_text, t.project_turn, t.completed_at
         FROM exchange_fts x JOIN turns t ON t.id = x.turn_id WHERE x.turn_id = ?`,
      turnId,
    );
    return r ? { turnId: str(r.turn_id), projectTurn: num(r.project_turn), taskId: str(r.task_id), goalId: str(r.goal_id), at: str(r.completed_at), userMessage: str(r.user_text), response: str(r.response_text) } : null;
  }

  /** Every turn that has a searchable exchange, oldest first. */
  exchangeTurnIds(): string[] {
    return this.all("SELECT x.turn_id FROM exchange_fts x JOIN turns t ON t.id = x.turn_id ORDER BY t.project_turn").map((r) => str(r.turn_id));
  }

  /** The newest event sequence number, or 0 for an empty log. */
  latestEventSeq(): number {
    return num(this.get("SELECT COALESCE(MAX(seq), 0) AS n FROM events")?.n);
  }

  /** The newest permanent project turn number, or 0 when there are none. */
  latestProjectTurn(): number {
    return num(this.get("SELECT COALESCE(MAX(project_turn), 0) AS n FROM turns")?.n);
  }

  /** Turns bound to one task, oldest first. */
  turnsForTask(taskId: string): Turn[] {
    return this.all("SELECT * FROM turns WHERE task_id = ? ORDER BY project_turn", taskId).map(toTurn);
  }

  // ── Ledger index and queries ─────────────────────────────────────────────

  private workspaceName(goal: Goal): string {
    return goal.workspaceId ? (this.getWorkspace(goal.workspaceId)?.name ?? "") : "";
  }

  /** A goal's searchable text: title, objective, note, workspace, and anchors. Shared by the keyword and embedding indexes. */
  goalSearchText(goalId: string): { title: string; body: string } {
    const goal = this.requireGoal(goalId);
    const anchors = this.listAnchors(goalId)
      .map((a) => `${a.path} ${a.role} ${a.summary}`)
      .join("\n");
    return { title: goal.title, body: [goal.objective ?? "", goal.note ?? "", this.workspaceName(goal), anchors].filter(Boolean).join("\n") };
  }

  /** A task's searchable text, including the mechanically derived files, commands, tests, and capabilities. */
  taskSearchText(taskId: string): { title: string; body: string } {
    const task = this.requireTask(taskId);
    return { title: task.title, body: [task.objective, task.completionCriteria ?? "", task.continuationNote ?? "", this.workspaceName(this.requireGoal(task.goalId)), ...this.distinctFacts(taskId)].filter(Boolean).join("\n") };
  }

  private unindexGoal(goalId: string): void {
    this.run("DELETE FROM ledger_fts WHERE goal_id = ?", goalId);
  }

  private indexGoal(goalId: string): void {
    const { title, body } = this.goalSearchText(goalId);
    this.run("DELETE FROM ledger_fts WHERE entity = 'goal' AND entity_id = ?", goalId);
    this.run("INSERT INTO ledger_fts (entity, entity_id, goal_id, title, body) VALUES ('goal', ?, ?, ?, ?)", goalId, goalId, title, body);
  }

  private indexTask(taskId: string): void {
    const task = this.requireTask(taskId);
    const { title, body } = this.taskSearchText(taskId);
    this.run("DELETE FROM ledger_fts WHERE entity = 'task' AND entity_id = ?", taskId);
    this.run("INSERT INTO ledger_fts (entity, entity_id, goal_id, title, body) VALUES ('task', ?, ?, ?, ?)", taskId, task.goalId, title, body);
  }

  /** Distinct derived fact values of a task, newest first and capped, for indexing and matching. */
  distinctFacts(taskId: string, limit = 200): string[] {
    return this.all("SELECT value FROM task_facts WHERE task_id = ? GROUP BY value ORDER BY MAX(created_at) DESC LIMIT ?", taskId, limit).map((r) => str(r.value));
  }

  /** Full-text search over goal and task metadata. `query` must already be an FTS5 expression. */
  searchLedger(ftsQuery: string, limit = 50, offset = 0): FtsHit[] {
    if (!ftsQuery.trim()) return [];
    return this.all(
      `SELECT entity, entity_id, goal_id, bm25(ledger_fts, 0.0, 0.0, 0.0, 2.0, 1.0) AS score
         FROM ledger_fts WHERE ledger_fts MATCH ?
          AND goal_id NOT IN (SELECT id FROM goals WHERE archived_at IS NOT NULL)
          AND entity_id NOT IN (SELECT id FROM tasks WHERE archived_at IS NOT NULL)
        ORDER BY score, entity, entity_id LIMIT ? OFFSET ?`,
      ftsQuery,
      limit,
      offset,
    ).map((r) => ({
      entity: str(r.entity) as FtsHit["entity"],
      entityId: str(r.entity_id),
      goalId: str(r.goal_id),
      bm25: num(r.score),
    }));
  }

  /** Tasks updated at or after `sinceIso`, most recent first, with their goal and workspace; archived ones are left out. */
  tasksUpdatedSince(sinceIso: string): TaskWithGoal[] {
    return this.all("SELECT id FROM tasks WHERE updated_at >= ? AND archived_at IS NULL AND goal_id NOT IN (SELECT id FROM goals WHERE archived_at IS NOT NULL) ORDER BY updated_at DESC", sinceIso).map((r) =>
      this.taskWithGoal(str(r.id)),
    );
  }

  /** Every task with its goal and workspace, most recently updated first. */
  allTasks(): TaskWithGoal[] {
    return this.all("SELECT id FROM tasks WHERE archived_at IS NULL AND goal_id NOT IN (SELECT id FROM goals WHERE archived_at IS NOT NULL) ORDER BY updated_at DESC").map((r) => this.taskWithGoal(str(r.id)));
  }

  taskWithGoal(taskId: string): TaskWithGoal {
    const task = this.requireTask(taskId);
    const goal = this.requireGoal(task.goalId);
    return { task, goal, workspace: goal.workspaceId ? this.getWorkspace(goal.workspaceId) : null };
  }

  hasAnyActivity(): boolean {
    return this.get("SELECT 1 AS x FROM turns LIMIT 1") !== undefined;
  }
}

/** The number of a permanent evidence handle such as "e12". */
export function handleNumber(handle: string): number {
  const m = /^e(\d+)$/.exec(handle);
  if (!m) throw new StoreError(`Invalid evidence handle: ${handle}`);
  return Number(m[1]);
}

/** Case-insensitive comparison form that treats composed and decomposed characters alike. */
export function foldText(text: string): string {
  return text.normalize("NFC").toLowerCase();
}

function searchableRequest({ request, attachments }: { request: string; attachments: Attachment[] }): string {
  return attachments.length ? `${request}\n[Attached images: ${attachments.map((a) => `${a.name} (${a.path})`).join(", ")}]` : request;
}

function checkedContinuationNote(note: string): string {
  const value = note.trim();
  if (!value || noteLength(value) > CONTINUATION_NOTE_MAX_CHARS) throw new Error("Continuation note must contain 1–1500 Unicode code points");
  return value;
}
