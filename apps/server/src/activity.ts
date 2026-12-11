import type { EventPayloads, MemoryKind, StoredEvent, TurnStop } from "@socrates/contracts";
import { callLine } from "@socrates/retrieval";
import { MID_WORK_JOTS } from "@socrates/tools";
import { type Clarification, type LedgerStore, withoutSelectors } from "@socrates/store";
import { type AttachmentView, viewOf } from "./attachments";
import { type CallView, type ResultView, describeCall, describeResult } from "./calls";

const STEP_TEXT_CHARS = 4_000;
/** The model's thinking is shown up to this many characters; some models think at great length. */
export const THINKING_CHARS = 20_000;

/** What happened, for the web app (architecture/server.md, "Live activity"). */
export type ActivityBody =
  | { kind: "message"; text: string; attachments: AttachmentView[]; requestId?: string; target?: Place }
  /** `messageSeq`: the message the turn answers, so chats working at once each find their own question. */
  | { kind: "routed"; turnId: string; messageSeq: number | null; projectTurn: number; goal: { number: number; title: string }; task: { number: number; title: string }; /** Which chat of the task, from 1. */ chat: number; lane: number | null; /** For a redo: where the question was first asked. */ redoneFrom?: Place; clarification?: Clarification; /** The router's reason for this place, written for the user. */ reason?: string }
  /** The turn's question was asked again in another task (`to`); the turn is set aside. */
  | { kind: "redone"; turnId: string; to: Place }
  /** Memory changed in this turn: saved by its answer, or changed later from the Memory page (on the entry's source turn). */
  | { kind: "memory"; turnId: string; change: "saved" | "edited" | "forgotten"; memory: { handle: string; number: number; text: string; kind: MemoryKind; everywhere: boolean } }
  /** The turn's step after the answer wrote (or removed) one of the project's notes: shown under the answer. */
  | { kind: "note"; turnId: string; change: "saved" | "removed"; note: { level: "task" | "goal"; name: string; title: string } }
  | { kind: "question"; turnId: string; text: string; clarification?: Clarification }
  | { kind: "clarification_changed"; turnId: string; clarification: Clarification }
  /** `text`: narration before tool calls, or "" when the step only thought; `thinking`: the model's readable thinking, or null. */
  | { kind: "step"; turnId: string; text: string; thinking: string | null; thinkingTruncated: boolean }
  /** `call`: the call in plain words; `line`: its one-line form, as memory search knows it. */
  | { kind: "tool_started"; turnId: string; task: string; handle: string; line: string; call: CallView }
  /** `result`: what the call returned, in a form to read: output, matches, a diff. */
  | { kind: "tool_finished"; turnId: string; task: string; handle: string; status: "ok" | "error"; result: ResultView }
  | { kind: "answer"; turnId: string; text: string }
  | { kind: "finished"; turnId: string; status: "completed" | "interrupted"; reason: EventPayloads["turn_interrupted"]["reason"] | null; partial?: string | null; /** Why a completed turn ended (a limit means it can be continued). */ stop?: TurnStop | null }
  | { kind: "handed_off"; turnId: string; lane: number; laneId: string; goal: { number: number; title: string }; task: { number: number; title: string }; /** Handed to the lane working its task, or placed beside a busy main conversation. */ reason: "busy_task" | "parallel" }
  /** A later message for the turn's task was folded into it while it ran; `steeredTurnId` is that message's own turn. */
  | { kind: "steered"; turnId: string; steeredTurnId: string; steeredSeq: number | null; text: string }
  | { kind: "lane"; laneId: string; number: number; state: "opened" | "closed" }
  | { kind: "approval_decided"; turnId: string | null; granted: boolean; detail: string; handle: string | null }
  | { kind: "warning"; turnId: string | null; detail: string }
  | { kind: "ledger" };

/** A chat as the page names it: its goal, its task, and which chat of the task. */
export interface Place {
  goal: { number: number; title: string };
  task: { number: number; title: string };
  chat: number;
}

export function placeOf(store: LedgerStore, turnId: string): Place | null {
  const turn = store.getTurn(turnId);
  if (!turn?.goalId || !turn.taskId) return null;
  const goal = store.requireGoal(turn.goalId);
  const task = store.requireTask(turn.taskId);
  return { goal: { number: goal.number, title: goal.title }, task: { number: task.number, title: task.title }, chat: turn.chatId ? store.requireChat(turn.chatId).ordinal : 1 };
}

/** Every activity carries its event's sequence number, time, and conversation: "main" or a lane id. */
export interface OriginalRequest { id: string; seq: number; at: string; message: string; attachments: AttachmentView[] }
export type Activity = { seq: number; at: string; conversation: string; requestSeq?: number; original?: OriginalRequest } & ActivityBody;

const LEDGER_EVENTS = new Set(["task_status_set", "goal_status_set", "goal_created", "task_created", "task_revised", "goal_note_revised", "goal_workspace_bound", "anchor_revised", "goal_renamed", "task_renamed", "goal_archived", "goal_restored", "task_archived", "task_restored"]);

/**
 * One event as an activity, or null for events the app does not show. A
 * turn's activities belong to the conversation the turn runs in now; the
 * handoff itself belongs to the main conversation, where it was sent.
 */
export function activityOf(store: LedgerStore, event: StoredEvent): Activity | null {
  const turn = event.turn_id ? store.getTurn(event.turn_id) : null;
  const conversation = turn?.laneId ?? "main";
  const request = turn ? store.requestRoot(turn.userEventId) : null;
  const original = request ? {id: request.id, seq: request.seq, at: request.at, message: request.payload.text, attachments: (request.payload.attachments ?? []).map(viewOf)} : undefined;
  const base = { seq: event.seq, at: event.at, conversation, ...(request ? {requestSeq: request.seq} : {}) };
  const selector = () => {
    const task = store.requireTask(event.task_id!);
    return `g${store.requireGoal(task.goalId).number}/t${task.number}`;
  };
  switch (event.type) {
    case "user_message": {
      const p = event.payload as EventPayloads["user_message"];
      const root = store.requestRoot(event.id);
      const clarificationId = p.reply_to ?? (root.id !== event.id ? store.requestTurns(root.id).find(t => t.kind === "clarification")?.id : null);
      if (clarificationId) {
        const q = store.clarification(clarificationId);
        return {...base, conversation: q.conversation, requestSeq: root.seq, original: {id: root.id, seq: root.seq, at: root.at, message: root.payload.text, attachments: (root.payload.attachments ?? []).map(viewOf)}, kind: "clarification_changed", turnId: clarificationId, clarification: q};
      }
      const chosen = p.chosen_task_id ? store.getTask(p.chosen_task_id) : null;
      const goal = chosen ? store.getGoal(chosen.goalId) : null;
      return { ...base, at: root.at, requestId: event.id, ...(chosen && goal ? {target: {goal: {number: goal.number, title: goal.title}, task: {number: chosen.number, title: chosen.title}, chat: 1}} : {}), conversation: p.lane_id ?? "main", kind: "message", text: p.text, attachments: (p.attachments ?? []).map(viewOf) };
    }
    case "turn_bound": {
      if (!turn?.goalId || !turn.taskId) return null;
      const goal = store.requireGoal(turn.goalId);
      const task = store.requireTask(turn.taskId);
      const q = request ? store.requestTurns(request.id).find(t => t.kind === "clarification") : null;
      const first = store.redoOf(turn.id);
      const redoneFrom = first ? placeOf(store, first.id) : null;
      return { ...base, kind: "routed", turnId: turn.id, ...(q ? {clarification: store.clarification(q.id)} : {}), messageSeq: request?.seq ?? null, ...(request?.id !== turn.userEventId && original ? {original} : {}), projectTurn: turn.projectTurn, goal: { number: goal.number, title: goal.title }, task: { number: task.number, title: task.title }, chat: turn.chatId ? store.requireChat(turn.chatId).ordinal : 1, lane: turn.laneId ? store.requireLane(turn.laneId).number : null, ...(redoneFrom ? { redoneFrom } : {}), ...((event.payload as EventPayloads["turn_bound"]).reason ? { reason: (event.payload as EventPayloads["turn_bound"]).reason } : {}) };
    }
    case "turn_redone": {
      const to = placeOf(store, (event.payload as EventPayloads["turn_redone"]).redo_turn_id);
      return turn && to ? { ...base, kind: "redone", turnId: turn.id, to } : null;
    }
    case "memory_saved":
    case "memory_edited":
    case "memory_forgotten": {
      const p = event.payload as EventPayloads["memory_forgotten"] & Partial<EventPayloads["memory_edited"]>;
      const memory = store.getMemory(p.memory_id);
      if (!turn || !memory) return null;
      const change = event.type === "memory_saved" ? "saved" : event.type === "memory_edited" ? "edited" : "forgotten";
      return { ...base, kind: "memory", turnId: turn.id, change, memory: { handle: memory.handle, number: memory.number, text: p.text ?? memory.text, kind: p.kind ?? memory.kind, everywhere: !memory.goalId } };
    }
    case "work_memory_written": {
      // Notes Socrates wrote for this turn; the jots waiting to be filed and the user's own removals are not announced.
      const p = event.payload as EventPayloads["work_memory_written"];
      if (!turn || !p.level || p.target !== "topic" || !p.name || p.name === MID_WORK_JOTS || p.by === "user") return null;
      const first = (p.text ?? "").split("\n").find((line) => line.trim())?.replace(/^#+\s*/, "").trim();
      return { ...base, kind: "note", turnId: turn.id, change: p.text === null ? "removed" : "saved", note: { level: p.level, name: p.name, title: (first || p.name.replace(/-/g, " ")).slice(0, 120) } };
    }
    case "agent_message": {
      const p = event.payload as EventPayloads["agent_message"];
      // Narration before tool calls and the model's thinking; the final answer arrives as `answer`.
      const narration = p.phase === "work" && p.response.toolCalls.length ? withoutSelectors(store, p.response.text.trim()) : "";
      const thinking = withoutSelectors(store, p.response.reasoning?.trim() ?? "");
      if ((!narration && !thinking) || !turn) return null;
      return { ...base, kind: "step", turnId: turn.id, text: narration.slice(0, STEP_TEXT_CHARS), thinking: thinking ? thinking.slice(0, THINKING_CHARS) : null, thinkingTruncated: thinking.length > THINKING_CHARS };
    }
    case "tool_called": {
      const p = event.payload as EventPayloads["tool_called"];
      if (!turn) return null;
      const commandOf = (outputId: string) => {
        const started = turn.taskId && store.listEvents({ taskId: turn.taskId, type: "terminal_started" }).find((e) => (e.payload as EventPayloads["terminal_started"]).output_id === outputId);
        return started ? (started.payload as EventPayloads["terminal_started"]).command : null;
      };
      return { ...base, kind: "tool_started", turnId: turn.id, task: selector(), handle: p.handle, line: callLine(p.tool, p.input), call: describeCall(p.tool, p.input, commandOf) };
    }
    case "tool_completed": {
      const p = event.payload as EventPayloads["tool_completed"];
      if (!turn) return null;
      return { ...base, kind: "tool_finished", turnId: turn.id, task: selector(), handle: p.handle, status: p.status, result: describeResult(p.tool, p) };
    }
    case "assistant_response": {
      if (!turn) return null;
      // A task's answer names work by its title, never by a selector the model let slip.
      const said = (event.payload as EventPayloads["assistant_response"]).text;
      const text = turn.kind === "clarification" ? said : withoutSelectors(store, said);
      return turn.kind === "clarification" ? { ...base, kind: "question", turnId: turn.id, text, clarification: store.clarification(turn.id), ...(original ? {original} : {}) } : { ...base, kind: "answer", turnId: turn.id, text };
    }
    case "clarification_cancelled":
    case "clarification_reply_failed":
      return turn ? {...base, kind: "clarification_changed", turnId: turn.id, clarification: store.clarification(turn.id), ...(original ? {original} : {})} : null;
    case "turn_completed":
      return turn?.kind === "task" ? { ...base, kind: "finished", turnId: turn.id, status: "completed", reason: null, stop: (event.payload as EventPayloads["turn_completed"]).stop ?? null } : null;
    case "turn_interrupted": {
      // A stopped answer keeps what had been written.
      const p = event.payload as EventPayloads["turn_interrupted"];
      return turn ? { ...base, kind: "finished", turnId: turn.id, status: "interrupted", reason: p.reason, partial: withoutSelectors(store, p.partial_answer ?? null) } : null;
    }
    case "turn_moved_to_lane": {
      const p = event.payload as EventPayloads["turn_moved_to_lane"];
      const goal = store.requireGoal(turn!.goalId!);
      const task = store.requireTask(turn!.taskId!);
      return { ...base, conversation: "main", kind: "handed_off", turnId: event.turn_id!, lane: store.requireLane(p.lane_id).number, laneId: p.lane_id, goal: { number: goal.number, title: goal.title }, task: { number: task.number, title: task.title }, reason: p.reason ?? "busy_task" };
    }
    case "turn_steered": {
      if (!turn) return null;
      const p = event.payload as EventPayloads["turn_steered"];
      const steered = store.getEvent(p.user_event_id);
      return { ...base, kind: "steered", turnId: turn.id, steeredTurnId: p.steered_turn_id, steeredSeq: steered ? store.requestRoot(steered.id).seq : null, text: p.text };
    }
    case "lane_opened":
    case "lane_reopened":
    case "lane_closed": {
      const laneId = (event.payload as EventPayloads["lane_opened"]).lane_id;
      return { ...base, conversation: laneId, kind: "lane", laneId, number: store.requireLane(laneId).number, state: event.type === "lane_closed" ? "closed" : "opened" };
    }
    case "approval_decided": {
      const p = event.payload as EventPayloads["approval_decided"];
      return { ...base, kind: "approval_decided", turnId: turn?.id ?? null, granted: p.granted, detail: p.detail, handle: p.handle ?? null };
    }
    case "agent_warning":
      return { ...base, kind: "warning", turnId: turn?.id ?? null, detail: (event.payload as EventPayloads["agent_warning"]).detail };
    default:
      return LEDGER_EVENTS.has(event.type) ? { ...base, kind: "ledger" } : null;
  }
}
