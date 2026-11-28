import { abortable } from "@socrates/shared";
import {
  type AskUserInput,
  type Effort,
  type EventPayloads,
  LEDGER_QUERY_MAX_CALLS,
  LedgerQueryInput,
  type ModelClient,
  ModelError,
  type ModelRequest,
  type ModelResponse,
  type ModelMessage,
  type RouterDecision,
  type ToolCall,
} from "@socrates/contracts";
import { type Chat, type Goal, type LedgerStore, type Task, type Turn, parseGoalSelector, parseTaskSelector, toFtsQuery } from "@socrates/store";
import type { SemanticSearch } from "@socrates/retrieval";
import { type RoutingContext, buildRoutingContext, candidateQuery } from "./context";
import { ROUTER_NATIVE_SYSTEM_PROMPT } from "./prompt";
import { ASK_USER_TOOL, LEDGER_QUERY_TOOL, ROUTING_RESULT_TOOL, executeLedgerQuery, renderToolError } from "./tools";
import {
  type ResolvedPart,
  type ResolvedRoute,
  type SeenSelectors,
  NO_REASON,
  emptySeen,
  validateAskUser,
  validateDecisionText,
} from "./validate";

export interface GoalRouterOptions {
  defaultFolder?: () => string;
  store: LedgerStore;
  /** The routing model: a small, fast tier by default, or the same model as the agent. */
  routerModel: ModelClient;
  /** The working agent's model, used for the single escalation retry. Omit or pass the same client to disable. */
  mainModel?: ModelClient;
  /** IANA time zone used for CURRENT_TIME, activity dates, and ledger_query dates. */
  timeZone: string;
  historyBudgetTokens?: number;
  /** Model steps per routing attempt (tool rounds plus the final answer). */
  maxSteps?: number;
  /** Meaning-based goal and task search; without it, candidates are keyword and recency only. */
  semantic?: SemanticSearch;
  /** The routing model's thinking level; without it the model's own default applies. */
  effort?: Effort;
  /** Waits before retrying a request that failed for a reason that passes (rate limit, server, network); one retry per entry. */
  retryDelaysMs?: number[];
}

export interface RoutedPart {
  order: number;
  request: string;
  dependsOn: number[];
  turn: Turn;
  goal: Goal;
  task: Task;
  chat: Chat;
  clarification: ReturnType<LedgerStore["requestForTurn"]>["clarification"];
  created: { goal: boolean; task: boolean };
}

export type RoutingResult =
  | {
      kind: "routed";
      userEventId: string;
      parts: RoutedPart[];
      /** For compound routes: the one-line plan shown before part 1 starts. */
      acknowledgment: string | null;
      escalated: boolean;
      fallback: string | null;
    }
  | {
      kind: "clarify";
      userEventId: string;
      turn: Turn;
      question: AskUserInput;
      /** The question as shown to the user and stored as the visible response. */
      text: string;
      escalated: boolean;
      fallback: string | null;
    };

type AttemptOutcome =
  | { kind: "decision"; route: ResolvedRoute }
  | { kind: "clarify"; ask: AskUserInput }
  | { kind: "invalid"; errors: string[] };

interface Counters { invalidFinal: number; invalidTools: number; semanticErrors: number; resultTransport: string }
/** Live-only routing stages for the page (architecture/web.md, "Routing line"); never recorded. */
export type RoutingStage = "routing" | "searching" | "rechecking" | "escalating";

/** Readable router thinking kept on `routing_completed`, at most this many characters. */
export const ROUTING_THINKING_MAX_CHARS = 8_000;

interface Budget {
  /** `detail`: for a search, what it looked for (`searchLabel`). */
  progress?: (stage: RoutingStage, detail?: string) => void;
  /** The readable thinking so far, across this decision's requests, as it streams; set only when someone shows it. */
  thinking?: (text: string) => void;
  /** The readable thinking of the finished requests, separated by a blank line. */
  thought: string;
  counters: Counters;
  ledgerQueries: number;
  messages: ModelMessage[];
  errors: string[];
  /** Fields the harness set aside instead of asking for a repair (validate.ts, the general route). */
  normalized: string[];
  /** Who the routing requests are for, and how many have been sent. */
  trace: { userEventId: string; laneId: string | null };
  requests: number;
}

/**
 * The Goal Router: the first phase of every Socrates turn. It runs once,
 * before the working agent, with its own prompt and exactly two bounded tools,
 * and selects which goal and task own the message. It never writes state; the
 * harness validates its answer and performs the binding.
 */
export class GoalRouter {
  private readonly store: LedgerStore;
  private readonly routerModel: ModelClient;
  private readonly mainModel: ModelClient | undefined;
  private readonly timeZone: string;
  private readonly historyBudgetTokens: number | undefined;
  private readonly maxSteps: number;
  private readonly semantic: SemanticSearch | undefined;
  private readonly effort: Effort | undefined;
  private readonly defaultFolder: (() => string) | undefined;
  private readonly retryDelaysMs: number[];

  constructor(options: GoalRouterOptions) {
    this.retryDelaysMs = options.retryDelaysMs ?? [500, 1_500];
    this.defaultFolder = options.defaultFolder;
    this.semantic = options.semantic;
    this.effort = options.effort;
    this.store = options.store;
    this.routerModel = options.routerModel;
    this.mainModel = options.mainModel && options.mainModel !== options.routerModel ? options.mainModel : undefined;
    this.timeZone = options.timeZone;
    this.historyBudgetTokens = options.historyBudgetTokens;
    this.maxSteps = options.maxSteps ?? 6;
  }

  /** Persist the exact message, route it, and bind it. A lane's message is recorded in that lane. */
  async route(message: string, signal?: AbortSignal, options: { laneId?: string | null; userEventId?: string; clarificationTurnId?: string | null; laneActivity?: ReadonlyMap<string, string | null>; mainActivity?: Iterable<string>; remembered?: string | null; beforeBind?: (taskIds: string[]) => Promise<void>; onProgress?: (stage: RoutingStage, detail?: string) => void; /** The model's readable thinking so far, while it routes (docs/visible-routing-plan.md, R2). */ onThinking?: (text: string) => void } = {}): Promise<RoutingResult> {
    signal?.throwIfAborted();
    const laneId = options.laneId ?? null;
    const userEvent = options.userEventId ? this.store.getEvent(options.userEventId) : this.store.recordUserMessage(message, laneId);
    if (!userEvent || userEvent.type !== "user_message" || (userEvent.payload as { text: string }).text !== message || ((userEvent.payload as { lane_id?: string }).lane_id ?? null) !== laneId) throw new Error("The recorded message does not belong to this routing request.");
    // The previous message helps a follow-up find its goal; a reply to a routing question already searches with its original request.
    const answering = options.clarificationTurnId === undefined ? !!this.store.pendingClarification(laneId) : !!options.clarificationTurnId;
    const previousText = answering ? null : this.store.previousUserMessage(userEvent.seq, laneId);
    const search = (text: string) => (this.semantic ? this.semantic.search(text, { kinds: ["goal", "task"], limit: 30 }, signal) : Promise.resolve([]));
    const [semantic, previousSemantic] = await Promise.all([search(candidateQuery(this.store, message, laneId, options.clarificationTurnId)), previousText ? search(previousText) : Promise.resolve([])]);
    const attachments = ((userEvent.payload as EventPayloads["user_message"]).attachments ?? []).map((a) => a.name);
    const ctx = buildRoutingContext(this.store, message, {
      timeZone: this.timeZone,
      requestId: userEvent.id,
      ...(this.defaultFolder ? { defaultFolder: this.defaultFolder() } : {}),
      ...(attachments.length ? { attachments } : {}),
      semantic,
      ...(previousText ? { previous: { message: previousText, semantic: previousSemantic } } : {}),
      laneId,
      ...(options.clarificationTurnId !== undefined ? {clarificationTurnId: options.clarificationTurnId} : {}),
      ...(options.laneActivity ? { laneActivity: options.laneActivity } : {}),
      ...(options.mainActivity ? { mainActivity: options.mainActivity } : {}),
      ...(options.remembered ? { remembered: options.remembered } : {}),
      ...(this.historyBudgetTokens !== undefined ? { historyBudgetTokens: this.historyBudgetTokens } : {}),
    });
    const seen = emptySeen();
    // Lanes are shown with their selectors, so routing to a lane's task needs no ledger query.
    for (const n of ctx.laneSelectors.goals) seen.goals.add(n);
    for (const t of ctx.laneSelectors.tasks) seen.tasks.add(t);
    // The directory shows each goal's and task's ref: one given back is the same place in other words, not a guess.
    for (const entry of ctx.goals.values()) {
      seen.goals.add(entry.goal.number);
      for (const t of entry.tasks) seen.tasks.add(`g${entry.goal.number}/t${t.task.number}`);
    }
    const budget: Budget = { counters: {invalidFinal: 0, invalidTools: 0, semanticErrors: 0, resultTransport: "none"}, ledgerQueries: 0, errors: [], normalized: [], messages: [{ role: "user", content: ctx.input }], trace: { userEventId: userEvent.id, laneId }, requests: 0, thought: "", ...(options.onProgress ? { progress: options.onProgress } : {}), ...(options.onThinking ? { thinking: options.onThinking } : {}) };

    let attempts = 1;
    let escalated = false;
    let modelId = this.routerModel.id;
    budget.progress?.("routing");
    let outcome = await this.attempt(this.routerModel, ctx, seen, budget, signal);
    if (outcome.kind === "invalid" && this.mainModel) {
      attempts++;
      escalated = true;
      budget.progress?.("escalating");
      modelId = this.mainModel.id;
      budget.messages.push({ role: "user", content: "The routing model failed to produce a valid decision. Continue using all prior ledger evidence and corrections. " + `Only ${LEDGER_QUERY_MAX_CALLS - budget.ledgerQueries} ledger queries remain. ` + outcome.errors.join("; ") });
      outcome = await this.attempt(this.mainModel, ctx, seen, budget, signal);
    }

    let fallback: string | null = null;
    let final: Exclude<AttemptOutcome, { kind: "invalid" }>;
    if (outcome.kind === "invalid") {
      const f = this.fallback(ctx);
      fallback = f.name;
      final = f.outcome;
    } else {
      final = outcome;
    }

    if (final.kind === "decision") budget.normalized.push(...(final.route.normalized ?? []), ...final.route.parts.flatMap((p) => p.normalized ?? []));
    const meta = { counters: budget.counters, model: modelId, attempts, escalated, fallback, ledgerQueries: budget.ledgerQueries, errors: budget.errors, normalized: budget.normalized, thinking: budget.thought.slice(0, ROUTING_THINKING_MAX_CHARS) };
    signal?.throwIfAborted();
    if (final.kind === "clarify") return this.applyClarify(userEvent.id, final.ask, ctx, meta);
    const requestAt = new Date(this.store.requestRoot(ctx.pending?.turn.userEventId ?? userEvent.id).at);
    const requestDay = ctx.pending ? (this.store.listEvents({turnId: ctx.pending.turn.id, type: "clarification_asked"})[0]?.payload as EventPayloads["clarification_asked"] | undefined)?.request_day : undefined;
    await options.beforeBind?.(final.route.parts.flatMap((p) => p.target.kind === "existing_task" ? [p.target.task.id] : p.target.kind === "general" ? [this.store.ensureGeneral(this.timeZone, requestAt, requestDay).task.id] : []));
    return this.applyDecision(userEvent.id, final.route, ctx, meta);
  }

  /**
   * One request, tried again after a failure that passes (rate limit, server
   * error, network) before it counts as a bad answer: a single 429 must not
   * send the message to the fallback ladder.
   */
  private async complete(model: ModelClient, request: () => ModelRequest, restart: () => void, signal: AbortSignal | undefined): Promise<ModelResponse> {
    for (let retry = 0; ; retry++) {
      try {
        const completion = model.complete(request());
        return signal ? await abortable(completion, signal) : await completion;
      } catch (error) {
        const passing = error instanceof ModelError && (error.kind === "rate_limit" || error.kind === "server" || error.kind === "network");
        if (!passing || retry >= this.retryDelaysMs.length || signal?.aborted) throw error;
        restart();
        await sleep(this.retryDelaysMs[retry]!, signal);
      }
    }
  }

  /** One routing attempt on one model: tool rounds, then a validated answer with at most one repair. */
  private async attempt(
    model: ModelClient,
    ctx: RoutingContext,
    seen: SeenSelectors,
    budget: Budget,
    signal: AbortSignal | undefined,
  ): Promise<AttemptOutcome> {
    const tools = ctx.answeringClarification ? [LEDGER_QUERY_TOOL, ROUTING_RESULT_TOOL] : [LEDGER_QUERY_TOOL, ASK_USER_TOOL, ROUTING_RESULT_TOOL];
    const messages = budget.messages;
    let repaired = false;
    let lastErrors: string[] = ["The router did not return a decision."];

    for (let step = 0; step < this.maxSteps; step++) {
      let response: ModelResponse;
      // Thinking streams only when the page shows it; either way the reply's own reasoning is kept.
      const before = budget.thought ? `${budget.thought}\n\n` : "";
      let streamed = "";
      const live = budget.thinking;
      try {
        signal?.throwIfAborted();
        response = await this.complete(model, () => ({
          system: ROUTER_NATIVE_SYSTEM_PROMPT,
          // DeepSeek accepts a required tool only with thinking disabled ("Thinking mode does not support this tool_choice").
          ...(/^(openrouter|openai):/.test(model.id) || (/^deepseek:/.test(model.id) && this.effort === "off") ? {toolChoice: "required" as const} : {}),
          messages,
          tools,
          maxOutputTokens: 8_000,
          temperature: 0,
          ...(this.effort ? { effort: this.effort } : {}),
          // Ask adapters for readable thinking when the provider exposes it (Luna, with tools, gives none).
          ...(live ? { onText: () => {}, onReasoning: (delta: string) => { streamed += delta; live(before + streamed); } } : { onReasoning: () => {} }),
          trace: { role: "router", userEventId: budget.trace.userEventId, laneId: budget.trace.laneId, step: ++budget.requests },
          ...(signal ? { signal } : {}),
        }), () => { streamed = ""; }, signal);
        signal?.throwIfAborted();
        const thought = (response.reasoning ?? streamed).trim();
        if (thought) {
          budget.thought = before + thought;
          live?.(budget.thought);
        }
      } catch (error) {
        // A cancelled turn stops routing. Any other model failure is treated like an
        // invalid answer, so escalation and the fallback ladder still bind the message.
        signal?.throwIfAborted();
        if (error instanceof ModelError && error.kind === "aborted") throw error;
        const failure = `${model.id} failed: ${error instanceof ModelError ? `${error.kind}${error.status ? ` (${error.status})` : ""}: ${error.message}` : "unexpected model failure"}`;
        budget.errors.push(failure);
        return { kind: "invalid", errors: [failure] };
      }

      if (response.toolCalls.length > 0) {
        messages.push({ role: "assistant", content: response.text, toolCalls: response.toolCalls, ...(response.raw ? { raw: response.raw } : {}) });
        const final = response.toolCalls.find(c => c.name === "routing_result");
        if (final) {
          const validation = response.toolCalls.length !== 1 ? {ok: false as const, failureKind: "format" as const, errors: ["Submit routing_result alone, after completing evidence lookups."]} : validateDecisionText(JSON.stringify(final.input), ctx, this.store, seen);
          if (validation.ok) {budget.counters.resultTransport = "native routing_result"; return {kind: "decision", route: validation.value};}
          budget.counters[validation.failureKind === "format" ? "invalidFinal" : "semanticErrors"]++;
          lastErrors = validation.errors;
          budget.errors.push(...validation.errors.map(e => `${model.id}: final routing tool: ${e}`));
          for (const call of response.toolCalls) messages.push({role: "tool", toolCallId: call.id, toolName: call.name, content: renderToolError({code: "invalid_routing_result", message: validation.errors.join("; "), correction: "Correct the routing decision and call routing_result alone.", retryable: !repaired}), isError: true});
          if (repaired) break;
          repaired = true;
          budget.progress?.("rechecking");
          continue;
        }
        const searches = response.toolCalls.filter(c => c.name === "ledger_query");
        if (searches.length) {
          const looked = [...new Set(searches.map((c) => searchLabel(this.store, c.input)).filter((l): l is string => !!l))].join(", ");
          budget.progress?.("searching", looked || undefined);
        }
        for (const call of response.toolCalls) {
          const result = this.executeTool(call, ctx, seen, budget);
          if (result.isError) budget.counters.invalidTools++;
          if (result.ask) budget.counters.resultTransport = "native ask_user";
          if (result.isError) budget.errors.push(`${model.id}: invalid tool arguments (${call.name}): ${result.content}`);
          if (result.ask) return { kind: "clarify", ask: result.ask };
          messages.push({ role: "tool", toolCallId: call.id, toolName: call.name, content: result.content, isError: result.isError });
        }
        budget.progress?.("routing");
        continue;
      }

      const validation = response.stopReason === "max_tokens"
        ? { ok: false as const, failureKind: "format" as const, errors: ["The response was truncated. Return a shorter complete routing decision."] }
        : validateDecisionText(response.text, ctx, this.store, seen);
      if (validation.ok) {budget.counters.resultTransport = "validated JSON fallback"; return { kind: "decision", route: validation.value };}
      budget.counters[validation.failureKind === "format" ? "invalidFinal" : "semanticErrors"]++;
      lastErrors = validation.errors;
      budget.errors.push(...validation.errors.map(e => `${model.id}: ${e}`));
      messages.push({ role: "assistant", content: response.text, ...(response.raw ? { raw: response.raw } : {}) });
      messages.push({
        role: "user",
        content:
          "Your routing result is invalid:\n" +
          validation.errors.map((e) => `- ${e}`).join("\n") +
          "\nReturn the corrected JSON object only.",
      });
      if (repaired) break;
      repaired = true;
      budget.progress?.("rechecking");
    }
    return { kind: "invalid", errors: lastErrors };
  }

  private executeTool(
    call: ToolCall,
    ctx: RoutingContext,
    seen: SeenSelectors,
    budget: Budget,
  ): { content: string; isError: boolean; ask?: AskUserInput } {
    if (call.name === "ask_user") {
      const v = validateAskUser(call.input, ctx, this.store, seen, budget.normalized);
      if (v.ok) return { content: "", isError: false, ask: v.value };
      return {
        content: renderToolError({
          code: "invalid_clarification",
          message: v.errors.join("; "),
          correction: "Fix the question as described, or return a routing decision instead.",
          retryable: true,
        }),
        isError: true,
      };
    }
    if (call.name === "ledger_query") {
      if (budget.ledgerQueries >= LEDGER_QUERY_MAX_CALLS) {
        return {
          content: renderToolError({
            code: "ledger_query_limit",
            message: `ledger_query is limited to ${LEDGER_QUERY_MAX_CALLS} calls per routing decision.`,
            correction: "Decide with what you have, or ask the user with constructive candidates.",
            retryable: false,
          }),
          isError: true,
        };
      }
      budget.ledgerQueries++;
      const r = executeLedgerQuery(this.store, call.input, ctx.timeZone, seen);
      return { content: r.content, isError: !r.ok };
    }
    return {
      content: renderToolError({
        code: "unknown_tool",
        message: `The router has no tool named "${call.name}".`,
        correction: "Use ledger_query or ask_user, or return the routing JSON.",
        retryable: true,
      }),
      isError: true,
    };
  }

  /**
   * Harness fallback when no valid answer was produced (Goal-router.md):
   * with no goals, create the first goal; with one clearly current goal,
   * continue it; otherwise ask which subject the user means.
   */
  private fallback(ctx: RoutingContext): { name: string; outcome: Exclude<AttemptOutcome, { kind: "invalid" }> } {
    const realGoals = this.store.listGoals().filter((g) => !g.general);
    if (ctx.pending) {
      const answer = ctx.message.toLowerCase();
      // Only an explicit request for new work counts; "the new website one" names a candidate.
      if (/\b(something new|start (?:something )?new|new (?:goal|project|subject)|neither|none of (?:these|them))\b/.test(answer)) {
        const title = firstWords(ctx.message, 8);
        return { name: "clarification_new_goal", outcome: { kind: "decision", route: syntheticRoute(ctx, { kind: "new_goal", goalTitle: title, taskTitle: title }, "Fallback: the user chose a new subject.") } };
      }
      const asked = this.store.listEvents({turnId: ctx.pending.turn.id, type: "clarification_asked"})[0]?.payload as {candidates: {label: string}[]; candidate_bindings?: ({goal_id: string; task_id: string | null} | null)[]} | undefined;
      const ordinal = /^(?:option\s+|number\s+|the\s+)?([1-6])(?:[.)]|\s|$)/.exec(answer.trim());
      const wordOrdinal = /^(?:the\s+)?(first|second|third|fourth|fifth|sixth)(?:\s|[.!]|$)/.exec(answer.trim());
      const chosen = ordinal ? Number(ordinal[1]) - 1 : wordOrdinal ? ["first", "second", "third", "fourth", "fifth", "sixth"].indexOf(wordOrdinal[1]!) : asked?.candidates.findIndex(c => c.label.toLowerCase() === answer.replace(/[.!]+$/, "").trim()) ?? -1;
      const confirmed = chosen >= 0 ? asked?.candidate_bindings?.[chosen] : null;
      if (confirmed) {
        const goal = this.store.requireGoal(confirmed.goal_id);
        const task = confirmed.task_id ? this.store.requireTask(confirmed.task_id) : this.store.listTasks(goal.id)[0];
        const title = firstWords(ctx.pending.request, 8);
        return { name: "clarification_selection", outcome: { kind: "decision", route: syntheticRoute(ctx, goal.general ? {kind: "general"} : task ? {kind: "existing_task", goal, task} : {kind: "new_task", goal, taskTitle: title}, "Fallback: bind the user's confirmed candidate.") } };
      }
      const terms = answer.match(/[\p{L}\p{N}]{3,}/gu)?.filter(t => !["the", "one", "please", "continue", "project"].includes(t)) ?? [];
      const entries = [...ctx.goals.values()];
      const ranked = entries.map(e => ({ e, score: terms.filter(t => `${e.goal.title} ${e.tasks.map(t => t.task.title).join(" ")}`.toLowerCase().includes(t)).length })).sort((a,b) => b.score - a.score);
      const selected = ranked[0] && ranked[0].score > 0 && ranked[0].score > (ranked[1]?.score ?? 0) ? ranked[0].e : null;
      const binding = selected ? { goal: selected.goal, task: selected.tasks[0]?.task } : ctx.current;
      if (binding?.task) {
        const route = syntheticRoute(ctx, binding.goal.general ? { kind: "general" } : { kind: "existing_task", goal: binding.goal, task: binding.task }, "Fallback: resolve the pending clarification without asking again.");
        if (!selected) route.parts[0]!.workspaceConfidence = "low";
        return { name: selected ? "clarification_selection" : "clarification_recency", outcome: { kind: "decision", route } };
      }
      const goal = selected?.goal ?? realGoals.at(-1);
      const title = firstWords(ctx.pending.request, 8);
      return { name: "clarification_subject", outcome: { kind: "decision", route: syntheticRoute(ctx, goal ? { kind: "new_task", goal, taskTitle: title } : { kind: "new_goal", goalTitle: title, taskTitle: title }, "Fallback: bind the original request without repeating clarification.") } };
    }
    if (realGoals.length === 0) {
      const title = firstWords(ctx.message, 8);
      return {
        name: "first_goal",
        outcome: {
          kind: "decision",
          route: syntheticRoute(ctx, { kind: "new_goal", goalTitle: title, taskTitle: title }, "Fallback: no goals exist yet."),
        },
      };
    }
    const older = [...ctx.goals.values()].filter((g) => g.kind === "older");
    if (ctx.current && older.length === 0) {
      return {
        name: "continue_current",
        outcome: {
          kind: "decision",
          route: syntheticRoute(
            ctx,
            ctx.current.goal.general ? { kind: "general" } : { kind: "existing_task", goal: ctx.current.goal, task: ctx.current.task },
            "Fallback: one clearly current goal.",
          ),
        },
      };
    }
    const candidates = (ctx.goals.size ? [...ctx.goals.values()].map(g => ({ goal: g.goal, task: g.tasks[0]?.task })) : realGoals.map(goal => ({ goal, task: this.store.listTasks(goal.id)[0] }))).slice(0, 5).map((g, i) => ({
      label: g.goal.title.slice(0, 80),
      detail: (g.task?.title ?? "no tasks yet").slice(0, 200),
      ...(i === 0 ? { suggested: true } : {}),
    }));
    return {
      name: "ask_subject",
      outcome: {
        kind: "clarify",
        ask: { question: "Which of these should I continue with?", candidates, allow_new: true },
      },
    };
  }

  private candidateBindings(ask: AskUserInput, ctx: RoutingContext): ({goal_id: string; task_id: string | null} | null)[] {
    return ask.candidates.map(candidate => {
      if (candidate.goal_label) {
        const number = parseGoalSelector(candidate.goal_label);
        const goal = candidate.goal_label === "general" ? this.store.getGeneralGoal() : ctx.goals.get(candidate.goal_label)?.goal ?? (number === null ? null : this.store.getGoalByNumber(number));
        if (!goal) return null;
        const selected = candidate.task_label ? [...ctx.goals.values()].find(e => e.goal.id === goal.id)?.tasks.find(t => t.label === candidate.task_label)?.task : null;
        const selector = candidate.task_label ? parseTaskSelector(candidate.task_label) : null;
        const task = selected ?? (selector ? this.store.getTaskByNumber(goal.id, selector.task) : this.store.listTasks(goal.id)[0]);
        return {goal_id: goal.id, task_id: task?.id ?? null};
      }
      // Compatibility with human-only candidates: bind only a unique metadata
      // match. Explicit bindings avoid fuzzy inference and survive relabelling.
      const terms = toFtsQuery(`${candidate.label} ${candidate.detail}`).match(/"([^"]+)"/g)?.map(t => t.slice(1,-1)) ?? [];
      const ranked = [...ctx.goals.values()].map(e => ({e, score: terms.filter(t => `${e.goal.title} ${e.workspace?.name ?? ""} ${e.tasks.map(t => t.task.title).join(" ")}`.toLowerCase().includes(t)).length})).sort((a,b) => b.score - a.score);
      if (!ranked[0] || ranked[0].score === 0 || ranked[0].score === ranked[1]?.score) return null;
      return {goal_id: ranked[0].e.goal.id, task_id: ranked[0].e.tasks[0]?.task.id ?? null};
    });
  }

  private applyClarify(
    userEventId: string,
    ask: AskUserInput,
    ctx: RoutingContext,
    meta: { counters: Counters; model: string; attempts: number; escalated: boolean; fallback: string | null; ledgerQueries: number; errors: string[]; normalized: string[]; thinking: string },
  ): RoutingResult {
    const text = renderClarification(ask);
    const turn = this.store.transaction(() => {
      const turn = this.store.recordClarification(userEventId, text);
      this.store.appendEvent(
        "clarification_asked",
        { question: ask.question, candidates: ask.candidates, allow_new: ask.allow_new, zero_history: ask.zero_history ?? false, candidate_bindings: this.candidateBindings(ask, ctx), request_day: new Intl.DateTimeFormat("en-CA", {year: "numeric", month: "2-digit", day: "2-digit", timeZone: this.timeZone}).format(new Date(this.store.requestRoot(userEventId).at)) },
        { turn_id: turn.id },
      );
      this.store.appendEvent(
        "routing_completed",
        {
          outcome: "clarify",
          decision: ask,
          model: meta.model,
          attempts: meta.attempts,
          escalated: meta.escalated,
          fallback: meta.fallback,
          ledger_queries: meta.ledgerQueries,
          diagnostics: { ...ctx.diagnostics, ...meta.counters },
          reason: ask.question,
          validation_errors: meta.errors,
          ...(meta.normalized.length ? { normalized: meta.normalized } : {}),
          ...(meta.thinking ? { thinking: meta.thinking } : {}),
        },
        { turn_id: turn.id },
      );
      return turn;
    });
    return { kind: "clarify", userEventId, turn, question: ask, text, escalated: meta.escalated, fallback: meta.fallback };
  }

  /** Materialize goals and tasks the route creates, then bind one turn per part. */
  private applyDecision(
    userEventId: string,
    route: ResolvedRoute,
    ctx: RoutingContext,
    meta: { counters: Counters; model: string; attempts: number; escalated: boolean; fallback: string | null; ledgerQueries: number; errors: string[]; normalized: string[]; thinking: string },
  ): RoutingResult {
    const parts = this.store.transaction(() => {
      const bound: RoutedPart[] = [];
      let requestEnd = 0;
      const original = ctx.pending?.request ?? ctx.message;
      for (const part of route.parts) {
        const requestAt = new Date(this.store.requestRoot(ctx.pending?.turn.userEventId ?? userEventId).at);
        const requestDay = ctx.pending ? (this.store.listEvents({turnId: ctx.pending.turn.id, type: "clarification_asked"})[0]?.payload as EventPayloads["clarification_asked"] | undefined)?.request_day : undefined;
        const { goal, task, created } = this.materialize(part, requestAt, requestDay);
        const requestStart = route.compound ? original.indexOf(part.request, requestEnd) : 0;
        requestEnd = requestStart + part.request.length;
        const turn = this.store.bindTurn({
          userEventId,
          taskId: task.id,
          partOrder: route.compound ? part.order : null,
          workspaceConfidence: part.target.kind === "general" ? null : part.workspaceConfidence,
          gateArmed: part.target.kind !== "general" && part.workspaceConfidence === "low",
          route: describeRoute(part),
          // A harness fallback's reason is for Inspect only.
          ...(!meta.fallback && shownReason(part.reason) ? { reason: shownReason(part.reason)! } : {}),
          requestEventId: ctx.pending?.turn.userEventId ?? userEventId,
          requestRange: route.compound ? [requestStart, requestEnd] : null,
          clarificationTurnId: ctx.pending?.turn.id ?? null,
          dependsOn: part.dependsOn,
        });
        bound.push({
          order: part.order,
          request: part.request,
          dependsOn: part.dependsOn,
          turn,
          goal: this.store.requireGoal(goal.id),
          task,
          chat: this.store.requireChat(turn.chatId!),
          clarification: this.store.requestForTurn(turn.id).clarification,
          created,
        });
      }
      this.store.appendEvent(
        "routing_completed",
        {
          outcome: "decision",
          decision: route.decision satisfies RouterDecision,
          model: meta.model,
          attempts: meta.attempts,
          escalated: meta.escalated,
          fallback: meta.fallback,
          ledger_queries: meta.ledgerQueries,
          diagnostics: { ...ctx.diagnostics, ...meta.counters },
          reason: route.reason,
          validation_errors: meta.errors,
          ...(meta.normalized.length ? { normalized: meta.normalized } : {}),
          ...(meta.thinking ? { thinking: meta.thinking } : {}),
        },
        { goal_id: bound[0]!.goal.id, task_id: bound[0]!.task.id, turn_id: bound[0]!.turn.id },
      );
      return bound;
    });
    return {
      kind: "routed",
      userEventId,
      parts,
      acknowledgment: route.compound ? splitAcknowledgment(parts) : null,
      escalated: meta.escalated,
      fallback: meta.fallback,
    };
  }

  private materialize(part: ResolvedPart, requestAt: Date, requestDay?: string): { goal: Goal; task: Task; created: { goal: boolean; task: boolean } } {
    const target = part.target;
    switch (target.kind) {
      case "general": {
        const { goal, task } = this.store.ensureGeneral(this.timeZone, requestAt, requestDay);
        return { goal, task, created: { goal: false, task: false } };
      }
      case "existing_task": {
        const task = part.reopenTask ? this.store.reviseTask(target.task.id, { status: "open" }) : target.task;
        return { goal: target.goal, task, created: { goal: false, task: false } };
      }
      case "new_task": {
        const task = this.store.createTask(target.goal.id, {
          title: target.taskTitle,
          objective: target.objective ?? part.request,
          completionCriteria: target.completionCriteria ?? null,
        });
        return { goal: target.goal, task, created: { goal: false, task: true } };
      }
      case "new_goal": {
        const goal = this.store.createGoal({ title: target.goalTitle, objective: target.goalObjective ?? null });
        const task = this.store.createTask(goal.id, {
          title: target.taskTitle,
          objective: target.objective ?? part.request,
          completionCriteria: target.completionCriteria ?? null,
        });
        return { goal, task, created: { goal: true, task: true } };
      }
    }
  }
}

function syntheticRoute(ctx: RoutingContext, target: ResolvedPart["target"], reason: string): ResolvedRoute {
  return {
    decision: {
      decision: target.kind === "new_goal" ? "create_new" : "continue_current",
      goal_label: null,
      new_goal_title: null,
      task_decision: null,
      task_label: null,
      new_task_title: null,
      workspace_confidence: null,
      parts: null,
      reason,
    },
    compound: false,
    parts: [
      { order: 1, request: ctx.pending?.request ?? ctx.message, decision: "fallback", taskDecision: null, target, workspaceConfidence: "high", reopenTask: target.kind === "existing_task" && target.task.status !== "open" && requestsWork(ctx.pending?.request ?? ctx.message), dependsOn: [], reason },
    ],
    reason,
  };
}

/** What a ledger search looked for, in words the user knows: its words, else the goal or task by name, else its dates. */
export function searchLabel(store: LedgerStore, input: unknown): string | null {
  const q = LedgerQueryInput.safeParse(input);
  if (!q.success) return null;
  const { match, task, goal, workspace, from, to } = q.data;
  if (match) return match;
  const byNumber = task ? parseTaskSelector(task) : null;
  if (byNumber) {
    const g = store.getGoalByNumber(byNumber.goal);
    const t = g ? store.getTaskByNumber(g.id, byNumber.task) : null;
    if (t) return t.title;
  }
  if (task && !byNumber) return task;
  const goalNumber = goal ? parseGoalSelector(goal) : null;
  if (goalNumber !== null) {
    const g = store.getGoalByNumber(goalNumber);
    if (g) return g.title;
  }
  if (goal && goalNumber === null) return goal;
  if (workspace) return workspace;
  if (from && to) return from === to ? from : `${from} to ${to}`;
  return from ? `since ${from}` : to ? `until ${to}` : null;
}

/** The reason as the page shows it: none when the harness had to fill it in. */
function shownReason(reason: string): string | null {
  const text = reason.trim();
  return text && text !== NO_REASON ? text : null;
}

function describeRoute(part: ResolvedPart): string {
  const t = part.target;
  switch (t.kind) {
    case "general":
      return "general";
    case "existing_task":
      return `${part.decision}/${part.taskDecision ?? "fallback"} g${t.goal.number}/t${t.task.number}`;
    case "new_task":
      return `${part.decision}/create_task g${t.goal.number}`;
    case "new_goal":
      return `${part.decision}/create_task new goal`;
  }
}

function firstWords(text: string, n: number): string {
  const words = text.replace(/\s+/g, " ").trim().split(" ").slice(0, n).join(" ");
  return (words || "New goal").slice(0, 120);
}

/** The question as the user sees it, with candidates rendered so they enter recent history. */
export function renderClarification(ask: AskUserInput): string {
  const lines = [ask.question];
  for (const c of ask.candidates) lines.push(`• ${c.label} — ${c.detail}${c.suggested ? " (suggested)" : ""}`);
  if (ask.allow_new && ask.candidates.length) lines.push("• None of these — start something new");
  return lines.join("\n");
}

/** Mechanical one-line plan for a compound route: no model call, no latency. */
export function splitAcknowledgment(parts: RoutedPart[]): string {
  const count = ["", "One thing", "Two things", "Three things", "Four things"][parts.length] ?? `${parts.length} things`;
  const steps = parts.map((p) => p.task.title);
  const plan = steps.length === 2 ? `${steps[0]} first, then ${steps[1]}` : steps.map((s, i) => `${i + 1}) ${s}`).join(", ");
  return `${count} here — I'll do ${plan}.`;
}

/** Conservative status recovery when the model failed; questions preserve
 * completion and explicit renewed work reopens the same identity. */
function requestsWork(request: string): boolean {
  if (/^\s*(what|which|where|who|when|why|how|did|does|is|was|are|were|could (?:that|this|it)|can (?:that|this|it))\b/i.test(request)) return false;
  return /\b(fix|update|change|add|remove|revise|repair|regress(?:ed|ion)|retest|implement|write|create|redo|continue|resume|go back)\b/i.test(request);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); }
    signal?.addEventListener("abort", done, { once: true });
  });
}
