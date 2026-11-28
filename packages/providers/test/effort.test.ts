import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { describe, expect, it } from "vitest";
import { type Effort, ModelError, type ModelMessage } from "@socrates/contracts";
import { AnthropicModel, EFFORT_BODY, GeminiInteractionsModel, NO_EFFORTS, OpenAICompatibleModel, detectEfforts, listModels, makeModel, openRouterId } from "../src";

type Captured = { url: string; headers: Record<string, string>; body: Record<string, unknown> };

/** Answers each URL with its payload, and records what was asked. */
function fakeFetch(routes: Record<string, unknown>, captured: Captured[] = []) {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    captured.push({ url: String(url), headers, body: init?.body ? JSON.parse(String(init.body)) : {} });
    const route = Object.keys(routes).find((prefix) => String(url).startsWith(prefix));
    if (route === undefined) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(routes[route]), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

const openRouter = {
  data: [
    { id: "anthropic/claude-opus-5.5", supported_parameters: ["tools", "reasoning"], reasoning: { mandatory: true, supported_efforts: ["max", "xhigh", "high", "medium", "low"], default_effort: "high" } },
    { id: "anthropic/claude-opus-4.8", supported_parameters: ["tools"], reasoning: { mandatory: false, supported_efforts: ["max", "xhigh", "high", "medium", "low"], default_effort: "high" } },
    { id: "anthropic/claude-haiku-4.5", supported_parameters: ["tools"], reasoning: { mandatory: false, supported_efforts: null } },
    { id: "openai/gpt-5.1", supported_parameters: ["tools"], reasoning: { mandatory: false, supported_efforts: ["high", "medium", "low", "none"], default_effort: "none" } },
    { id: "google/gemini-3.8-flash", supported_parameters: ["tools"], top_provider: { max_completion_tokens: 65_536 }, reasoning: { mandatory: true, supported_efforts: ["high", "medium", "low"], default_effort: "medium" } },
    { id: "google/gemini-2.5-flash", supported_parameters: ["tools"], reasoning: { mandatory: false, supported_efforts: ["high", "low"], default_effort: "low" } },
    { id: "z-ai/glm-5.3-flash", name: "GLM 5.3 Flash", supported_parameters: ["tools", "reasoning"], reasoning: { mandatory: true, supported_efforts: ["max", "high", "low"], default_effort: "max" } },
    { id: "z-ai/glm-5.3-flash:batch", supported_parameters: ["tools"] },
    { id: "some/no-tools", supported_parameters: ["temperature"] },
  ],
};
const deepSeek = { data: [{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", max_output_tokens: 393_216, effort: { supported_levels: ["low", "high", "max"], default_level: "high" } }, { id: "deepseek-old" }] };

describe("thinking levels", () => {
  it("reads each model's levels from DeepSeek's list or OpenRouter's, weakest first, with Socrates' default", async () => {
    const fetcher = fakeFetch({ "https://openrouter.ai/api/v1/models": openRouter, "https://api.deepseek.com/models": deepSeek });
    const env = { DEEPSEEK_API_KEY: "k" };
    // DeepSeek can always think less or not at all; Socrates starts it low, as before.
    expect(await detectEfforts("deepseek", "deepseek-flash", env, fetcher)).toEqual({ levels: ["off", "low", "high", "max"], default: "low", maxOutputTokens: 393_216 });
    expect(await detectEfforts("deepseek", "deepseek-old", env, fetcher)).toEqual(NO_EFFORTS);
    // Claude's levels are written down per model, not read from OpenRouter (whose list says Opus 5.5 defaults to "high").
    const all = ["low", "medium", "high", "xhigh", "max"];
    const offline = fakeFetch({});
    expect(await detectEfforts("anthropic", "claude-opus-5-5", env, offline)).toEqual({ levels: all, default: "medium", maxOutputTokens: 128_000 });
    expect((await detectEfforts("anthropic", "claude-opus-5", env, offline)).levels).toEqual(all);
    expect((await detectEfforts("anthropic", "claude-fable-5-2", env, offline)).levels).toEqual(all);
    expect(await detectEfforts("anthropic", "claude-sonnet-5-5", env, offline)).toEqual({ levels: ["off", ...all], default: "high", maxOutputTokens: 128_000 });
    expect(await detectEfforts("anthropic", "claude-haiku-5-5", env, offline)).toEqual({ levels: ["off", ...all], default: "medium", maxOutputTokens: 128_000 });
    expect((await detectEfforts("anthropic", "claude-opus-4-8", env, offline)).levels).toEqual(["off", ...all]);
    expect(await detectEfforts("anthropic", "claude-haiku-4-5-20251001", env, fetcher)).toEqual(NO_EFFORTS);
    expect(await detectEfforts("anthropic", "claude-unknown-9", env, fetcher)).toEqual(NO_EFFORTS);
    // OpenAI's "none" is "off".
    expect(await detectEfforts("openai", "gpt-5.1", env, fetcher)).toEqual({ levels: ["off", "low", "medium", "high"], default: "off" });
    // Gemini starts low, and its own API cannot turn thinking off.
    expect(await detectEfforts("gemini", "gemini-3.8-flash", env, fetcher)).toEqual({ levels: ["low", "medium", "high"], default: "low", maxOutputTokens: 65_536 });
    expect((await detectEfforts("gemini", "gemini-2.5-flash", env, fetcher)).levels).toEqual(["low", "high"]);
    expect(await detectEfforts("openrouter", "z-ai/glm-5.3-flash", env, fetcher)).toEqual({ levels: ["low", "high", "max"], default: "max" });
    expect(await detectEfforts("openrouter", "unknown/model", env, fetcher)).toEqual(NO_EFFORTS);
    // A list that cannot be read leaves the model's own default in place.
    expect(await detectEfforts("deepseek", "deepseek-flash", env, fakeFetch({}))).toEqual(NO_EFFORTS);
  });

  it("finds a direct model under its OpenRouter name", () => {
    expect([openRouterId("anthropic", "claude-opus-5-5"), openRouterId("anthropic", "claude-sonnet-5"), openRouterId("anthropic", "claude-haiku-4-5-20251001"), openRouterId("openai", "gpt-6.1-sol"), openRouterId("gemini", "gemini-3.8-flash"), openRouterId("deepseek", "deepseek-flash")])
      .toEqual(["anthropic/claude-opus-5.5", "anthropic/claude-sonnet-5", "anthropic/claude-haiku-4.5", "openai/gpt-6.1-sol", "google/gemini-3.8-flash", null]);
  });

  it("asks each provider in its own words, with a request's level over the client's default", async () => {
    expect(EFFORT_BODY.deepseek!("off")).toEqual({ thinking: { type: "disabled" } });
    expect(EFFORT_BODY.deepseek!("max")).toEqual({ reasoning_effort: "max" });
    expect(EFFORT_BODY.openai!("off")).toEqual({ reasoning_effort: "none" });
    expect(EFFORT_BODY.openai!("xhigh")).toEqual({ reasoning_effort: "xhigh" });
    expect(EFFORT_BODY.openrouter!("off")).toEqual({ reasoning: { enabled: false } });
    expect(EFFORT_BODY.openrouter!("high")).toEqual({ reasoning: { enabled: true, effort: "high" } });

    const completion = { id: "c", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }] };
    const captured: Captured[] = [];
    const model = new OpenAICompatibleModel({ model: "deepseek-flash", provider: "deepseek", effort: "low", effortBody: EFFORT_BODY.deepseek!, client: new OpenAI({ apiKey: "test", maxRetries: 0, fetch: fakeFetch({ "": completion }, captured) }) });
    await model.complete({ system: "s", messages: [{ role: "user", content: "hi" }] });
    await model.complete({ system: "s", messages: [{ role: "user", content: "hi" }], effort: "off" });
    expect(captured.map((c) => [c.body.reasoning_effort, c.body.thinking])).toEqual([["low", undefined], [undefined, { type: "disabled" }]]);

    const reply = { id: "m", type: "message", role: "assistant", model: "claude-opus-4-8", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } };
    const sent: Captured[] = [];
    const claude = new AnthropicModel({ model: "claude-opus-4-8", client: new Anthropic({ apiKey: "test", maxRetries: 0, fetch: fakeFetch({ "": reply }, sent) }) });
    await claude.complete({ system: "s", messages: [{ role: "user", content: "hi" }] });
    await claude.complete({ system: "s", messages: [{ role: "user", content: "hi" }], effort: "xhigh" });
    await claude.complete({ system: "s", messages: [{ role: "user", content: "hi" }], effort: "off" });
    // A level also turns on adaptive thinking with its readable summary.
    expect(sent.map((c) => [c.body.output_config, c.body.thinking])).toEqual([[undefined, undefined], [{ effort: "xhigh" }, { type: "adaptive", display: "summarized" }], [undefined, { type: "disabled" }]]);

    const asked: Captured[] = [];
    const gemini = new GeminiInteractionsModel({ model: "gemini-3.8-flash", apiKey: "test", fetch: fakeFetch({ "": { status: "completed", steps: [] } }, asked) });
    await gemini.complete({ system: "s", messages: [{ role: "user", content: "hi" }] });
    await gemini.complete({ system: "s", messages: [{ role: "user", content: "hi" }], effort: "high" });
    expect(asked.map((c) => (c.body.generation_config as { thinking_level: string }).thinking_level)).toEqual(["low", "high"]);
  });
});

describe("Claude thinking per model", () => {
  const reply = { id: "m", type: "message", role: "assistant", model: "x", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } };
  const ask = async (model: string, effort?: Effort) => {
    const sent: Captured[] = [];
    await new AnthropicModel({ model, client: new Anthropic({ apiKey: "test", maxRetries: 0, fetch: fakeFetch({ "": reply }, sent) }) })
      .complete({ system: "s", messages: [{ role: "user", content: "hi" }], ...(effort ? { effort } : {}) });
    const { thinking, output_config } = sent[0]!.body;
    return { thinking, output_config, beta: sent[0]!.headers["anthropic-beta"] ?? "" };
  };
  const drop = { prefix_mismatch_behavior: "drop_block" };

  it("turns thinking off in each model's own way, and never where it cannot stop", async () => {
    // Sonnet 5.5 refuses "disabled": its off is between_tools, alone, with no effort (so never xhigh or max) and no binding.
    expect(await ask("claude-sonnet-5-5", "off")).toEqual({ thinking: { type: "between_tools" }, output_config: undefined, beta: "server-side-fallback-2026-07-01" });
    // Haiku 5.5 takes "disabled", again without an effort above its default.
    expect(await ask("claude-haiku-5-5", "off")).toEqual({ thinking: { type: "disabled" }, output_config: undefined, beta: "" });
    // Opus 5.5 always thinks: "off" becomes its weakest level.
    expect(await ask("claude-opus-5-5", "off")).toEqual({ thinking: { type: "adaptive", display: "summarized", block_binding: drop }, output_config: { effort: "low" }, beta: "server-side-fallback-2026-07-01,thinking-binding-controls-2026-08-01" });
    expect((await ask("claude-fable-5-2", "off")).output_config).toEqual({ effort: "low" });
    expect((await ask("claude-opus-5", "off")).thinking).toEqual({ type: "adaptive", display: "summarized" });
  });

  it("sends a level the model knows, the nearest one otherwise, and none to Haiku 4.5", async () => {
    expect(await ask("claude-sonnet-5-5", "max")).toEqual({ thinking: { type: "adaptive", display: "summarized", block_binding: drop }, output_config: { effort: "max" }, beta: "server-side-fallback-2026-07-01,thinking-binding-controls-2026-08-01" });
    expect((await ask("claude-haiku-5-5", "minimal")).output_config).toEqual({ effort: "low" });
    expect((await ask("claude-sonnet-4-6", "xhigh")).output_config).toEqual({ effort: "high" });
    expect(await ask("claude-haiku-4-5", "low")).toEqual({ thinking: undefined, output_config: undefined, beta: "" });
    expect(await ask("claude-haiku-4-5", "off")).toEqual({ thinking: undefined, output_config: undefined, beta: "" });
    // With no level, preserved-thinking models still get the binding; the others get nothing.
    expect(await ask("claude-haiku-5-5")).toEqual({ thinking: { type: "adaptive", block_binding: drop }, output_config: undefined, beta: "thinking-binding-controls-2026-08-01" });
    expect(await ask("claude-opus-4-8")).toEqual({ thinking: undefined, output_config: undefined, beta: "" });
  });

  it("offers the refusal fallback where its default form is accepted", async () => {
    for (const model of ["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5"]) expect((await ask(model)).beta).toContain("server-side-fallback-2026-07-01");
    for (const model of ["claude-haiku-5-5", "claude-haiku-4-5", "claude-mythos-5-2"]) expect((await ask(model)).beta).not.toContain("server-side-fallback");
  });
});

describe("Claude history edits and preserved thinking", () => {
  // Socrates rewrites messages[0] (capabilities) and swaps tools mid-turn; earlier thinking is replayed after that edit.
  const history: ModelMessage[] = [
    { role: "user", content: "<ACTIVE_CAPABILITIES>skill: pdf</ACTIVE_CAPABILITIES> go" },
    { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "read", input: {} }], raw: { provider: "anthropic", content: [{ type: "thinking", thinking: "", signature: "sig" }, { type: "tool_use", id: "t1", name: "read", input: {} }] } },
    { role: "tool", toolCallId: "t1", toolName: "read", content: "file" },
  ];
  const ok = { id: "m", type: "message", role: "assistant", model: "x", content: [{ type: "text", text: "done" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } };
  const bound = { type: "error", error: { type: "invalid_request_error", message: "messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to \"drop_block\"." } };
  /** Answers 400 to any request that still replays a thinking block, as an enforced account does after an edit. */
  const enforced = (sent: Captured[]) => (async (url: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    const body = JSON.parse(String(init?.body));
    sent.push({ url: String(url), headers, body });
    const replaysThinking = JSON.stringify(body.messages).includes('"type":"thinking"');
    const dropping = body.thinking?.block_binding?.prefix_mismatch_behavior === "drop_block";
    if (replaysThinking && !dropping) return new Response(JSON.stringify(bound), { status: 400, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ ...ok, ...(dropping ? { input_transformations: [{ type: "thinking_dropped", path: "messages.1.content.0", reason: "prefix_binding_mismatch" }] } : {}) }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  it("asks the API to drop thinking an edit invalidated, and reports what it dropped", async () => {
    const sent: Captured[] = [];
    const res = await new AnthropicModel({ model: "claude-sonnet-5-5", client: new Anthropic({ apiKey: "test", maxRetries: 0, fetch: enforced(sent) }) })
      .complete({ system: "s", messages: history, effort: "medium" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.headers["anthropic-beta"]).toContain("thinking-binding-controls-2026-08-01");
    expect((sent[0]!.body.thinking as { block_binding: unknown }).block_binding).toEqual({ prefix_mismatch_behavior: "drop_block" });
    // The replayed block itself goes back unchanged; the API decides what to drop.
    expect((sent[0]!.body.messages as { content: unknown }[])[1]!.content).toEqual((history[1] as { raw: { content: unknown } }).raw.content);
    expect(res.text).toBe("done");
    expect(res.meta?.input_transformations).toEqual([{ type: "thinking_dropped", path: "messages.1.content.0", reason: "prefix_binding_mismatch" }]);
  });

  it("with thinking off, which cannot carry the binding, asks once more without earlier thinking", async () => {
    for (const model of ["claude-sonnet-5-5", "claude-haiku-5-5"]) {
      const sent: Captured[] = [];
      const res = await new AnthropicModel({ model, client: new Anthropic({ apiKey: "test", maxRetries: 0, fetch: enforced(sent) }) })
        .complete({ system: "s", messages: history, effort: "off" });
      expect(sent).toHaveLength(2);
      expect((sent[0]!.body.thinking as { block_binding?: unknown }).block_binding).toBeUndefined();
      expect((sent[1]!.body.messages as { content: unknown }[])[1]!.content).toEqual([{ type: "tool_use", id: "t1", name: "read", input: {} }]);
      expect(res.text).toBe("done");
      expect(res.meta?.thinking_stripped).toBe(true);
    }
  });

  it("does not retry other bad requests", async () => {
    const sent: Captured[] = [];
    const failing = (async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(url), headers: {}, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "max_tokens: too large" } }), { status: 400, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const err = await new AnthropicModel({ model: "claude-sonnet-5-5", client: new Anthropic({ apiKey: "test", maxRetries: 0, fetch: failing }) })
      .complete({ system: "s", messages: history, effort: "off" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelError);
    expect(sent).toHaveLength(1);
  });
});

describe("Anthropic credentials", () => {
  it("sends ANTHROPIC_AUTH_TOKEN as a bearer token and an API key as x-api-key", async () => {
    const reply = { id: "m", type: "message", role: "assistant", model: "x", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } };
    const viaToken: Captured[] = [];
    const tokenModel = makeModel("anthropic", "claude-haiku-5-5", { ANTHROPIC_AUTH_TOKEN: "tok" }) as AnthropicModel;
    const tokenClient = (tokenModel as unknown as { client: Anthropic }).client.withOptions({ fetch: fakeFetch({ "": reply }, viaToken), maxRetries: 0 });
    await new AnthropicModel({ model: "claude-haiku-5-5", client: tokenClient }).complete({ system: "s", messages: [{ role: "user", content: "hi" }] });
    expect(viaToken[0]!.headers.authorization).toBe("Bearer tok");
    expect(viaToken[0]!.headers["x-api-key"]).toBeUndefined();

    const viaKey: Captured[] = [];
    const keyModel = makeModel("anthropic", "claude-haiku-5-5", { ANTHROPIC_API_KEY: "key", ANTHROPIC_AUTH_TOKEN: "tok" }) as AnthropicModel;
    const keyClient = (keyModel as unknown as { client: Anthropic }).client.withOptions({ fetch: fakeFetch({ "": reply }, viaKey), maxRetries: 0 });
    await new AnthropicModel({ model: "claude-haiku-5-5", client: keyClient }).complete({ system: "s", messages: [{ role: "user", content: "hi" }] });
    expect(viaKey[0]!.headers["x-api-key"]).toBe("key");
    expect(viaKey[0]!.headers.authorization).toBeUndefined();
  });
});

describe("replaying a reply cut off while thinking", () => {
  it("sends its empty text rather than null, which DeepSeek refuses without tool calls", async () => {
    const completion = { id: "c", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }] };
    const captured: Captured[] = [];
    const model = new OpenAICompatibleModel({ model: "deepseek-flash", provider: "deepseek", client: new OpenAI({ apiKey: "test", maxRetries: 0, fetch: fakeFetch({ "": completion }, captured) }) });
    await model.complete({ system: "s", messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: "", raw: { provider: "deepseek:deepseek-flash", content: { role: "assistant", content: null, reasoning_content: "long thought" } } },
      { role: "user", content: "Answer now." },
    ] });
    expect((captured[0]!.body.messages as unknown[])[2]).toEqual({ role: "assistant", content: "", reasoning_content: "long thought" });
  });
});

describe("model lists", () => {
  it("offers only models that can call tools, from each provider's own list, keeping keys in headers", async () => {
    const captured: Captured[] = [];
    const fetcher = fakeFetch({
      "https://openrouter.ai/api/v1/models": openRouter,
      "https://api.deepseek.com/models": deepSeek,
      "https://api.openai.com/v1/models": { data: [{ id: "gpt-6.1-sol" }, { id: "gpt-realtime" }, { id: "text-embedding-3-small" }, { id: "o3" }, { id: "gpt-image-2" }] },
      "https://generativelanguage.googleapis.com/v1beta/models": { models: [{ name: "models/gemini-3.8-flash", displayName: "Gemini 3.8 Flash", supportedGenerationMethods: ["generateContent"] }, { name: "models/gemini-embedding-2", supportedGenerationMethods: ["embedContent"] }, { name: "models/imagen-5", supportedGenerationMethods: ["predict"] }, { name: "models/gemini-3.8-flash-tts", supportedGenerationMethods: ["generateContent"] }, { name: "models/gemini-3-pro-image", supportedGenerationMethods: ["generateContent"] }] },
      "https://api.anthropic.com/v1/models": { data: [{ type: "model", id: "claude-opus-5-5", display_name: "Claude Opus 5.5", created_at: "2026-01-01T00:00:00Z" }], has_more: false, first_id: "claude-opus-5-5", last_id: "claude-opus-5-5" },
    }, captured);
    const env = { DEEPSEEK_API_KEY: "ds-key", OPENAI_API_KEY: "oa-key", GEMINI_API_KEY: "gm-key", ANTHROPIC_API_KEY: "an-key" };
    expect(await listModels("openrouter", env, fetcher)).toEqual([
      { id: "anthropic/claude-opus-5.5" }, { id: "anthropic/claude-opus-4.8" }, { id: "anthropic/claude-haiku-4.5" }, { id: "openai/gpt-5.1" },
      { id: "google/gemini-3.8-flash" }, { id: "google/gemini-2.5-flash" }, { id: "z-ai/glm-5.3-flash", name: "GLM 5.3 Flash" },
    ]);
    expect(await listModels("deepseek", env, fetcher)).toEqual([{ id: "deepseek-flash", name: "DeepSeek-V4.1-Flash" }, { id: "deepseek-old" }]);
    expect(await listModels("openai", env, fetcher)).toEqual([{ id: "gpt-6.1-sol" }, { id: "o3" }]);
    expect(await listModels("gemini", env, fetcher)).toEqual([{ id: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }]);
    expect(await listModels("anthropic", env, fetcher)).toEqual([{ id: "claude-opus-5-5", name: "Claude Opus 5.5" }]);
    for (const c of captured) expect(c.url).not.toMatch(/key/);
    expect(captured.find((c) => c.url.startsWith("https://api.openai.com"))!.headers.authorization).toBe("Bearer oa-key");
    expect(captured.find((c) => c.url.startsWith("https://generativelanguage"))!.headers["x-goog-api-key"]).toBe("gm-key");
    expect(captured.find((c) => c.url.startsWith("https://api.anthropic.com"))!.headers["x-api-key"]).toBe("an-key");
    // A list is kept for a while: asking again does not fetch again.
    const before = captured.length;
    await listModels("openai", env, fetcher);
    expect(captured.length).toBe(before);
  });
});
