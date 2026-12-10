import { SUMMARY_MAX_TOKENS } from "@socrates/contracts";

/**
 * The one universal context budget (agent-harness.md, "Token budget and
 * trigger points"). Every value is an absolute token count; production uses
 * the defaults, and tests and evaluations shrink them to exercise compaction
 * cheaply.
 */
export interface ContextBudgets {
  /** Compaction runs before a request at or above this calibrated size. */
  trigger: number;
  /** Compaction continues until the request is at or below this size. */
  target: number;
  /** No request is ever sent at or above this size. */
  ceiling: number;
  /** Newest completed turns kept exactly as attached when a checkpoint is written. */
  verbatimWindow: number;
  /** Newest tool calls of the current turn kept intact when it is linearized. */
  intactWindow: number;
  /** Turn N−1 is fitted to this size. */
  previousTurn: number;
  /** A checkpoint or handover capsule as rendered in the prompt. */
  summaryMax: number;
  /** `<RETRIEVED_HISTORY>` in total. */
  retrievedMax: number;
  /** `<PROJECT_CONTEXT>` in total. */
  projectContextMax: number;
  /** A chat holds at most this many compactions; the next trigger rolls it over. */
  maxCompactionsPerChat: number;
  /** General's chronological cross-day history in total. */
  generalHistory: number;
}

export const DEFAULT_BUDGETS: ContextBudgets = {
  trigger: 160_000,
  target: 80_000,
  ceiling: 180_000,
  verbatimWindow: 30_000,
  intactWindow: 30_000,
  previousTurn: 20_000,
  summaryMax: SUMMARY_MAX_TOKENS,
  retrievedMax: 8_000,
  projectContextMax: 3_000,
  maxCompactionsPerChat: 5,
  generalHistory: 30_000,
};

/** The context limit Socrates was built and measured at: the default ceiling. */
export const DEFAULT_CONTEXT_TOKENS = DEFAULT_BUDGETS.ceiling;
/** The smallest and largest ceilings a user may choose (Settings > Context). */
export const MIN_CONTEXT_TOKENS = 40_000;
export const MAX_CONTEXT_TOKENS = 1_000_000;

/**
 * The budgets for a chosen ceiling (agent-harness.md, "Context limit"): the
 * same policy scaled, so compaction still runs at 8/9 of the ceiling and
 * compacts to 4/9 of it, and every window keeps its share. Three sizes stay
 * put: a checkpoint's size is written into the compactor's prompt, and
 * recalled history and project context never grow past their defaults.
 */
export function scaleBudgets(ceiling: number): ContextBudgets {
  const limit = Math.min(MAX_CONTEXT_TOKENS, Math.max(MIN_CONTEXT_TOKENS, Math.round(ceiling)));
  const share = (value: number) => Math.round((value * limit) / DEFAULT_BUDGETS.ceiling);
  const d = DEFAULT_BUDGETS;
  return {
    trigger: share(d.trigger),
    target: share(d.target),
    ceiling: limit,
    verbatimWindow: share(d.verbatimWindow),
    intactWindow: share(d.intactWindow),
    previousTurn: share(d.previousTurn),
    summaryMax: d.summaryMax,
    retrievedMax: Math.min(d.retrievedMax, share(d.retrievedMax)),
    projectContextMax: Math.min(d.projectContextMax, share(d.projectContextMax)),
    maxCompactionsPerChat: d.maxCompactionsPerChat,
    generalHistory: share(d.generalHistory),
  };
}
