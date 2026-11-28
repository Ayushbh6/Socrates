import { describe, expect, it } from "vitest";
import { type McpServerView, joinArgs, parsePairs, savedLines, serverBadge, splitArgs } from "../src/lib/capabilities";

const server = (patch: Partial<McpServerView>): McpServerView => ({ name: "s", transport: "stdio", env: [], headers: [], disabled: false, needs: [], state: "loaded", availability: "available", tools: 3, ...patch });

describe("the add-server form", () => {
  it("splits arguments as a shell would and joins them back to the same list", () => {
    expect(splitArgs(`-y @modelcontextprotocol/server-filesystem "/Users/me/My Documents" '--name=a b' C:\\Tools\\x`)).toEqual({ args: ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/My Documents", "--name=a b", "C:\\Tools\\x"] });
    expect(splitArgs("  ")).toEqual({ args: [] });
    expect(splitArgs(`a "" b`)).toEqual({ args: ["a", "", "b"] });
    expect(splitArgs(`one\\ arg "say \\"hi\\""`)).toEqual({ args: ["one arg", `say "hi"`] });
    expect(splitArgs(`"open`)).toEqual({ error: "An argument's double quote is not closed." });
    for (const args of [["-y", "pkg"], ["a b", `q"uote`, "back\\slash", "", "it's"]]) {
      const joined = splitArgs(joinArgs(args));
      expect(joined).toEqual({ args });
    }
  });

  it("reads NAME=value and Name: value lines, keeping a saved name left empty", () => {
    expect(parsePairs("TOKEN=abc=def\n\n  DEBUG = 1 \n", "=")).toEqual({ values: { TOKEN: "abc=def", DEBUG: "1" } });
    expect(parsePairs(savedLines(["TOKEN", "HOST"], "=") .replace("HOST=", "HOST=example.com"), "=", ["TOKEN", "HOST"])).toEqual({ values: { TOKEN: null, HOST: "example.com" } });
    expect(parsePairs("Authorization: Bearer x:y", ":")).toEqual({ values: { Authorization: "Bearer x:y" } });
    expect(parsePairs(savedLines(["Authorization"], ":"), ":", ["Authorization"])).toEqual({ values: { Authorization: null } });
    expect(parsePairs("NEW=", "=", ["OLD"])).toEqual({ values: { NEW: "" } });
    expect(parsePairs("just words", "=")).toEqual({ error: "Line 1: write NAME=value." });
  });

  it("says what each server is doing, or waiting for", () => {
    expect(serverBadge(server({}))).toEqual({ label: "3 tools", tone: "good" });
    expect(serverBadge(server({ tools: 1 }))).toEqual({ label: "1 tool", tone: "good" });
    expect(serverBadge(server({ state: "new" }))).toEqual({ label: "Added · after restart", tone: "warn" });
    expect(serverBadge(server({ state: "changed" }))).toEqual({ label: "Changed · after restart", tone: "warn" });
    expect(serverBadge(server({ availability: "authentication_required", needs: ["GITHUB_TOKEN"] }))).toEqual({ label: "Needs GITHUB_TOKEN", tone: "bad" });
    expect(serverBadge(server({ availability: "offline" }))).toEqual({ label: "Not reachable", tone: "bad" });
    expect(serverBadge(server({ availability: "disabled" }))).toEqual({ label: "Off", tone: "muted" });
    expect(serverBadge(server({ transport: "invalid", problem: "x" }))).toEqual({ label: "Cannot be used", tone: "bad" });
  });
});
