import { describe, expect, it } from "vitest";
import { ModelError } from "@socrates/contracts";
import { OllamaModel, detectEfforts, listModels, listPrice, makeModel, toOllamaMessages } from "../src";

/** A fake Ollama: answers /api/chat with the given NDJSON lines and records what was sent. */
function fakeOllama(chat: object[] | { status: number; error: string }, show: Record<string, { capabilities: string[] }> = {}) {
  const sent: { url: string; body: Record<string, unknown> | null }[] = [];
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    sent.push({ url, body });
    if (url.endsWith("/api/tags")) return Response.json({ models: Object.keys(show).map((name) => ({ name })) });
    if (url.endsWith("/api/show")) return Response.json({ ...show[body!.model as string], model_info: { "qwen4.context_length": 1_048_576 } });
    if (!Array.isArray(chat)) return Response.json({ error: chat.error }, { status: chat.status });
    return new Response(chat.map((c) => `${JSON.stringify(c)}\n`).join(""), { status: 200 });
  }) as typeof fetch;
  return { sent, fetcher };
}

describe("Ollama", () => {
  it("streams text and thinking through the native chat API, with the context size and thinking switch", async () => {
    const { sent, fetcher } = fakeOllama([
      { model: "qwen4", message: { role: "assistant", content: "", thinking: "Let me " } },
      { model: "qwen4", message: { role: "assistant", content: "", thinking: "think." } },
      { model: "qwen4", message: { role: "assistant", content: "Hello" } },
      { model: "qwen4", message: { role: "assistant", content: " there." } },
      { model: "qwen4", message: { role: "assistant", content: "" }, done: true, done_reason: "stop", prompt_eval_count: 120, eval_count: 9 },
    ]);
    const model = new OllamaModel({ model: "qwen4", baseURL: "http://127.0.0.1:11439/", contextTokens: 96_384, fetch: fetcher });
    const text: string[] = [], thinking: string[] = [];
    const reply = await model.complete({ system: "Be brief.", messages: [{ role: "user", content: "Hi" }], effort: "high", maxOutputTokens: 64_000, onText: (d) => text.push(d), onReasoning: (d) => thinking.push(d) });
    expect(model.id).toBe("ollama:qwen4");
    expect(sent[0]!.url).toBe("http://127.0.0.1:11439/api/chat");
    expect(sent[0]!.body).toMatchObject({ model: "qwen4", stream: true, think: true, options: { num_ctx: 96_384, num_predict: 16_384 }, messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "Hi" }] });
    expect(text.join("")).toBe("Hello there.");
    expect(thinking.join("")).toBe("Let me think.");
    expect(reply).toMatchObject({ text: "Hello there.", stopReason: "end", reasoning: "Let me think.", usage: { promptTokens: 120, outputTokens: 9 }, servedBy: "qwen4" });
  });

  it("returns tool calls with ids and replays them, and the tool's result by name", async () => {
    const { sent, fetcher } = fakeOllama([
      { message: { role: "assistant", content: "", tool_calls: [{ function: { name: "read", arguments: { path: "a.ts" } } }] } },
      { message: { role: "assistant", content: "" }, done: true, done_reason: "stop" },
    ]);
    const model = new OllamaModel({ model: "qwen4", contextTokens: 50_000, fetch: fetcher });
    const tools = [{ name: "read", description: "Read a file", inputSchema: { type: "object" } }];
    const first = await model.complete({ system: "s", messages: [{ role: "user", content: "Read a.ts" }], tools, effort: "off" });
    expect(sent[0]!.body).toMatchObject({ think: false, tools: [{ type: "function", function: { name: "read" } }] });
    expect(first.stopReason).toBe("tool_use");
    expect(first.toolCalls).toEqual([{ id: "call_0", name: "read", input: { path: "a.ts" } }]);
    const messages = toOllamaMessages([
      { role: "user", content: "Read a.ts" },
      { role: "assistant", content: first.text, toolCalls: first.toolCalls, raw: first.raw! },
      { role: "tool", toolCallId: "call_0", toolName: "read", content: "export {}" },
    ], model.id);
    expect(messages[1]).toEqual({ role: "assistant", content: "", tool_calls: [{ id: "call_0", function: { name: "read", arguments: { path: "a.ts" } } }] });
    expect(messages[2]).toEqual({ role: "tool", tool_name: "read", content: "export {}" });
    // "none" forbids new calls: Ollama has no tool choice, so no tools are sent.
    await model.complete({ system: "s", messages: [{ role: "user", content: "x" }], tools, toolChoice: "none" });
    expect(sent[1]!.body!.tools).toBeUndefined();
    expect(sent[1]!.body!.think).toBeUndefined();
  });

  it("reports a missing model, a stream that ends early and an unreachable server as model errors", async () => {
    const missing = new OllamaModel({ model: "nope", contextTokens: 50_000, fetch: fakeOllama({ status: 404, error: "model 'nope' not found" }).fetcher });
    await expect(missing.complete({ system: "s", messages: [{ role: "user", content: "x" }] })).rejects.toMatchObject({ kind: "invalid_request", status: 404 });
    const cut = new OllamaModel({ model: "q", contextTokens: 50_000, fetch: fakeOllama([{ message: { role: "assistant", content: "Hal" } }]).fetcher });
    await expect(cut.complete({ system: "s", messages: [{ role: "user", content: "x" }] })).rejects.toMatchObject({ kind: "network" });
    const down = new OllamaModel({ model: "q", contextTokens: 50_000, fetch: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch });
    await expect(down.complete({ system: "s", messages: [{ role: "user", content: "x" }] })).rejects.toBeInstanceOf(ModelError);
  });

  it("lists only models that chat with tools, says which think, costs nothing and needs no key", async () => {
    const { fetcher } = fakeOllama([], { "qwen4:35b": { capabilities: ["completion", "tools", "thinking", "vision"] }, "embeddinggemma:300m": { capabilities: ["embedding"] }, "phi:2b": { capabilities: ["completion"] } });
    const env = { SOCRATES_OLLAMA_URL: "http://127.0.0.1:11439" };
    expect(await listModels("ollama", env, fetcher)).toEqual([{ id: "qwen4:35b" }]);
    expect(await detectEfforts("ollama", "qwen4:35b", env, fetcher)).toEqual({ levels: ["off", "high"], default: "high" });
    expect(await detectEfforts("ollama", "phi:2b", env, fetcher)).toEqual({ levels: [], default: null });
    expect(await listPrice("ollama", "qwen4:35b")).toEqual({ input: 0, output: 0, cachedInput: null, cacheWrite: null });
    const model = makeModel("ollama", "qwen4:35b", {}, { contextTokens: 80_000 });
    expect(model).toBeInstanceOf(OllamaModel);
    expect(() => makeModel("ollama", "", {})).toThrow(/Choose an Ollama model/);
  });
});
