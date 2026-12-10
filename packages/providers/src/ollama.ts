import {
  type Effort,
  type ModelClient,
  ModelError,
  type ModelMessage,
  type ModelRequest,
  type ModelResponse,
  type StopReason,
  type ToolCall,
  userText,
} from "@socrates/contracts";
import { idleGuard } from "./stream";

/**
 * Local models through Ollama's own chat API (architecture/agent-harness.md,
 * "Ollama"). Its native `/api/chat`, not the OpenAI-compatible one, because
 * only the native API takes the context size (`num_ctx`), the thinking switch
 * and how long the model stays loaded.
 */

/** Where Ollama listens when the user has not said otherwise. */
export const OLLAMA_DEFAULT_URL = "http://127.0.0.1:11434";
/** The longest reply one request may write, thinking included; the context Ollama is asked for holds it on top of the input ceiling. */
export const OLLAMA_OUTPUT_TOKENS = 16_384;
/** A large prompt on a local machine can take minutes before the first token; Ollama sends nothing meanwhile. */
const OLLAMA_IDLE_MS = 10 * 60_000;

export interface OllamaModelOptions {
  model: string;
  /** Ollama's base URL, such as http://127.0.0.1:11434. */
  baseURL?: string;
  /** The context Ollama allocates (`num_ctx`): the input ceiling plus the longest reply. Constant per model, so Ollama never reloads it between requests. */
  contextTokens: number;
  vision?: boolean;
  /** How long Ollama keeps the model loaded after a request. */
  keepAlive?: string;
  idleMs?: number;
  fetch?: typeof fetch;
}

interface OllamaToolCall {
  function: { name: string; arguments: unknown; index?: number };
  id?: string;
}

interface OllamaMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  thinking?: string;
  images?: string[];
  tool_calls?: OllamaToolCall[];
  tool_name?: string;
}

interface OllamaChunk {
  model?: string;
  message?: { role?: string; content?: string; thinking?: string; tool_calls?: OllamaToolCall[] };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  total_duration?: number;
  load_duration?: number;
  prompt_eval_duration?: number;
  eval_duration?: number;
  error?: string;
}

export class OllamaModel implements ModelClient {
  readonly id: string;
  readonly vision: boolean;
  private readonly baseURL: string;

  constructor(private readonly options: OllamaModelOptions) {
    this.id = `ollama:${options.model}`;
    this.vision = options.vision ?? false;
    this.baseURL = (options.baseURL ?? OLLAMA_DEFAULT_URL).replace(/\/+$/, "");
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    // "none" forbids new calls; Ollama has no tool choice, so the definitions are left out.
    const tools = request.tools?.length && request.toolChoice !== "none"
      ? request.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } }))
      : undefined;
    const body = {
      model: this.options.model,
      messages: [{ role: "system", content: request.system }, ...toOllamaMessages(request.messages, this.id)],
      ...(tools ? { tools } : {}),
      stream: true,
      ...(request.effort ? { think: request.effort !== "off" } : {}),
      keep_alive: this.options.keepAlive ?? "30m",
      options: {
        num_ctx: this.options.contextTokens,
        num_predict: Math.min(request.maxOutputTokens ?? OLLAMA_OUTPUT_TOKENS, OLLAMA_OUTPUT_TOKENS),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      },
    };
    const guard = idleGuard(request.signal, this.options.idleMs ?? OLLAMA_IDLE_MS);
    try {
      let response: Response;
      try {
        response = await (this.options.fetch ?? fetch)(`${this.baseURL}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: guard.signal });
      } catch (error) {
        throw request.signal?.aborted ? new ModelError("Request aborted.", "aborted") : guard.idled() ? new ModelError("Ollama went quiet.", "network") : new ModelError(`Could not reach Ollama at ${this.baseURL}.`, "network");
      }
      if (!response.ok || !response.body) throw await httpError(response);
      const reply = new OllamaReply();
      try {
        for await (const chunk of ndjson(response.body, guard.touch)) {
          if (chunk.error) throw new ModelError(`Ollama: ${chunk.error.slice(0, 500)}`, "server");
          const { text, thinking } = reply.add(chunk);
          if (thinking) request.onReasoning?.(thinking);
          if (text) request.onText?.(text);
        }
      } catch (error) {
        if (error instanceof ModelError) throw error;
        throw request.signal?.aborted ? new ModelError("Request aborted.", "aborted") : guard.idled() ? new ModelError("Ollama went quiet.", "network") : new ModelError("The Ollama stream broke off.", "network");
      }
      if (!reply.done) throw new ModelError("The Ollama stream ended early.", "network");
      return reply.response(this.id);
    } finally {
      guard.stop();
    }
  }
}

/** The reply rebuilt from Ollama's stream: text and thinking are appended, tool calls collected (Ollama sends each whole). */
export class OllamaReply {
  private text = "";
  private thinking = "";
  private readonly calls: OllamaToolCall[] = [];
  private last: OllamaChunk = {};
  done = false;

  add(chunk: OllamaChunk): { text: string; thinking: string } {
    const message = chunk.message ?? {};
    if (message.content) this.text += message.content;
    if (message.thinking) this.thinking += message.thinking;
    for (const call of message.tool_calls ?? []) this.calls.push(call);
    if (chunk.done) {
      this.done = true;
      this.last = chunk;
    }
    return { text: message.content ?? "", thinking: message.thinking ?? "" };
  }

  response(id: string): ModelResponse {
    // Ollama gives tool calls no ids of its own (or ids only some versions send); the harness needs one per call.
    const toolCalls: ToolCall[] = this.calls.map((c, i) => ({ id: c.id || `call_${i}`, name: c.function.name, input: parseArguments(c.function.arguments) }));
    const last = this.last;
    const stopReason: StopReason = toolCalls.length ? "tool_use" : last.done_reason === "length" ? "max_tokens" : last.done_reason === "stop" ? "end" : "other";
    const native: OllamaMessage = { role: "assistant", content: this.text, ...(this.thinking ? { thinking: this.thinking } : {}), ...(this.calls.length ? { tool_calls: this.calls.map((c, i) => ({ ...c, id: c.id || `call_${i}` })) } : {}) };
    return {
      text: this.text,
      toolCalls,
      stopReason,
      usage: { promptTokens: last.prompt_eval_count ?? 0, outputTokens: last.eval_count ?? 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      ...(last.model ? { servedBy: last.model } : {}),
      meta: { model: last.model ?? null, done_reason: last.done_reason ?? null, prompt_eval_count: last.prompt_eval_count ?? null, eval_count: last.eval_count ?? null, total_duration: last.total_duration ?? null, load_duration: last.load_duration ?? null, prompt_eval_duration: last.prompt_eval_duration ?? null, eval_duration: last.eval_duration ?? null },
      raw: { provider: id, content: native },
      ...(this.thinking.trim() ? { reasoning: this.thinking } : {}),
    };
  }
}

function parseArguments(value: unknown): unknown {
  if (typeof value !== "string") return value ?? {};
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** The normalized conversation in Ollama's shape. Tool results name their tool; images ride on their message as base64. */
export function toOllamaMessages(messages: ModelMessage[], provider?: string): OllamaMessage[] {
  const out: OllamaMessage[] = [];
  for (const m of messages) {
    if (m.role === "user") {
      out.push({ role: "user", content: userText(m.content), ...(m.images?.length ? { images: m.images.map((i) => i.data) } : {}) });
      continue;
    }
    if (m.role === "tool") {
      out.push({ role: "tool", tool_name: m.toolName, content: m.content, ...(m.images?.length ? { images: m.images.map((i) => i.data) } : {}) });
      continue;
    }
    // The same model's own message is replayed as it came, thinking left out: Ollama's templates drop earlier thinking anyway.
    if (provider && m.raw?.provider === provider) {
      const { thinking: _thinking, ...native } = m.raw.content as OllamaMessage;
      out.push(native);
      continue;
    }
    out.push({
      role: "assistant",
      content: m.content,
      ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map((c) => ({ id: c.id, function: { name: c.name, arguments: typeof c.input === "string" ? parseArguments(c.input) : c.input } })) } : {}),
    });
  }
  return out;
}

async function* ndjson(body: ReadableStream<Uint8Array>, onChunk: () => void): AsyncGenerator<OllamaChunk> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (value?.length) {
        onChunk();
        buffer += decoder.decode(value, { stream: !done });
      }
      if (done) buffer += decoder.decode();
      const lines = buffer.split("\n");
      buffer = done ? "" : lines.pop()!;
      for (const line of lines) if (line.trim()) yield JSON.parse(line) as OllamaChunk;
      if (done) return;
    }
  } finally {
    reader.releaseLock();
  }
}

async function httpError(response: Response): Promise<ModelError> {
  let detail = "";
  try {
    const text = await response.text();
    try { detail = (JSON.parse(text) as { error?: string }).error ?? text; } catch { detail = text; }
  } catch { /* no body */ }
  const status = response.status;
  const said = detail ? `: ${detail.slice(0, 300)}` : "";
  if (status === 404) return new ModelError(`Ollama does not have this model${said}`, "invalid_request", status);
  return new ModelError(`Ollama answered ${status}${said}`, status >= 500 ? "server" : "invalid_request", status);
}

/** What Ollama says about one model (`/api/show`). */
export interface OllamaModelInfo {
  capabilities: string[];
  /** The context the model was trained for, when Ollama says; what fits in memory is often far less. */
  contextLength: number | null;
}

const SHOW_TIMEOUT_MS = 10_000;

export async function ollamaShow(baseURL: string, model: string, fetcher: typeof fetch = fetch): Promise<OllamaModelInfo> {
  const response = await fetcher(`${baseURL.replace(/\/+$/, "")}/api/show`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model }), signal: AbortSignal.timeout(SHOW_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Ollama answered ${response.status} for ${model}.`);
  const body = (await response.json()) as { capabilities?: string[]; model_info?: Record<string, unknown> };
  const length = Object.entries(body.model_info ?? {}).find(([key]) => key.endsWith(".context_length"))?.[1];
  return { capabilities: body.capabilities ?? [], contextLength: typeof length === "number" ? length : null };
}

/** The models Ollama has that can hold a chat with tools: embedding and OCR-only models are left out. */
export async function ollamaModels(baseURL: string, fetcher: typeof fetch = fetch): Promise<{ id: string; name?: string }[]> {
  const response = await fetcher(`${baseURL.replace(/\/+$/, "")}/api/tags`, { signal: AbortSignal.timeout(SHOW_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Ollama answered ${response.status}.`);
  const names = (((await response.json()) as { models?: { name?: string; model?: string }[] }).models ?? []).map((m) => m.name ?? m.model ?? "").filter(Boolean);
  const shown = await Promise.all(names.map(async (name) => {
    try {
      const info = await ollamaShow(baseURL, name, fetcher);
      return info.capabilities.includes("completion") && info.capabilities.includes("tools") ? name : null;
    } catch {
      return null;
    }
  }));
  return shown.filter((n): n is string => !!n).map((id) => ({ id }));
}

/** Ollama turns thinking on or off; Socrates names "on" as High (shown as On for Ollama models). */
export const OLLAMA_EFFORTS: Effort[] = ["off", "high"];
