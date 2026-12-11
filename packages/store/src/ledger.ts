import type { LedgerQueryInput } from "@socrates/contracts";
import { LEDGER_QUERY_DEFAULT_LIMIT } from "@socrates/contracts";
import { zonedParts } from "@socrates/shared";
import type { Goal, LedgerStore, Task, TaskWithGoal } from "./store";

/** Permanent selectors for the model and the harness, never for the user (agent-harness.md, "Selectors stay inside"). */
export const goalSelector = (goal: Pick<Goal, "number">): string => `g${goal.number}`;
export const taskSelector = (goal: Pick<Goal, "number">, task: Pick<Task, "number">): string => `g${goal.number}/t${task.number}`;

export function parseGoalSelector(value: string): number | null {
  const m = /^g(\d+)$/i.exec(value.trim());
  return m ? Number(m[1]) : null;
}

export function parseTaskSelector(value: string): { goal: number; task: number } | null {
  const m = /^g(\d+)\/t(\d+)$/i.exec(value.trim());
  return m ? { goal: Number(m[1]), task: Number(m[2]) } : null;
}

/**
 * A selector inside prose: a task's (`g4/t5`, with an evidence handle after it
 * or not), a goal's (`g4`) or a run of goals (`g1-g4`); alone or in backticks,
 * never part of a path or a longer word.
 */
const SELECTOR_IN_PROSE = /(`?)(?<![\w/.-])g(\d+)(?:\/t(\d+)(?:\/e\d+)?|\s?[-–]\s?g(\d+))?(?![\w/])\1/g;
/** The start of a selector at the very end of text that is still arriving. */
const SELECTOR_ARRIVING = /`?(?<![\w/.-])g\d+(?:\/(?:t\d*(?:\/(?:e\d*)?)?)?|\s?[-–]\s?(?:g\d*)?)?$/;
const FENCED_CODE = /(```[\s\S]*?(?:```|$))/;
/** One selector in a list of them, and what joins a list. */
const LISTED = String.raw`g\d+(?:\/t\d+)?(?:\s?[-–]\s?g\d+)?(?![\w/])`;
const JOINS = String.raw`(?:\s*(?:,|and|or|&|\/))+\s*`;
/**
 * A goal's selector alone is two ordinary characters (a chess square, a machine
 * type), so it is taken for a goal only where the words around it say so: in
 * brackets by itself or in a list of selectors, after "goal" or "goals", after
 * "belongs to", "part of", "under", "inside" or "within", before "goal" or
 * "note", or in a list beside a task's selector.
 */
const GOAL_BEFORE = [
  new RegExp(String.raw`[(\[]\s*(?:${LISTED}${JOINS})*$`),
  new RegExp(String.raw`\bgoals?:?\s+(?:${LISTED}${JOINS})*$`, "i"),
  /\b(?:belong(?:s|ed|ing)? to|part of|under|inside|within)\s+$/i,
];
const BRACKET_AFTER = new RegExp(String.raw`^\s*(?:${JOINS}${LISTED}\s*)*[)\]]`);
const GOAL_AFTER = /^\s+(?:goals?|notes?)\b/i;
const LISTED_BEFORE = new RegExp(String.raw`(?:${LISTED}${JOINS})+$`);
const LISTED_AFTER = new RegExp(String.raw`^(?:${JOINS}${LISTED})+`);

type Titles = Pick<LedgerStore, "getGoalByNumber" | "getTaskByNumber">;

/**
 * Words a model wrote, as the user reads them (agent-harness.md, "Selectors
 * stay inside"). Selectors are for the model and the harness: the prompt tells
 * the agent to name work by its title, and this is the net under that rule. A
 * selector of a task or goal that exists becomes its title in quotation marks;
 * anything else, code blocks and code spans stay as written. The ledger keeps
 * the original text: this is applied only where text leaves for the page.
 * `arriving` holds back a selector that the end of a draft has only begun.
 */
export function withoutSelectors<T extends string | null>(store: Titles, text: T, options: { arriving?: boolean } = {}): T {
  return (text === null ? null : rewrite(store, text, options.arriving ?? false)) as T;
}

function rewrite(store: Titles, text: string, arriving: boolean): string {
  if (!/g\d/.test(text)) return text;
  const parts = text.split(FENCED_CODE);
  const last = parts.length - 1;
  // An odd part is a code block; a draft's last part may end inside a selector.
  if (arriving && last % 2 === 0) parts[last] = parts[last]!.replace(SELECTOR_ARRIVING, "");
  return parts.map((part, i) => i % 2 ? part : part.replace(SELECTOR_IN_PROSE, (whole: string, tick: string, g: string, t: string | undefined, to: string | undefined, at: number) => {
    const before = part.slice(0, at);
    const after = part.slice(at + whole.length);
    // Part of a longer name (g1/t1-old, g5.xlarge), or inside a code span that holds more than the selector.
    if (/^[.-]\w/.test(after) || (!tick && (before.split("`").length - 1) % 2)) return whole;
    const goal = store.getGoalByNumber(Number(g));
    if (!goal) return whole;
    if (t !== undefined) {
      const task = store.getTaskByNumber(goal.id, Number(t));
      return task ? `“${task.title}”` : whole;
    }
    const beside = `${LISTED_BEFORE.exec(before)?.[0] ?? ""}${LISTED_AFTER.exec(after)?.[0] ?? ""}`;
    if (!tick && !beside.includes("/t") && !GOAL_AFTER.test(after) && !GOAL_BEFORE.some((cue, n) => cue.test(before) && (n > 0 || BRACKET_AFTER.test(after)))) return whole;
    if (to === undefined) return `“${goal.title}”`;
    const end = store.getGoalByNumber(Number(to));
    return end ? `“${goal.title}” to “${end.title}”` : whole;
  })).join("");
}

const STOPWORDS = new Set(
  (
    "a an and are as at be been but by can could did do does doing for from had has have hey hi how i if in into is it its " +
    "just let lets let's me my of on or our please so that the their them then there these this those to up us was we were " +
    "what when where which who why will with would you your yes no ok okay now again also go get got make want need some any " +
    "about thing things one today yesterday tomorrow"
  ).split(" "),
);

/**
 * Turn free text into a safe FTS5 OR-expression of its significant words.
 * Each term is quoted, so user text can never inject FTS syntax.
 */
export function toFtsQuery(text: string, maxTerms = 24): string {
  return significantTerms(text, maxTerms).map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
}

/** The distinct significant words of free text, lowercased, stopwords removed. */
export function significantTerms(text: string, maxTerms = 24): string[] {
  const terms: string[] = [];
  for (const raw of text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_-]*/gu) ?? []) {
    const term = raw.replace(/^[-_]+|[-_]+$/g, "");
    if (term.length < 2 || STOPWORDS.has(term) || terms.includes(term)) continue;
    terms.push(term);
    if (terms.length >= maxTerms) break;
  }
  return terms;
}

/** A ledger row as the router and the working agent see it. Metadata only, never message bodies. */
export interface LedgerRow {
  date: string;
  workspace: string | null;
  goalSelector: string;
  goalTitle: string;
  taskSelector: string;
  taskTitle: string;
  objective: string;
  status: string;
  note: string | null;
}

export function toLedgerRow(item: TaskWithGoal, timeZone: string): LedgerRow {
  return {
    date: zonedParts(new Date(item.task.updatedAt), timeZone).date,
    workspace: item.workspace?.name ?? null,
    goalSelector: goalSelector(item.goal),
    goalTitle: item.goal.title,
    taskSelector: taskSelector(item.goal, item.task),
    taskTitle: item.task.title,
    objective: item.task.objective,
    status: item.task.status,
    note: item.task.continuationNote,
  };
}

export function excerpt(text: string | null, max = 120): string {
  if (!text) return "";
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

/** One line, in the same shape as the router's activity notepad. */
export function renderLedgerRow(row: LedgerRow): string {
  const ws = (row.workspace ?? "—").padEnd(12);
  const note = row.note ? ` — ${excerpt(row.note)}` : "";
  return `${row.date}  ${ws} ${row.goalSelector} ${row.goalTitle} · ${row.taskSelector} ${row.taskTitle} — ${row.status}${note}`;
}

export class LedgerQueryError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly correction: string,
  ) {
    super(message);
    this.name = "LedgerQueryError";
  }
}

/**
 * Execute the router's structured `ledger_query` filter form. Never freeform
 * SQL: every filter maps to a fixed, parameterized predicate.
 */
export function runLedgerQuery(store: LedgerStore, input: LedgerQueryInput, timeZone: string): LedgerRow[] {
  const limit = input.limit ?? LEDGER_QUERY_DEFAULT_LIMIT;
  if (input.from && input.to && input.from > input.to) {
    throw new LedgerQueryError("invalid_range", `from (${input.from}) is after to (${input.to}).`, "Swap the dates or widen the range.");
  }

  let items: Iterable<TaskWithGoal>;
  if (input.match) {
    const fts = toFtsQuery(input.match);
    if (!fts) {
      throw new LedgerQueryError("empty_match", "match contains no searchable words.", "Use distinctive words such as a project or feature name.");
    }
    // Page internally until the scoped result limit is satisfied. A dense
    // unrelated workspace must never hide an older or lower-scored match.
    items = (function* () {
      const seen = new Set<string>();
      for (let offset = 0; ; offset += 200) {
        const hits = store.searchLedger(fts, 200, offset);
        for (const hit of hits) {
          const ids = hit.entity === "task" ? [hit.entityId] : store.listTasks(hit.goalId).map(t => t.id);
          for (const id of ids) {
            if (seen.has(id)) continue;
            seen.add(id);
            yield store.taskWithGoal(id);
          }
        }
        if (hits.length < 200) break;
      }
    })();
  } else {
    items = store.allTasks();
  }

  const goalFilter = input.goal?.trim();
  const goalNumber = goalFilter ? parseGoalSelector(goalFilter) : null;
  const taskFilter = input.task?.trim();
  const taskSel = taskFilter ? parseTaskSelector(taskFilter) : null;
  const status = input.status ?? "any";

  const rows: LedgerRow[] = [];
  for (const item of items) {
    const row = toLedgerRow(item, timeZone);
    if (input.from && row.date < input.from) continue;
    if (input.to && row.date > input.to) continue;
    if (status !== "any" && item.task.status !== status) continue;
    if (input.workspace && (item.workspace?.name.toLowerCase() ?? "") !== input.workspace.toLowerCase()) continue;
    if (goalFilter) {
      if (goalNumber !== null ? item.goal.number !== goalNumber : !item.goal.title.toLowerCase().includes(goalFilter.toLowerCase())) {
        continue;
      }
    }
    if (taskFilter) {
      if (taskSel) {
        if (item.goal.number !== taskSel.goal || item.task.number !== taskSel.task) continue;
      } else if (!item.task.title.toLowerCase().includes(taskFilter.toLowerCase())) continue;
    }
    rows.push(row);
    if (rows.length >= limit) break;
  }
  return rows;
}
