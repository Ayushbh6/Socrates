import type { ModelClient } from "@socrates/contracts";
import { ScriptedModel } from "@socrates/providers";
import { describe, expect, it } from "vitest";
import { home, server } from "./helpers";

function recorder() {
  const built: { id: string; options: { contextTokens?: number } | undefined; env: Record<string, string | undefined> }[] = [];
  const makeModel = (provider: string, model: string, env: Record<string, string | undefined>, options?: { contextTokens?: number }): ModelClient => {
    built.push({ id: `${provider}:${model}`, options, env });
    return new ScriptedModel(`${provider}:${model}`, []);
  };
  return { built, makeModel };
}
const budgetsOf = (rt: { socrates: unknown }) => (rt.socrates as { budgets: { ceiling: number; trigger: number; target: number } }).budgets;

describe("the context limit and Ollama", () => {
  it("defaults to 180K, scales compaction with a chosen limit and tells every model", async () => {
    const { built, makeModel } = recorder();
    const { rt, request } = await server(home({ settings: { chat: { provider: "deepseek", model: "deepseek-flash" } } }), { makeModel, env: { DEEPSEEK_API_KEY: "sk-test" } });
    expect((await request("GET", "/api/status")).json().context).toEqual({ ceiling: 180_000, trigger: 160_000, target: 80_000 });
    expect(budgetsOf(rt)).toMatchObject({ ceiling: 180_000, trigger: 160_000 });
    expect((await request("PUT", "/api/settings", { contextTokens: 20_000 })).statusCode).toBe(400);
    expect((await request("PUT", "/api/settings", { contextTokens: 90_000 })).statusCode).toBe(200);
    expect((await request("GET", "/api/status")).json().context).toEqual({ ceiling: 90_000, trigger: 80_000, target: 40_000 });
    expect(budgetsOf(rt)).toMatchObject({ ceiling: 90_000, trigger: 80_000, target: 40_000 });
    expect(built.at(-1)!.options?.contextTokens).toBe(90_000);
  });

  it("chats and routes on a local Ollama model without a key, at the address in settings", async () => {
    const { built, makeModel } = recorder();
    const { request } = await server(home({ settings: { chat: { provider: "ollama", model: "qwen4:35b" }, ollama: { url: "http://127.0.0.1:11439" } } }), {
      makeModel, env: {}, listModels: async (provider) => (provider === "ollama" ? [{ id: "qwen4:35b" }] : []),
    });
    const models = (await request("GET", "/api/status")).json().models;
    expect(models.chat).toMatchObject({ provider: "ollama", model: "qwen4:35b" });
    expect(models.router).toMatchObject({ provider: "ollama", model: "qwen4:35b" });
    expect(built.map((b) => b.id)).toEqual(expect.arrayContaining(["ollama:qwen4:35b"]));
    expect(built[0]!.env.SOCRATES_OLLAMA_URL).toBe("http://127.0.0.1:11439");
    expect((await request("GET", "/api/models?provider=ollama")).json()).toEqual({ models: [{ id: "qwen4:35b" }] });
    expect((await request("PUT", "/api/settings", { ollama: { url: "http://user:pw@host:1" } })).statusCode).toBe(400);
  });
});
