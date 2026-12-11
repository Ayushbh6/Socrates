import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { EventPayloads, MemoryAuthor, MemoryKind, TurnStop } from "@socrates/contracts";
import { memoryFolder } from "@socrates/agent";
import { callLine } from "@socrates/retrieval";
import { type Clarification, type LedgerStore, type Task, type Turn, type WorkMemoryEntry, type Workspace, withoutSelectors } from "@socrates/store";
import { assertSeparateFromClassic } from "./config";
import { type Activity, type Place, activityOf, placeOf } from "./activity";
import { type AttachmentView, viewOf } from "./attachments";

/** Turns per history page; a message's compound parts always stay on one page. */
export const HISTORY_PAGE_TURNS = 30;
const FOLDER_LIST_MAX = 500;

export interface HistoryPart {
  turnId: string;
  projectTurn: number;
  status: Turn["status"];
  goal: { number: number; title: string };
  task: { number: number; title: string };
  /** Which chat of the task it ran in, from 1. */
  chat: number;
  /** The lane the part ran in, or null for the main conversation. */
  lane: number | null;
  /** That lane's id, so a page can open the lane a question went to (web.md, "Sidebar"). */
  laneId: string | null;
  /** A main-conversation part handed to the lane busy with its task. */
  handedOff: boolean;
  /** Why a handed-off part runs in its lane: the lane worked its task, or main was busy and it was placed beside it. */
  handoffReason?: "busy_task" | "parallel";
  /** The router's reason for this place, written for the user (only for a routed part). */
  reason?: string;
  /** The router's readable thinking for the message, on the part its decision was recorded with (the first). */
  routingThinking?: string;
  answer: string | null;
  /** Why an interrupted part ended. */
  interrupted: EventPayloads["turn_interrupted"]["reason"] | null;
  /** Why a completed part ended: "final", or the limit it reached (steps, time, tokens, context). */
  stop: TurnStop | null;
  toolCalls: { handle: string; line: string; status: "ok" | "error" | null }[];
}

export interface HistoryItem {
  /** Snapshot boundary: replayed events through here are already represented. */
  throughSeq: number;
  /** Ordered narration, tool previews and decisions, using the live activity format. */
  activities: Activity[];
  /** The message's ledger event; stable across pages. */
  id: string;
  /** Images the user attached, without where they are stored. */
  attachments: AttachmentView[];
  /** That event's sequence number: a page resumes the live connection from just before an unfinished message. */
  seq: number;
  pageSeq?: number;
  at: string;
  message: string;
  /** The exact message is saved, but routing has not bound any part yet. */
  unrouted: boolean;
  /** Why the message never ran, when a restart left it unplaced. */
  dropped?: string;
  /** The router's question, when the message was answered with one instead of being worked on. */
  question: string | null;
  clarification?: Clarification | null;
  target?: Place | null;
  parts: HistoryPart[];
}

/**
 * One conversation's history, newest message first (architecture/server.md,
 * "History"). `before` pages backward by message event; `next` is the value
 * for the following page, or null at the start.
 */
export function conversationHistory(store: LedgerStore, laneId: string | null, before?: number, limit = HISTORY_PAGE_TURNS): { items: HistoryItem[]; next: number | null; seq: number } {
  const messages = store.conversationMessages(laneId, { ...(before !== undefined ? { before } : {}), limit, rootsOnly: true });
  const items = messages.map(event => requestHistory(store, event.id, laneId));
  const oldest = messages.at(-1)?.pageSeq ?? messages.at(-1)?.seq;
  const next = oldest !== undefined && store.conversationMessages(laneId, { before: oldest, limit: 1, rootsOnly: true }).length ? oldest : null;
  return { items, next, seq: store.latestEventSeq() };
}

/** One complete logical request, including children outside the current history page. */
export function requestHistory(store: LedgerStore, requestId: string, laneId: string | null = null): HistoryItem {
  const event = store.requestRoot(requestId);
  const turns = store.requestTurns(event.id);
  const all = turns.filter(t => !laneId || t.laneId === laneId);
  const question = turns.find(t => t.kind === "clarification");
  const clarification = question ? store.clarification(question.id) : null;
  const chosen = event.payload.chosen_task_id ? store.getTask(event.payload.chosen_task_id) : null;
  const goal = chosen ? store.getGoal(chosen.goalId) : null;
  const dropped = turns.length ? null : store.droppedReason(event.id);
  return {
    throughSeq: store.latestEventSeq(),
    activities: all.flatMap(turn => store.listEvents({turnId: turn.id})).sort((a,b) => a.seq-b.seq).flatMap(e => {
      const a = activityOf(store, e);
      return a && ["routed", "redone", "step", "tool_started", "tool_finished", "warning", "approval_decided", "memory", "note", "steered"].includes(a.kind) ? [a] : [];
    }),
    id: event.id, seq: event.seq, pageSeq: store.requestMessages(event.id).at(-1)?.seq ?? event.seq, at: event.at, message: event.payload.text,
    attachments: (event.payload.attachments ?? []).map(viewOf),
    unrouted: (!turns.length && !dropped) || clarification?.state === "resuming",
    ...(dropped ? { dropped } : {}),
    question: question ? responseText(store, question) : null,
    clarification,
    target: chosen && goal ? {goal: {number: goal.number, title: goal.title}, task: {number: chosen.number, title: chosen.title}, chat: 1} : null,
    parts: all.filter(t => t.kind === "task").map(t => part(store, t, laneId)),
  };
}

/** The router's reason, saved when the turn was bound. */
function routeReason(store: LedgerStore, turnId: string): { reason?: string; routingThinking?: string } {
  const reason = (store.listEvents({ turnId, type: "turn_bound" })[0]?.payload as EventPayloads["turn_bound"] | undefined)?.reason;
  const thinking = (store.listEvents({ turnId, type: "routing_completed" })[0]?.payload as EventPayloads["routing_completed"] | undefined)?.thinking;
  return { ...(reason ? { reason } : {}), ...(thinking ? { routingThinking: thinking } : {}) };
}

function part(store: LedgerStore, t: Turn, laneId: string | null): HistoryPart {
  const interruption = store.interruption(t.id);
  const goal = store.requireGoal(t.goalId!);
  const task = store.requireTask(t.taskId!);
  return {
    turnId: t.id,
    projectTurn: t.projectTurn,
    status: t.status,
    goal: { number: goal.number, title: goal.title },
    task: { number: task.number, title: task.title },
    chat: t.chatId ? store.requireChat(t.chatId).ordinal : 1,
    lane: t.laneId ? store.requireLane(t.laneId).number : null,
    laneId: t.laneId ?? null,
    handedOff: laneId === null && t.laneId !== null,
    ...(laneId === null && t.laneId !== null ? { handoffReason: (store.listEvents({ turnId: t.id, type: "turn_moved_to_lane" }).at(-1)?.payload as { reason?: "busy_task" | "parallel" } | undefined)?.reason ?? "busy_task" } : {}),
    ...routeReason(store, t.id),
    // A stopped part shows its answer as far as it was written.
    answer: withoutSelectors(store, responseText(store, t) ?? interruption?.partial_answer ?? null),
    interrupted: interruption?.reason ?? null,
    stop: store.stopOf(t.id),
    toolCalls: store.evidenceForTurn(t.id).map((e) => ({ handle: e.handle, line: callLine(e.tool, e.input), status: e.status })),
  };
}

function responseText(store: LedgerStore, turn: Turn): string | null {
  return turn.responseEventId ? (store.getEvent(turn.responseEventId)!.payload as EventPayloads["assistant_response"]).text : null;
}

/** Every goal with its tasks, most recently updated first; `chatsGoal` is the goal standard mode shows as its plain chats. Notes are the agent's own words, shown with titles in place of selectors. */
export function goalsView(store: LedgerStore, chatsGoal: number | null = null) {
  return store.listGoals()
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((goal) => ({
      number: goal.number,
      title: goal.title,
      objective: goal.objective,
      note: withoutSelectors(store, goal.note),
      noteState: store.goalNoteState(goal.id),
      status: goal.status,
      general: goal.general,
      chats: goal.number === chatsGoal,
      workspace: goal.workspaceId ? (store.getWorkspace(goal.workspaceId)?.name ?? null) : null,
      updatedAt: goal.updatedAt,
      tasks: store.listTasks(goal.id).map((task) => ({ number: task.number, revision: task.revision, title: task.title, status: task.status, closed: closedBy(store, task), objective: task.objective, completionCriteria: task.completionCriteria, note: withoutSelectors(store, task.continuationNote), noteState: store.noteState(task.id), chats: Math.max(1, store.listChats(task.id).length), sessions: store.listChats(task.id).map(chat => ({ id: chat.id, sequence: chat.ordinal, continuationOf: chat.continuationOf, handoverRef: chat.handoverRef, compactions: chat.compactionCount, openedAt: chat.openedAt, closedAt: chat.closedAt, handover: chat.handoverRef ? store.historyRecord(task.id, Number(chat.handoverRef.replace("hc-", "")))?.content ?? null : null })), updatedAt: task.updatedAt, startedAt: task.startedAt })),
    }));
}

/** Who closed a task that is not open, and Socrates' reason when it did; null for an open task. */
function closedBy(store: LedgerStore, task: Task): { by: "user" | "socrates"; reason: string | null; at: string } | null {
  if (task.status === "open") return null;
  const source = store.statusSource(task.id);
  return source && source.status === task.status ? { by: source.by, reason: source.reason, at: source.at } : null;
}

export class FolderError extends Error {
  override name = "FolderError";
}

/**
 * Check a folder the user offers as a workspace: an existing directory, by
 * its real path, that is neither the whole disk, the home folder itself, nor
 * inside Socrates' own data folder.
 */
export function workspaceFolder(input: string, dataHome: string): string {
  if (!path.isAbsolute(input)) throw new FolderError("Give the folder's full path.");
  const real = folderPath(input);
  const home = realpathSync(homedir());
  if (real === path.parse(real).root || real === home) throw new FolderError("Choose a project folder, not the whole disk or your home folder.");
  const data = existsSync(dataHome) ? realpathSync(dataHome) : path.resolve(dataHome);
  if (real === data || real.startsWith(`${data}${path.sep}`)) throw new FolderError("That folder is Socrates' own data folder.");
  if (data.startsWith(`${real}${path.sep}`)) throw new FolderError("That folder contains Socrates' own data folder.");
  try { assertSeparateFromClassic(real); } catch { throw new FolderError("That folder belongs to Socrates 0.1. Choose a project folder."); }
  return real;
}

/** The workspace for a folder: the existing one with that path, or a new one named after it. */
export function workspaceFor(store: LedgerStore, folder: string): Workspace {
  const existing = store.listWorkspaces().find((w) => w.rootPath === folder);
  if (existing) return existing;
  const base = path.basename(folder) || "project";
  let name = base;
  for (let n = 2; store.findWorkspaceByName(name); n++) name = `${base}-${n}`;
  return store.createWorkspace(name, folder);
}

/** The visible subfolders of a folder, for choosing a workspace. */
export function listFolders(input: string | undefined): { path: string; parent: string | null; folders: { name: string; path: string }[] } {
  const dir = input ?? homedir();
  if (!path.isAbsolute(dir)) throw new FolderError("Give the folder's full path.");
  const real = folderPath(dir);
  let entries;
  try { entries = readdirSync(real, { withFileTypes: true }); }
  catch { throw new FolderError("That folder cannot be read. Choose an accessible folder."); }
  const folders = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => ({ name: e.name, path: path.join(real, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, FOLDER_LIST_MAX);
  const parent = path.dirname(real);
  return { path: real, parent: parent === real ? null : parent, folders };
}

function folderPath(input: string): string {
  try {
    if (statSync(input).isDirectory()) return realpathSync(input);
  } catch {}
  throw new FolderError("That folder does not exist.");
}

/** What is archived, for the Archived list: goals, and chats whose goal is not archived, newest first. */
export function archivedView(store: LedgerStore) {
  const { goals, tasks } = store.listArchived();
  return {
    goals: goals.map((g) => ({ number: g.number, title: g.title, archivedAt: g.archivedAt!, chats: store.listTasks(g.id, { includeArchived: true }).length })),
    tasks: tasks.map(({ task, goal }) => {
      const archive = store.listEvents({ taskId: task.id, type: "task_archived" }).at(-1)?.payload as { source?: string; months?: number } | undefined;
      return { goal: { number: goal.number, title: goal.title }, number: task.number, title: task.title, archivedAt: task.archivedAt!, archiveReason: archive?.source === "inactivity" ? `Inactive for ${archive.months} months` : null };
    }),
  };
}

/** One memory as the Memory page shows it (architecture/server.md, "Memory"). */
export interface MemoryView {
  number: number;
  handle: string;
  kind: MemoryKind;
  text: string;
  by: MemoryAuthor;
  /** Null: it applies everywhere. */
  goal: { number: number; title: string; /** Its memory folder, under memory/ in the data folder. */ folder: string } | null;
  /** Where it was said, or null for one added on the page. */
  source: (Place & { at: string }) | null;
  createdAt: string;
  updatedAt: string;
  /** Shown to the agent in every request (in its goal, for a goal's own), within the 500-token budget. */
  alwaysOn: boolean;
  /** How often it was offered beyond the always-on part (as a candidate, or found by a search), and when last. */
  uses: number;
  lastUsedAt: string | null;
}

/** Every memory, newest first. */
export function memoriesView(store: LedgerStore): MemoryView[] {
  const memories = store.listMemories();
  const always = new Set(store.profileMemories(null).map((m) => m.id));
  for (const goalId of new Set(memories.flatMap((m) => (m.goalId ? [m.goalId] : [])))) {
    for (const m of store.profileMemories(goalId)) if (m.goalId) always.add(m.id);
  }
  return memories.map((m) => {
    const goal = m.goalId ? store.requireGoal(m.goalId) : null;
    const place = m.sourceTurnId ? placeOf(store, m.sourceTurnId) : null;
    return {
      number: m.number,
      handle: m.handle,
      kind: m.kind,
      text: m.text,
      by: m.by,
      goal: goal ? { number: goal.number, title: goal.title, folder: memoryFolder(goal) } : null,
      source: place ? { ...place, at: store.requireTurn(m.sourceTurnId!).createdAt } : null,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
      alwaysOn: always.has(m.id),
      uses: m.uses,
      lastUsedAt: m.lastUsedAt,
    };
  });
}

/** A goal's or one task's work memory: its index and its topics, newest first. */
export interface WorkMemoryPart {
  /** Its folder under the memory folder, such as goals/g4-socrates/tasks/t2-routing. */
  folder: string;
  index: string | null;
  topics: { name: string; text: string; updatedAt: string }[];
  updatedAt: string;
}

/** One goal's work memory as Settings > Memory shows it (architecture/server.md, "Memory"). */
export interface WorkMemoryGoalView {
  goal: { number: number; title: string; general: boolean };
  /** The goal's own memory, or null when only its tasks hold some. */
  own: WorkMemoryPart | null;
  tasks: (WorkMemoryPart & { task: { number: number; title: string } })[];
  updatedAt: string;
}

/** Every goal's work memory, then each task's inside it; the goal or task updated last comes first. */
export function workMemoryView(store: LedgerStore): WorkMemoryGoalView[] {
  const newest = <T extends { updatedAt: string }>(list: T[]) => list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const part = (folder: string, entries: WorkMemoryEntry[]): WorkMemoryPart => ({
    folder,
    index: entries.find((e) => e.name === null)?.text ?? null,
    topics: newest(entries.flatMap((e) => (e.name === null ? [] : [{ name: e.name, text: e.text, updatedAt: e.updatedAt }]))),
    updatedAt: entries.map((e) => e.updatedAt).sort().at(-1)!,
  });
  return newest(store.listWorkMemoryGoals().flatMap((goalId) => {
    const goal = store.getGoal(goalId);
    if (!goal) return [];
    const entries = store.listWorkMemory(goalId);
    const own = entries.filter((e) => e.taskId === null);
    const tasks = [...new Set(entries.flatMap((e) => (e.taskId ? [e.taskId] : [])))].flatMap((taskId) => {
      const task = store.getTask(taskId);
      return task ? [{ ...part(memoryFolder(goal, task), entries.filter((e) => e.taskId === taskId)), task: { number: task.number, title: task.title } }] : [];
    });
    const ownPart = own.length ? part(memoryFolder(goal), own) : null;
    if (!ownPart && !tasks.length) return [];
    return [{
      goal: { number: goal.number, title: goal.title, general: goal.general },
      own: ownPart,
      tasks: newest(tasks),
      updatedAt: [ownPart?.updatedAt ?? "", ...tasks.map((t) => t.updatedAt)].sort().at(-1)!,
    }];
  }));
}
