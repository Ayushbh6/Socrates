import Anthropic from "@anthropic-ai/sdk";
import {
  type Effort,
  type ModelClient,
  hasCacheBreakpoints,
  type ImageData,
  ModelError,
  type ModelMessage,
  type ModelRequest,
  type ModelResponse,
  type StopReason,
  type ToolCall,
} from "@socrates/contracts";
import { type ClaudeModel, claudeLevel, claudeModel } from "./claude-models";
import { idleGuard } from "./stream";

const PROVIDER = "anthropic";

const FALLBACK_BETA = "server-side-fallback-2026-07-01";
/** Lets a request say what happens to a replayed thinking block whose conversation changed. */
const BINDING_BETA = "thinking-binding-controls-2026-08-01";
/** The 400 a replayed thinking block gets when the history before it changed. */
const BOUND_ELSEWHERE = /bound to a different conversation/i;
/** The Messages API refuses a request with more than four `cache_control` blocks. */
const MAX_BREAKPOINTS = 4;

export interface AnthropicModelOptions {
  model: string;
  /** Defaults to the SDK's environment resolution (ANTHROPIC_API_KEY, auth token, or `ant auth login` profile). */
  apiKey?: string;
  /** A bearer token (ANTHROPIC_AUTH_TOKEN), sent as `Authorization` rather than `x-api-key`. */
  authToken?: string;
  baseURL?: string;
  /**
   * The thinking level when a request names none: `output_config.effort`, or
   * "off" to stop thinking where the model can (claude-models.ts). Omit for
   * the model default; Haiku 4.5 accepts neither.
   */
  effort?: Effort;
  /**
   * Send `temperature` when the request sets one. Current Opus and Sonnet
   * models reject sampling parameters, so this is off by default.
   */
  sampling?: boolean;
  /** Re-run a refused request on a fallback model inside the same call. On by default where supported. */
  refusalFallback?: boolean;
  /** A streamed reply fails after this long without receiving anything. */
  idleMs?: number;
  /** Whether the model can see images; every current Claude model can. */
  vision?: boolean;
  client?: Anthropic;
}

/**
 * Adapter from the normalized model contract to the Anthropic Messages API.
 * Assistant turns carry their raw content blocks so thinking and fallback
 * blocks are replayed unchanged; history is only ever appended.
 */
export class AnthropicModel implements ModelClient {
  readonly id: string;
  readonly vision: boolean;
  private readonly client: Anthropic;

  constructor(private readonly options: AnthropicModelOptions) {
    this.id = `${PROVIDER}:${options.model}`;
    this.vision = options.vision ?? true;
    this.client =
      options.client ??
      new Anthropic({
        // Only the credential given is sent, so another one in the process environment cannot ride along.
        ...(options.apiKey ? { apiKey: options.apiKey, authToken: null } : options.authToken ? { apiKey: null, authToken: options.authToken } : {}),
        ...(options.baseURL ? { baseURL: options.baseURL } : {}),
      });
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    const caps = claudeModel(this.options.model);
    const fallback = (this.options.refusalFallback ?? true) && !!caps.fallback;
    const config = thinkingParams(caps, request.effort ?? this.options.effort);
    const betas = [...(fallback ? [FALLBACK_BETA] : []), ...(config.binding ? [BINDING_BETA] : [])];
    const params: Anthropic.Beta.MessageCreateParamsNonStreaming = {
      model: this.options.model,
      max_tokens: request.maxOutputTokens ?? 16_000,
      // A request with breakpoints also caches the tools and system prompt that precede them.
      system: hasCacheBreakpoints(request.messages) ? [{ type: "text", text: request.system, cache_control: { type: "ephemeral" } }] : request.system,
      messages: limitCacheBreakpoints(toAnthropicMessages(request.messages), MAX_BREAKPOINTS - (hasCacheBreakpoints(request.messages) ? 1 : 0)),
      ...(request.tools?.length
        ? {
            tools: request.tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
            })),
            ...(request.toolChoice === "none" ? { tool_choice: { type: "none" as const } } : {}),
          }
        : {}),
      ...(this.options.sampling && request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...config.params,
      ...(betas.length ? { betas } : {}),
      ...(fallback ? { fallbacks: "default" as const } : {}),
    };

    const send = (body: Anthropic.Beta.MessageCreateParamsNonStreaming) =>
      request.onText ? this.stream(body, request.onText, request.onReasoning, request.signal) : this.client.beta.messages.create(body, request.signal ? { signal: request.signal } : undefined);
    let message: Anthropic.Beta.BetaMessage;
    let stripped = false;
    try {
      try {
        message = await send(params);
      } catch (error) {
        // Socrates rewrites its opening capability message and changes tools
        // mid-turn, which invalidates thinking replayed after the change.
        // Adaptive thinking drops it (`drop_block`); thinking turned off
        // cannot carry that setting, so the request goes again once without
        // earlier thinking, a history the conversation check always accepts.
        if (!(error instanceof Anthropic.BadRequestError && BOUND_ELSEWHERE.test(error.message))) throw error;
        stripped = true;
        message = await send({ ...params, messages: withoutThinking(params.messages) });
      }
    } catch (error) {
      throw toModelError(error);
    }

    const toolCalls: ToolCall[] = [];
    const text: string[] = [];
    const thinking: string[] = [];
    for (const block of message.content) {
      if (block.type === "text") text.push(block.text);
      else if (block.type === "thinking" && block.thinking) thinking.push(block.thinking);
      else if (block.type === "tool_use") toolCalls.push({ id: block.id, name: block.name, input: block.input });
    }
    const u = message.usage;
    return {
      text: text.join(""),
      toolCalls,
      stopReason: toStopReason(message.stop_reason),
      usage: {
        promptTokens: u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
        outputTokens: u.output_tokens,
        cacheReadTokens: u.cache_read_input_tokens ?? 0,
        cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
      },
      raw: { provider: PROVIDER, content: message.content },
      servedBy: message.model,
      meta: {
        id: message.id, model: message.model, stop_reason: message.stop_reason, ...(message.stop_sequence ? { stop_sequence: message.stop_sequence } : {}), usage: u,
        // Earlier thinking the API set aside because the conversation before it changed, or that was left out after a refusal.
        ...(message.input_transformations?.length ? { input_transformations: message.input_transformations } : {}),
        ...(stripped ? { thinking_stripped: true } : {}),
      },
      ...(thinking.length ? { reasoning: thinking.join("\n\n") } : {}),
    };
  }

  /** The same request, streamed: text reaches `onText` as it arrives and the complete message comes back. */
  private async stream(params: Anthropic.Beta.MessageCreateParamsNonStreaming, onText: (delta: string) => void, onReasoning: ((delta: string) => void) | undefined, signal?: AbortSignal): Promise<Anthropic.Beta.BetaMessage> {
    const guard = idleGuard(signal, this.options.idleMs ?? 60_000);
    try {
      const stream = this.client.beta.messages.stream(params, { signal: guard.signal });
      stream.on("streamEvent", guard.touch);
      stream.on("text", onText);
      if (onReasoning) stream.on("thinking", (delta) => { if (delta) onReasoning(delta); });
      return await stream.finalMessage();
    } catch (error) {
      if (guard.idled()) throw new ModelError("The Anthropic stream went quiet.", "network");
      throw error;
    } finally {
      guard.stop();
    }
  }
}

/**
 * The thinking fields for a level (claude-models.ts): a level turns on
 * adaptive thinking (which some models leave off by default) with its
 * readable summary and `output_config.effort`; "off" is the model's own
 * form, sent alone and without an effort, so never above "high". Models with
 * preserved thinking get `block_binding: drop_block` whenever their thinking
 * is adaptive, so an edited history loses the thinking it invalidated
 * instead of failing. `binding` says whether the beta header is needed.
 */
export function thinkingParams(caps: ClaudeModel, effort: Effort | undefined): { params: Pick<Anthropic.Beta.MessageCreateParamsNonStreaming, "thinking" | "output_config">; binding: boolean } {
  const level = claudeLevel(caps, effort);
  const binding = caps.preserved ? { block_binding: { prefix_mismatch_behavior: "drop_block" as const } } : {};
  if (level === "off") return { params: { thinking: { type: caps.off === "between_tools" ? "between_tools" : "disabled" } }, binding: false };
  if (level) return { params: { thinking: { type: "adaptive", display: "summarized", ...binding }, output_config: { effort: level as "low" | "medium" | "high" | "xhigh" | "max" } }, binding: !!caps.preserved };
  return caps.preserved ? { params: { thinking: { type: "adaptive", ...binding } }, binding: true } : { params: {}, binding: false };
}

/**
 * The same history without thinking blocks: removing all of them is a change
 * the conversation check always accepts. An assistant turn left empty is
 * dropped; the API joins the user turns around it.
 */
export function withoutThinking(messages: Anthropic.Beta.BetaMessageParam[]): Anthropic.Beta.BetaMessageParam[] {
  return messages.flatMap((m) => {
    if (m.role !== "assistant" || typeof m.content === "string") return [m];
    const content = m.content.filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking");
    return content.length ? [{ ...m, content }] : [];
  });
}

/** Convert normalized messages. Consecutive tool results become one user message, as the API expects. */
export function toAnthropicMessages(messages: ModelMessage[]): Anthropic.Beta.BetaMessageParam[] {
  const out: Anthropic.Beta.BetaMessageParam[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      const text = typeof m.content === "string" ? m.content : m.content.map((p) => ({ type: "text" as const, text: p.text, ...(p.cache ? { cache_control: { type: "ephemeral" as const } } : {}) }));
      // Images come before the text that refers to them.
      const content = m.images?.length ? [...m.images.map(imageBlock), ...(typeof text === "string" ? [{ type: "text" as const, text }] : text)] : text;
      const last = out.at(-1);
      // A user message right after tool results (such as a harness request) joins their user turn.
      if (last?.role === "user" && Array.isArray(last.content)) {
        last.content.push(...(typeof content === "string" ? [{ type: "text" as const, text: content }] : content));
      } else {
        out.push({ role: "user", content });
      }
    } else if (m.role === "assistant") {
      if (m.raw?.provider === PROVIDER) {
        out.push({ role: "assistant", content: m.raw.content as Anthropic.Beta.BetaContentBlockParam[] });
        continue;
      }
      const content: Anthropic.Beta.BetaContentBlockParam[] = [];
      if (m.content) content.push({ type: "text", text: m.content });
      for (const call of m.toolCalls ?? []) content.push({ type: "tool_use", id: call.id, name: call.name, input: call.input });
      out.push({ role: "assistant", content });
    } else {
      const block: Anthropic.Beta.BetaToolResultBlockParam = {
        type: "tool_result",
        tool_use_id: m.toolCallId,
        content: m.images?.length ? [{ type: "text", text: m.content }, ...m.images.map(imageBlock)] : m.content,
        ...(m.isError ? { is_error: true } : {}),
        ...(m.cache ? { cache_control: { type: "ephemeral" as const } } : {}),
      };
      const last = out.at(-1);
      if (last?.role === "user" && Array.isArray(last.content) && last.content.every((b) => b.type === "tool_result")) {
        last.content.push(block);
      } else {
        out.push({ role: "user", content: [block] });
      }
    }
  }
  return out;
}

/**
 * Keep at most `max` cache breakpoints in the messages, the newest ones: the
 * harness may mark more parts than Anthropic accepts (each General history
 * turn, the coverage block, the rolling breakpoint), and a fifth fails the
 * whole request with a 400. The newest marks are the ones the next step
 * reads from; an older prefix is still found by the API's lookback.
 */
export function limitCacheBreakpoints(messages: Anthropic.Beta.BetaMessageParam[], max: number): Anthropic.Beta.BetaMessageParam[] {
  let kept = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, content } = messages[i]!;
    // Only user turns carry marks; assistant turns are the provider's own blocks, replayed untouched.
    if (role !== "user" || typeof content === "string") continue;
    for (let j = content.length - 1; j >= 0; j--) {
      const block = content[j] as { cache_control?: unknown };
      if (!block.cache_control) continue;
      if (kept < max) kept++;
      else delete block.cache_control;
    }
  }
  return messages;
}

function imageBlock(image: ImageData): Anthropic.Beta.BetaImageBlockParam {
  return { type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } };
}

function toStopReason(reason: string | null): StopReason {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "end";
    case "tool_use":
      return "tool_use";
    case "max_tokens":
      return "max_tokens";
    case "refusal":
      return "refusal";
    default:
      return "other";
  }
}

function toModelError(error: unknown): ModelError {
  if (error instanceof ModelError) return error;
  if (error instanceof Anthropic.APIUserAbortError) return new ModelError("Request aborted.", "aborted");
  if (error instanceof Anthropic.APIConnectionError) return new ModelError("Could not reach the Anthropic API.", "network");
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
    return new ModelError("Anthropic rejected the credentials.", "authentication", error.status);
  }
  if (error instanceof Anthropic.RateLimitError) return new ModelError("Anthropic rate limit reached.", "rate_limit", error.status);
  if (error instanceof Anthropic.InternalServerError) return new ModelError("Anthropic server error.", "server", error.status);
  if (error instanceof Anthropic.APIError) {
    const status = error.status ?? 0;
    return new ModelError(`Anthropic request failed: ${error.message}`, status >= 500 ? "server" : "invalid_request", status || undefined);
  }
  return new ModelError(error instanceof Error ? error.message : String(error), "server");
}
