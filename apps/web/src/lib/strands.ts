import { type Exchange, type Model, handedAway } from "./model";
import { type OwnerTone, laneTone } from "./terminals";
import type { TerminalView } from "./types";
import { type ToolStep, callVerb } from "./work";

/**
 * The board (architecture/web.md, "Strands"): every strand of work beside the
 * main conversation, from what the page already knows. A strand is the main
 * conversation while it works, or a lane that is working, waiting, or finished
 * recently; the row is empty when main works alone, so the canvas looks as it
 * always did.
 */
export interface Strand {
  /** "main" or the lane's id. */
  conversation: string;
  /** "Main", or "Lane 2". */
  label: string;
  /** The task it works on, once routed. */
  title: string | null;
  /** The question it is working on, or worked on last. */
  message: string;
  status: "working" | "waiting" | "done" | "stopped";
  /** What it is doing now: its latest tool call in plain words, or null. */
  step: string | null;
  /** When its work started (working) or ended. */
  at: string;
  running: boolean;
  waitingForApproval: boolean;
  /** A finished lane can be closed from the row. */
  closable: boolean;
  /** Its colour, which its terminals' tabs share. */
  tone: OwnerTone;
}

/** The running terminals a strand started, oldest first: the chip's terminal count opens the first. */
export function strandTerminals(s: Pick<Strand, "conversation">, terminals: TerminalView[]): TerminalView[] {
  return terminals.filter((t) => t.status === "running" && t.owner?.by === "agent" && (s.conversation === "main" ? t.owner.strand === "main" : t.owner.lane?.id === s.conversation));
}

/** A finished lane stays on the board this long after its last activity. */
export const STRAND_RECENT_MS = 30 * 60_000;

/** `general`: whether a goal number is General, whose day task every question of the day shares. */
export function strands(model: Model, now = Date.now(), general: (goal: number) => boolean = () => false): Strand[] {
  const chipTitle = (e: Exchange): string | null => (e.route && !general(e.route.goal.number) ? e.route.task.title : null);
  const lanes = model.live?.lanes ?? [];
  const out: Strand[] = [];
  for (const lane of lanes) {
    const latest = (model.conversations[lane.id] ?? []).at(-1);
    if (!latest) continue;
    const status = lane.waitingForApproval ? "waiting" : lane.running ? "working" : stateOf(latest);
    if (status === null) continue;
    const at = latest.lastAt ?? latest.at;
    if (!lane.running && !lane.waitingForApproval && now - Date.parse(at) > STRAND_RECENT_MS) continue;
    out.push({ conversation: lane.id, label: `Lane ${lane.number}`, title: chipTitle(latest), message: latest.message, status, step: latestStep(latest), at: status === "working" || status === "waiting" ? latest.at : at, running: lane.running, waitingForApproval: lane.waitingForApproval, closable: !lane.running && !lane.waitingForApproval, tone: laneTone(lane.number) });
  }
  // Main alone, working, is not a board: the row shows only when there is something beside it.
  if (!out.length) return out;
  const asked = model.conversations.main ?? [];
  // A question main handed whole to a lane is that lane's work: main's chip shows the newest one main answers itself.
  const main = asked.findLast((e) => e.state === "working" || e.state === "sending" || e.state === "waiting") ?? asked.findLast((e) => !handedAway(e));
  const status = main ? (main.state === "working" || main.state === "sending" ? "working" : main.state === "waiting" ? "waiting" : stateOf(main)) : null;
  if (main && status) {
    out.unshift({ conversation: "main", label: "Main", title: chipTitle(main), message: main.message, status, step: latestStep(main), at: main.at, running: status === "working", waitingForApproval: status === "waiting", closable: false, tone: "main" });
  } else if (!main && asked.length) {
    // Everything asked in main went to lanes: the chip still leads back to it, named Main.
    out.unshift({ conversation: "main", label: "Main", title: null, message: "", status: "done", step: null, at: asked.at(-1)!.at, running: false, waitingForApproval: false, closable: false, tone: "main" });
  }
  return out;
}

function stateOf(e: Exchange): Strand["status"] | null {
  if (e.state === "done") return "done";
  if (e.state === "stopped" || e.state === "failed") return "stopped";
  if (e.state === "working" || e.state === "sending") return "working";
  if (e.state === "waiting") return "waiting";
  return null;
}

/** The latest tool call of an exchange as one line ("Reading hero.css"), or null. */
function latestStep(e: Exchange): string | null {
  const step = e.steps.findLast((s): s is ToolStep => s.kind === "tool");
  if (!step) return null;
  return `${callVerb(step)} ${step.call.target}`.trim();
}
