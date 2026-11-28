import { existsSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { readMcpConfig } from "@socrates/capabilities";
import { describe, expect, it } from "vitest";
import { maskArgs, maskUrl, parsePastedMcp } from "../src/capabilities";
import { readZip } from "../src/zip";
import { PORT, home, server, tempDir } from "./helpers";

/** One zip entry; `mode` sets Unix file type bits, `size` lies about the uncompressed size, `stored` skips deflate. */
interface Entry { name: string; data?: string | Buffer; mode?: number; size?: number; stored?: boolean }

/** A zip built by hand, so the tests can make archives no zip tool would. */
function zip(entries: Entry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data ?? "", "utf8");
    const packed = e.stored ? data : deflateRawSync(data);
    const name = Buffer.from(e.name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(e.stored ? 0 : 8, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(e.size ?? data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(e.stored ? 0 : 8, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(e.size ?? data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((e.mode ?? (e.name.endsWith("/") ? 0o040755 : 0o100644)) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, packed);
    centrals.push(central, name);
    offset += local.length + name.length + packed.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const SKILL = (name: string | null, description = "Writes release notes from the changelog.") =>
  `---\n${name ? `name: ${name}\n` : ""}description: ${description}\n---\n\n# Release notes\n\nRead CHANGELOG.md, then write the notes.\n`;

async function setup() {
  const config = home();
  const s = await server(config);
  const upload = (filename: string, data: Buffer | string, replace = false) =>
    s.app.inject({ method: "POST", url: `/api/skills?filename=${encodeURIComponent(filename)}${replace ? "&replace=true" : ""}`, headers: { host: `127.0.0.1:${PORT}`, authorization: `Bearer ${s.token}`, "content-type": "application/octet-stream" }, payload: Buffer.isBuffer(data) ? data : Buffer.from(data) });
  return { ...s, config, upload, mcpFile: path.join(config.home, "mcp.json"), skills: path.join(config.home, "skills") };
}

describe("MCP servers from settings", () => {
  it("adds, lists and removes servers, sends back variable and header names but never their values, and writes mcp.json privately and atomically", async () => {
    const { request, mcpFile, config } = await setup();
    expect((await request("GET", "/api/mcp")).json()).toEqual({ servers: [], removed: [], pending: false, problems: [], canApply: true });

    const github = await request("PUT", "/api/mcp/github", { transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github", "--token=ghp_abcdefghijklmnop1234"], env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_secretvalue123456789" } });
    expect(github.statusCode).toBe(200);
    expect(github.json()).toMatchObject({ replaced: false, pending: true });
    const remote = await request("PUT", "/api/mcp/linear", { transport: "http", url: "https://mcp.example.com/mcp?api_key=k-very-secret&team=core", headers: { Authorization: "Bearer header-secret-999" } });
    expect(remote.statusCode).toBe(200);

    const listed = await request("GET", "/api/mcp");
    for (const secret of ["ghp_secretvalue123456789", "header-secret-999", "k-very-secret", "ghp_abcdefghijklmnop1234"]) expect(listed.body).not.toContain(secret);
    expect(listed.json().servers).toEqual([
      { name: "github", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github", "--token=•••"], argsHidden: true, env: ["GITHUB_PERSONAL_ACCESS_TOKEN"], headers: [], disabled: false, needs: [], state: "new" },
      { name: "linear", transport: "http", url: "https://mcp.example.com/mcp?api_key=•••&team=core", urlHidden: true, env: [], headers: ["Authorization"], disabled: false, needs: [], state: "new" },
    ]);

    // The file is in the common mcpServers shape, readable only by the user, and nothing is left beside it.
    expect(statSync(mcpFile).mode & 0o777).toBe(0o600);
    expect(readdirSync(config.home).filter((f) => f.includes("mcp.json"))).toEqual(["mcp.json"]);
    expect(JSON.parse(readFileSync(mcpFile, "utf8"))).toEqual({ mcpServers: {
      github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github", "--token=ghp_abcdefghijklmnop1234"], env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_secretvalue123456789" } },
      linear: { type: "http", url: "https://mcp.example.com/mcp?api_key=k-very-secret&team=core", headers: { Authorization: "Bearer header-secret-999" } },
    } });
    expect(readMcpConfig(mcpFile, {}).servers.map((s) => [s.name, s.transport])).toEqual([["github", "stdio"], ["linear", "http"]]);

    // An edit sends null for what it did not see: the saved secret, arguments and address are kept.
    const edited = await request("PUT", "/api/mcp/github", { transport: "stdio", command: "npx", args: null, env: { GITHUB_PERSONAL_ACCESS_TOKEN: null, GITHUB_HOST: "github.example.com" } });
    expect(edited.json()).toMatchObject({ replaced: true });
    expect(JSON.parse(readFileSync(mcpFile, "utf8")).mcpServers.github).toEqual({ command: "npx", args: ["-y", "@modelcontextprotocol/server-github", "--token=ghp_abcdefghijklmnop1234"], env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_secretvalue123456789", GITHUB_HOST: "github.example.com" } });
    expect((await request("PUT", "/api/mcp/linear", { transport: "http", url: null, headers: { Authorization: null } })).statusCode).toBe(200);
    expect(JSON.parse(readFileSync(mcpFile, "utf8")).mcpServers.linear.url).toBe("https://mcp.example.com/mcp?api_key=k-very-secret&team=core");
    expect((await request("PUT", "/api/mcp/linear", { transport: "http", url: null, headers: { "X-Unknown": null } })).json().error.message).toContain("no saved header X-Unknown");

    // An edit that leaves out `disabled` or a working folder never switches a server on or moves it.
    await request("PUT", "/api/mcp/quiet", { transport: "stdio", command: "node", cwd: "/srv/tools", disabled: true });
    await request("PUT", "/api/mcp/quiet", { transport: "stdio", command: "node", args: ["x.js"] });
    expect(JSON.parse(readFileSync(mcpFile, "utf8")).mcpServers.quiet).toEqual({ command: "node", args: ["x.js"], cwd: "/srv/tools", disabled: true });
    expect((await request("DELETE", "/api/mcp/quiet")).statusCode).toBe(204);

    // Names and shapes are checked; nothing is written for a bad request.
    const before = readFileSync(mcpFile, "utf8");
    for (const [name, body] of [
      ["has.dot", { transport: "stdio", command: "x" }],
      ["ok", { transport: "stdio", command: "" }],
      ["ok", { transport: "http", url: "ftp://example.com" }],
      ["ok", { transport: "http", url: "https://x", headers: { "Bad Header": "v" } }],
      ["ok", { transport: "http", url: "https://x", headers: { Authorization: "a\r\nInjected: 1" } }],
      ["ok", { transport: "stdio", command: "x", env: { "1BAD": "v" } }],
      ["ok", { transport: "websocket", url: "wss://x" }],
    ] as const) {
      const response = await request("PUT", `/api/mcp/${encodeURIComponent(name)}`, body);
      expect(response.statusCode, `${name} ${JSON.stringify(body)}`).toBe(400);
    }
    expect(readFileSync(mcpFile, "utf8")).toBe(before);

    expect((await request("DELETE", "/api/mcp/linear")).statusCode).toBe(204);
    expect((await request("DELETE", "/api/mcp/linear")).statusCode).toBe(404);
    expect(Object.keys(JSON.parse(readFileSync(mcpFile, "utf8")).mcpServers)).toEqual(["github"]);
  });

  it("imports pasted Claude Desktop, Claude Code and VS Code configurations into Socrates' mcp.json, all or nothing", async () => {
    const { request, mcpFile } = await setup();
    const desktop = { mcpServers: { filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"], env: { DEBUG: 1 }, autoApprove: ["read_file"] }, notion: { type: "http", url: "https://mcp.notion.com/mcp", headers: { Authorization: "Bearer ${NOTION_TOKEN}" } } } };
    const response = await request("POST", "/api/mcp/import", { json: JSON.stringify(desktop) });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ added: ["filesystem", "notion"], replaced: [], ignored: ["filesystem.autoApprove"] });
    expect(JSON.parse(readFileSync(mcpFile, "utf8")).mcpServers).toEqual({
      filesystem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"], env: { DEBUG: "1" } },
      notion: { type: "http", url: "https://mcp.notion.com/mcp", headers: { Authorization: "Bearer ${NOTION_TOKEN}" } },
    });
    // A `${NAME}` reference stays a reference, and an unset one is named.
    expect(response.json().servers.find((s: { name: string }) => s.name === "notion")).toMatchObject({ headers: ["Authorization"], needs: ["NOTION_TOKEN"] });

    // Bare maps, VS Code's servers, Windsurf's serverUrl and Claude Code's streamable types; a same-named server is replaced.
    expect((await request("POST", "/api/mcp/import", { json: JSON.stringify({ notion: { serverUrl: "https://mcp.notion.com/v2/mcp" } }) })).json()).toMatchObject({ added: [], replaced: ["notion"] });
    expect(JSON.parse(readFileSync(mcpFile, "utf8")).mcpServers.notion).toEqual({ type: "http", url: "https://mcp.notion.com/v2/mcp" });
    expect(parsePastedMcp(JSON.stringify({ servers: { playwright: { type: "stdio", command: "npx", args: ["@playwright/mcp@latest"] } } })).servers).toEqual([{ name: "playwright", input: { transport: "stdio", command: "npx", args: ["@playwright/mcp@latest"], env: {} } }]);
    expect(parsePastedMcp(JSON.stringify({ mcpServers: { a: { type: "streamable-http", url: "http://127.0.0.1:9000/mcp" } } })).servers[0]!.input).toMatchObject({ transport: "http", url: "http://127.0.0.1:9000/mcp" });

    // Refused whole, with a reason, and nothing written.
    const before = readFileSync(mcpFile, "utf8");
    for (const [json, reason] of [
      ["{not json", "not valid JSON"],
      [JSON.stringify({ command: "npx" }), "without a name"],
      [JSON.stringify({ mcpServers: { ok: { command: "npx" }, old: { type: "sse", url: "https://x/sse" } } }), "SSE"],
      [JSON.stringify({ mcpServers: { "bad name": { command: "npx" } } }), "cannot be a server name"],
      [JSON.stringify({ mcpServers: {} }), "no servers"],
      [JSON.stringify({ mcpServers: { x: { url: "not a url" } } }), "not an http"],
    ]) {
      const refused = await request("POST", "/api/mcp/import", { json });
      expect(refused.statusCode, json).toBe(400);
      expect(refused.json().error.message, json).toContain(reason);
    }
    expect(readFileSync(mcpFile, "utf8")).toBe(before);
  });

  it("never overwrites an mcp.json it cannot read, or one that is a symbolic link", async () => {
    const { request, mcpFile } = await setup();
    writeFileSync(mcpFile, "{ broken");
    const refused = await request("PUT", "/api/mcp/a", { transport: "stdio", command: "x" });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.message).toContain("not valid JSON");
    expect(readFileSync(mcpFile, "utf8")).toBe("{ broken");
    expect((await request("GET", "/api/mcp")).json().problems[0]).toContain("mcp.json is not valid JSON");

    const real = path.join(tempDir(), "elsewhere.json");
    writeFileSync(real, JSON.stringify({ mcpServers: {} }));
    rmSync(mcpFile);
    symlinkSync(real, mcpFile);
    expect((await request("PUT", "/api/mcp/a", { transport: "stdio", command: "x" })).json().error.message).toContain("symbolic link");
    expect(readFileSync(real, "utf8")).toBe(JSON.stringify({ mcpServers: {} }));
  });

  it("says a change is pending until Socrates is rebuilt, applies it through the idle-only rebuild, and refuses that while Socrates works", async () => {
    const { request, rt } = await setup();
    await request("PUT", "/api/mcp/tracker", { transport: "stdio", command: "node", args: ["tracker.js"], disabled: true });
    expect((await request("GET", "/api/mcp")).json()).toMatchObject({ pending: true, servers: [{ name: "tracker", state: "new" }] });

    // While anything works, Apply is refused with busy and nothing restarts.
    const busy = rt.busy.bind(rt);
    rt.busy = () => true;
    expect((await request("GET", "/api/mcp")).json().canApply).toBe(false);
    const refused = await request("POST", "/api/capabilities/apply");
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe("busy");
    rt.busy = busy;

    const applied = await request("POST", "/api/capabilities/apply");
    expect(applied.statusCode).toBe(200);
    expect(applied.json()).toMatchObject({ pending: false, removed: [], servers: [{ name: "tracker", state: "loaded", availability: "disabled", tools: 0 }] });

    // A change to a loaded server, and a removal, are pending again until the next rebuild.
    await request("PUT", "/api/mcp/tracker", { transport: "stdio", command: "node", args: ["tracker.js", "--verbose"], disabled: true });
    expect((await request("GET", "/api/mcp")).json()).toMatchObject({ pending: true, servers: [{ name: "tracker", state: "changed" }] });
    await request("DELETE", "/api/mcp/tracker");
    expect((await request("GET", "/api/mcp")).json()).toMatchObject({ pending: true, servers: [], removed: ["tracker"] });
    await request("POST", "/api/capabilities/apply");
    expect((await request("GET", "/api/mcp")).json()).toMatchObject({ pending: false, removed: [] });
  });

  it("asks for the session", async () => {
    const { app } = await setup();
    for (const [method, url] of [["GET", "/api/mcp"], ["PUT", "/api/mcp/x"], ["POST", "/api/mcp/import"], ["POST", "/api/capabilities/apply"], ["GET", "/api/skills"], ["POST", "/api/skills?filename=a.md"], ["DELETE", "/api/skills/a"]] as const) {
      expect((await app.inject({ method, url, headers: { host: `127.0.0.1:${PORT}` } })).statusCode, url).toBe(401);
    }
  });
});

describe("Skills from settings", () => {
  it("installs a .md as skills/<name>/SKILL.md, named by its frontmatter or its file, lists and removes it, and refuses a replacement unless asked", async () => {
    const { request, upload, skills, rt } = await setup();
    expect((await request("GET", "/api/skills")).json()).toEqual({ skills: [], problems: [] });

    const first = await upload("notes.md", SKILL("release-notes"));
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ name: "release-notes", replaced: false, files: 1 });
    expect(readFileSync(path.join(skills, "release-notes", "SKILL.md"), "utf8")).toBe(SKILL("release-notes"));
    expect(statSync(path.join(skills, "release-notes", "SKILL.md")).mode & 0o777).toBe(0o600);

    // Without a name in its frontmatter, the file's name is written into it.
    expect((await upload("Code Review.md", SKILL(null, "Reviews a diff."))).json()).toMatchObject({ name: "Code-Review" });
    expect(readFileSync(path.join(skills, "Code-Review", "SKILL.md"), "utf8")).toMatch(/^---\nname: "Code-Review"\ndescription: Reviews a diff\./);
    expect((await request("GET", "/api/skills")).json()).toEqual({ skills: [
      { name: "Code-Review", description: "Reviews a diff.", files: 1 },
      { name: "release-notes", description: "Writes release notes from the changelog.", files: 1 },
    ], problems: [] });
    // The running catalog sees it at once, before the next turn's rescan.
    expect((rt as unknown as { catalog: { entries(): { name: string }[] } }).catalog.entries().map((e) => e.name)).toContain("release-notes");

    const again = await upload("notes.md", SKILL("release-notes", "A newer version."));
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toEqual({ code: "exists", message: "A Skill named release-notes is already installed. Replace it?" });
    expect((await upload("notes.md", SKILL("release-notes", "A newer version."), true)).json()).toEqual({ name: "release-notes", replaced: true, files: 1 });
    expect(readFileSync(path.join(skills, "release-notes", "SKILL.md"), "utf8")).toContain("A newer version.");

    for (const [file, text, reason] of [
      ["plain.md", "# Just notes\n", "needs a block at the top"],
      ["nodesc.md", "---\nname: x\n---\nbody", "needs a description"],
      ["SKILL.md", SKILL(null), "Give the Skill a name"],
      ["bad.md", SKILL("has spaces in it"), "must be letters"],
      ["notes.txt", SKILL("x"), "Upload a Skill as a .md"],
      ["empty.md", "", "empty"],
    ] as [string, string, string][]) {
      const refused = await upload(file, text);
      expect(refused.statusCode, file).toBe(400);
      expect(refused.json().error.message, file).toContain(reason);
    }

    expect((await request("DELETE", "/api/skills/release-notes")).statusCode).toBe(204);
    expect((await request("DELETE", "/api/skills/release-notes")).statusCode).toBe(404);
    expect((await request("DELETE", "/api/skills/..")).statusCode).toBe(404);
    expect(readdirSync(skills)).toEqual(["Code-Review"]);
  });

  it("installs a zipped Skill folder with its resources, at the top or in one folder", async () => {
    const { upload, skills } = await setup();
    const top = await upload("deploy.zip", zip([{ name: "SKILL.md", data: SKILL("deploy") }, { name: "scripts/", data: "" }, { name: "scripts/deploy.sh", data: "#!/bin/sh\necho deploy\n" }, { name: "__MACOSX/._SKILL.md", data: "junk" }]));
    expect(top.json()).toEqual({ name: "deploy", replaced: false, files: 2 });
    expect(readFileSync(path.join(skills, "deploy", "scripts", "deploy.sh"), "utf8")).toContain("echo deploy");
    expect(existsSync(path.join(skills, "deploy", "__MACOSX"))).toBe(false);

    // One folder at the top names the Skill when its frontmatter does not; stored entries are read too.
    const folder = await upload("download (3).zip", zip([{ name: "pdf-tools/", data: "" }, { name: "pdf-tools/skill.md", data: SKILL(null, "Works with PDFs.") }, { name: "pdf-tools/reference.md", data: "# Reference", stored: true }]));
    expect(folder.json()).toEqual({ name: "pdf-tools", replaced: false, files: 2 });
    expect(readdirSync(path.join(skills, "pdf-tools")).sort()).toEqual(["SKILL.md", "reference.md"]);
    // No staging folder is left behind.
    expect(readdirSync(skills).sort()).toEqual(["deploy", "pdf-tools"]);

    for (const [entries, reason] of [
      [[{ name: "README.md", data: "hi" }], "needs a SKILL.md"],
      [[{ name: "a/SKILL.md", data: SKILL("a") }, { name: "b/SKILL.md", data: SKILL("b") }], "several Skills"],
    ] as [Entry[], string][]) {
      const refused = await upload("x.zip", zip(entries));
      expect(refused.statusCode).toBe(400);
      expect(refused.json().error.message).toContain(reason);
    }
    expect((await upload("broken.zip", Buffer.from("PK\x03\x04 not really a zip"))).json().error.message).toContain("not a zip file");
  });

  it("refuses zip-slip paths, absolute paths, links, zip bombs and too many files, writing nothing", async () => {
    const { upload, skills, config } = await setup();
    const outside = path.join(path.dirname(config.home), "escaped.txt");
    const cases: [string, Entry[], string][] = [
      ["climbing out", [{ name: "SKILL.md", data: SKILL("evil") }, { name: "../escaped.txt", data: "pwned" }], "climbs out"],
      ["climbing out deeper", [{ name: "SKILL.md", data: SKILL("evil") }, { name: "scripts/../../../escaped.txt", data: "pwned" }], "climbs out"],
      ["backslashes", [{ name: "SKILL.md", data: SKILL("evil") }, { name: "..\\escaped.txt", data: "pwned" }], "climbs out"],
      ["absolute", [{ name: "SKILL.md", data: SKILL("evil") }, { name: "/tmp/escaped.txt", data: "pwned" }], "absolute path"],
      ["drive letter", [{ name: "SKILL.md", data: SKILL("evil") }, { name: "C:/escaped.txt", data: "pwned" }], "absolute path"],
      ["symlink", [{ name: "SKILL.md", data: SKILL("evil") }, { name: "link", data: "/etc/passwd", mode: 0o120777 }], "symbolic link"],
      ["device", [{ name: "SKILL.md", data: SKILL("evil") }, { name: "dev", data: "", mode: 0o020644 }], "special file"],
      ["bomb", [{ name: "SKILL.md", data: SKILL("evil") }, { name: "big.bin", data: Buffer.alloc(21 * 1024 * 1024) }], "more than 20 MB"],
      ["lying size", [{ name: "SKILL.md", data: SKILL("evil") }, { name: "big.bin", data: Buffer.alloc(2 * 1024 * 1024), size: 100 }], "larger than it claims"],
      ["duplicates", [{ name: "SKILL.md", data: SKILL("evil") }, { name: "a.txt", data: "1" }, { name: "./a.txt", data: "2" }], "twice"],
      ["too many", [{ name: "SKILL.md", data: SKILL("evil") }, ...Array.from({ length: 500 }, (_, i) => ({ name: `f${i}.txt`, data: "x" }))], "more than 500 files"],
    ];
    for (const [label, entries, reason] of cases) {
      const refused = await upload("evil.zip", zip(entries));
      expect(refused.statusCode, label).toBe(400);
      expect(refused.json().error.message, label).toContain(reason);
    }
    expect(existsSync(outside)).toBe(false);
    expect(existsSync("/tmp/escaped.txt")).toBe(false);
    expect(existsSync(skills) ? readdirSync(skills) : []).toEqual([]);
  });
});

describe("the zip reader and masking", () => {
  it("reads what it wrote and checks checksums", () => {
    const archive = zip([{ name: "a/", data: "" }, { name: "a/b.txt", data: "hello" }]);
    expect(readZip(archive, { maxFiles: 10, maxBytes: 100 }).map((f) => [f.path, f.data.toString()])).toEqual([["a/b.txt", "hello"]]);
    const corrupt = Buffer.from(archive);
    const at = 30 + "a/".length + 2 + 30 + "a/b.txt".length;
    corrupt[at] = corrupt[at]! ^ 0xff;
    expect(() => readZip(corrupt, { maxFiles: 10, maxBytes: 100 })).toThrow(/damaged/);
  });

  it("masks secret-looking arguments and URL parts but keeps ${NAME} references", () => {
    expect(maskArgs(["--api-key", "abc123", "--port", "3000", "--token=${TOKEN}", "sk-abcdefghijklmnop"])).toEqual({ args: ["--api-key", "•••", "--port", "3000", "--token=${TOKEN}", "•••"], hidden: true });
    expect(maskArgs(["-y", "@scope/server"])).toEqual({ args: ["-y", "@scope/server"], hidden: false });
    expect(maskUrl("https://user:pw@host/mcp?token=${T}&x=1")).toEqual({ url: "https://•••@host/mcp?token=${T}&x=1", hidden: true });
    expect(maskUrl("https://host/mcp")).toEqual({ url: "https://host/mcp", hidden: false });
  });
});

