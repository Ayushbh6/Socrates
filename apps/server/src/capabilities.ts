import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type McpServerConfig, SKILL_FILE, parseSkillFile, readMcpConfig, readSkillMetadata, scanSkills } from "@socrates/capabilities";
import type { Availability } from "@socrates/tools";
import { z } from "zod";
import { writePrivateFile } from "./private-file";
import { ZipError, readZip } from "./zip";

/**
 * Settings > Skills & MCP (architecture/server.md, "Skills and MCP
 * servers"): the files behind the installed capabilities, changed from the
 * page. MCP servers live in `mcp.json`, Skills in `skills/<name>/`, both in
 * the data folder. The page sees what is configured, but never an
 * environment variable's or header's value: those can hold secrets.
 */

export class CapabilityError extends Error {
  override name = "CapabilityError";
  constructor(readonly code: "invalid_request" | "not_found" | "exists", message: string) {
    super(message);
  }
}

const invalid = (message: string) => new CapabilityError("invalid_request", message);

// ---------------------------------------------------------------- MCP servers

/** A server's name: it prefixes its tools' catalog names (`name.tool`), so no dots or spaces. */
export const MCP_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const MASK = "•••";

const ServerName = z.string().regex(MCP_NAME, "a server name is letters, digits, - and _, at most 64, starting with a letter or digit");
/** `null` keeps the value already saved under that name, so the page can edit a server without seeing its secrets. */
const EnvRecord = z.record(z.string().regex(ENV_NAME, "an environment variable name is letters, digits and _, not starting with a digit"), z.string().max(10_000).refine((v) => !v.includes("\0"), "no NUL characters").nullable());
const HeaderRecord = z.record(z.string().regex(HEADER_NAME, "a header name is one word of letters, digits and - (such as Authorization)"), z.string().max(10_000).refine((v) => !/[\r\n\0]/.test(v), "a header value is one line").nullable());

/** One server as the page sends it. `args: null` and `url: null` keep the saved ones (they were hidden because they hold a secret). */
export const McpServerInput = z.discriminatedUnion("transport", [
  z.object({
    transport: z.literal("stdio"),
    command: z.string().trim().min(1, "the command is empty").max(1_000).refine((v) => !v.includes("\0"), "no NUL characters"),
    args: z.array(z.string().max(4_000)).max(100).nullable().default([]),
    env: EnvRecord.default({}),
    cwd: z.string().trim().max(1_000).refine((v) => v === "" || path.isAbsolute(v), "the working folder must be an absolute path").optional(),
    disabled: z.boolean().optional(),
  }).strict(),
  z.object({
    transport: z.literal("http"),
    url: z.string().trim().max(4_000).nullable(),
    headers: HeaderRecord.default({}),
    disabled: z.boolean().optional(),
  }).strict(),
]);
export type McpServerInput = z.infer<typeof McpServerInput>;

/** An entry of `mcp.json` as Socrates writes it: the common `mcpServers` shape (agent-harness.md, "Capability sources"). */
type RawEntry = Record<string, unknown>;
type RawFile = Record<string, unknown> & { mcpServers: Record<string, unknown> };

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const record = (v: unknown): Record<string, string> => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === "string")) as Record<string, string> : {};

/** `mcp.json`, read for changing: missing is empty; unreadable is refused, so nothing the user wrote is lost. */
function readRaw(file: string): RawFile {
  if (!existsSync(file)) return { mcpServers: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw invalid(`mcp.json in Socrates' data folder is not valid JSON (${error instanceof Error ? error.message : String(error)}). Fix or remove it first, so nothing in it is lost.`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid("mcp.json in Socrates' data folder is not a JSON object. Fix or remove it first, so nothing in it is lost.");
  const servers = (raw as Record<string, unknown>).mcpServers;
  if (servers === undefined) return { ...(raw as Record<string, unknown>), mcpServers: {} };
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) throw invalid("mcp.json's mcpServers is not an object. Fix or remove it first, so nothing in it is lost.");
  return raw as RawFile;
}

/** Written whole, atomically, readable only by the user. */
function writeRaw(file: string, raw: RawFile): void {
  try {
    if (lstatSync(file).isSymbolicLink()) throw invalid("mcp.json is a symbolic link; Socrates changes only its own file. Replace the link with the file itself.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  writePrivateFile(file, `${JSON.stringify(raw, null, 2)}\n`);
}

/** A flag whose value is a secret (`--api-key=…`, `--token …`), or a value shaped like a well-known token. */
const SECRET_FLAG = /^--?[A-Za-z0-9_-]*(?:key|token|secret|password|passwd|pwd|auth|credential)[A-Za-z0-9_-]*$/i;
const SECRET_VALUE = /^(?:sk-|sk_|ghp_|gho_|ghs_|github_pat_|glpat-|xox[abposr]-|AKIA|AIza|ya29\.|eyJ)[A-Za-z0-9._-]{8,}/;

/** Arguments with secret-looking values masked, and whether any was. */
export function maskArgs(args: string[]): { args: string[]; hidden: boolean } {
  let hidden = false;
  const out = args.map((arg, i) => {
    const eq = arg.indexOf("=");
    if (eq > 0 && SECRET_FLAG.test(arg.slice(0, eq)) && !/^\$\{[^}]+\}$/.test(arg.slice(eq + 1))) { hidden = true; return `${arg.slice(0, eq + 1)}${MASK}`; }
    const previous = args[i - 1];
    if (previous && !previous.includes("=") && SECRET_FLAG.test(previous) && !arg.startsWith("-") && !/^\$\{[^}]+\}$/.test(arg)) { hidden = true; return MASK; }
    if (SECRET_VALUE.test(arg)) { hidden = true; return MASK; }
    return arg;
  });
  return { args: out, hidden };
}

/** A URL with its user information and secret-looking query values masked, and whether any was. */
export function maskUrl(url: string): { url: string; hidden: boolean } {
  let hidden = false;
  let out = url.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/?#@]+)@/i, (_, scheme: string) => { hidden = true; return `${scheme}${MASK}@`; });
  out = out.replace(/([?&][^=&#]*(?:key|token|secret|password|auth|sig|signature|code)[^=&#]*=)([^&#]*)/gi, (whole, name: string, value: string) => {
    if (!value || /^\$\{[^}]+\}$/.test(value)) return whole;
    hidden = true;
    return `${name}${MASK}`;
  });
  return { url: out, hidden };
}

export interface McpServerView {
  name: string;
  transport: "stdio" | "http" | "invalid";
  command?: string;
  args?: string[];
  /** Some argument looked like a secret and is masked; an edit that leaves the arguments out keeps them. */
  argsHidden?: boolean;
  cwd?: string;
  url?: string;
  urlHidden?: boolean;
  /** The names only, never the values. */
  env: string[];
  headers: string[];
  disabled: boolean;
  /** `${NAME}` references whose variable is not set. */
  needs: string[];
  /** `loaded`: running as configured; `new` and `changed` take effect when Socrates restarts. */
  state: "loaded" | "new" | "changed";
  availability?: Availability;
  tools?: number;
  /** Why an entry cannot be used, for `transport: "invalid"`. */
  problem?: string;
}

export interface McpListView {
  servers: McpServerView[];
  /** Servers taken out of mcp.json that keep running until Socrates restarts. */
  removed: string[];
  /** Whether what runs differs from mcp.json, so a restart (or Apply) is needed. */
  pending: boolean;
  /** Problems with the file as a whole, such as JSON that cannot be read. */
  problems: string[];
}

export interface LoadedServer { config: McpServerConfig; availability: Availability; tools: number }

const sameConfig = (a: McpServerConfig, b: McpServerConfig) => JSON.stringify(a) === JSON.stringify(b);

/**
 * What `mcp.json` holds, against what Socrates loaded at its last start
 * (`loaded`). Values come from the file as written, so `${NAME}` references
 * stay references; env and header values are never included.
 */
export function listMcpServers(file: string, env: NodeJS.ProcessEnv, loaded: LoadedServer[]): McpListView {
  const raw = existsSync(file) ? (() => { try { return readRaw(file); } catch { return null; } })() : { mcpServers: {} };
  const current = readMcpConfig(file, env);
  const byName = new Map(current.servers.map((s) => [s.name, s]));
  const loadedByName = new Map(loaded.map((s) => [s.config.name, s]));
  const servers: McpServerView[] = [];
  for (const [name, value] of Object.entries(raw?.mcpServers ?? {})) {
    if (!name.trim()) continue;
    const config = byName.get(name);
    const entry = (value && typeof value === "object" ? value : {}) as RawEntry;
    if (!config) {
      const problem = current.problems.find((p) => p.startsWith(`MCP server ${name} skipped:`))?.slice(`MCP server ${name} skipped: `.length) ?? "it is not a valid server entry.";
      servers.push({ name, transport: "invalid", env: [], headers: [], disabled: false, needs: [], state: "new", problem });
      continue;
    }
    const running = loadedByName.get(name);
    const state = !running ? "new" : sameConfig(running.config, config) ? "loaded" : "changed";
    const base = { name, disabled: config.disabled, needs: config.missingEnv, state, ...(state === "loaded" ? { availability: running!.availability, tools: running!.tools } : {}) } as const;
    if (config.transport === "stdio") {
      const masked = maskArgs(strings(entry.args) ? entry.args : []);
      servers.push({ ...base, transport: "stdio", command: String(entry.command ?? ""), args: masked.args, ...(masked.hidden ? { argsHidden: true } : {}), ...(typeof entry.cwd === "string" ? { cwd: entry.cwd } : {}), env: Object.keys(record(entry.env)), headers: [] });
    } else {
      const masked = maskUrl(String(entry.url ?? ""));
      servers.push({ ...base, transport: "http", url: masked.url, ...(masked.hidden ? { urlHidden: true } : {}), env: [], headers: Object.keys(record(entry.headers)) });
    }
  }
  const removed = loaded.map((s) => s.config.name).filter((name) => !byName.has(name));
  return {
    servers,
    removed,
    pending: removed.length > 0 || servers.some((s) => s.state !== "loaded" && s.transport !== "invalid"),
    problems: current.problems.filter((p) => !/^MCP server .* skipped:/.test(p)).map((p) => p.replace(file, "mcp.json")),
  };
}

/** A value of `${NAME}` references is checked as a URL with the references filled in. */
function checkUrl(url: string): void {
  const filled = url.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, "x");
  if (!URL.canParse(filled) || !/^https?:$/.test(new URL(filled).protocol)) throw invalid(`${url} is not an http:// or https:// address.`);
}

/** Resolve `null` (keep the saved value) against the saved entry. */
function keep(name: string, sent: Record<string, string | null>, saved: Record<string, string>, what: string): Record<string, string> {
  return Object.fromEntries(Object.entries(sent).map(([k, v]) => {
    if (v !== null) return [k, v];
    if (saved[k] === undefined) throw invalid(`${name} has no saved ${what} ${k} to keep; enter its value.`);
    return [k, saved[k]];
  }));
}

/** The `mcp.json` entry for one server, in the shape Socrates (and Claude Desktop) read. */
function toEntry(name: string, input: McpServerInput, saved: RawEntry | undefined): RawEntry {
  // Left out, `disabled` and a stdio `cwd` stay as saved, so an edit from the page never switches a server on or moves it.
  const disabled = input.disabled ?? saved?.disabled === true;
  if (input.transport === "stdio") {
    const cwd = input.cwd ?? (typeof saved?.cwd === "string" && typeof saved.command === "string" ? saved.cwd : "");
    const args = input.args ?? (strings(saved?.args) ? saved.args : null);
    if (!args) throw invalid(`${name} has no saved arguments to keep; enter them.`);
    const env = keep(name, input.env, record(saved?.env), "environment variable");
    return { command: input.command, args, ...(Object.keys(env).length ? { env } : {}), ...(cwd ? { cwd } : {}), ...(disabled ? { disabled: true } : {}) };
  }
  const url = input.url ?? (typeof saved?.url === "string" ? saved.url : null);
  if (!url) throw invalid(input.url === null ? `${name} has no saved address to keep; enter it.` : "The address is empty.");
  checkUrl(url);
  const headers = keep(name, input.headers, record(saved?.headers), "header");
  return { type: "http", url, ...(Object.keys(headers).length ? { headers } : {}), ...(disabled ? { disabled: true } : {}) };
}

/** Add a server, or replace the one with that name. */
export function putMcpServer(file: string, name: string, input: unknown): { replaced: boolean } {
  const checkedName = ServerName.safeParse(name);
  if (!checkedName.success) throw invalid(`"${name}" cannot be a server name: ${checkedName.error.issues[0]!.message}.`);
  const parsed = McpServerInput.parse(input);
  const raw = readRaw(file);
  const saved = raw.mcpServers[name] as RawEntry | undefined;
  raw.mcpServers[name] = toEntry(name, parsed, saved && typeof saved === "object" ? saved : undefined);
  writeRaw(file, raw);
  return { replaced: saved !== undefined };
}

export function removeMcpServer(file: string, name: string): void {
  const raw = readRaw(file);
  if (!Object.hasOwn(raw.mcpServers, name)) throw new CapabilityError("not_found", `There is no MCP server named ${name}.`);
  delete raw.mcpServers[name];
  writeRaw(file, raw);
}

/** The fields a pasted server may carry that Socrates reads; others (autoApprove, timeout…) are dropped and reported. */
const KNOWN_FIELDS = new Set(["type", "transport", "command", "args", "env", "cwd", "url", "serverUrl", "httpUrl", "headers", "disabled"]);

/**
 * A pasted configuration in the common shapes, as server inputs:
 * `{ "mcpServers": { name: {...} } }` (Claude Desktop, Claude Code, Cursor),
 * `{ "servers": {...} }` (VS Code), or a bare `{ name: {...} }`. `type` is
 * `stdio`, `http` or `streamable-http` (or left out); `serverUrl` and
 * `httpUrl` are read as `url`. SSE is refused: Socrates speaks stdio and
 * streamable HTTP only.
 */
export function parsePastedMcp(text: string): { servers: { name: string; input: McpServerInput }[]; ignored: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw invalid(`That is not valid JSON: ${error instanceof Error ? error.message : String(error)}.`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid('Paste a JSON object, such as { "mcpServers": { "name": { "command": "npx", "args": ["…"] } } }.');
  const top = raw as Record<string, unknown>;
  const map = top.mcpServers ?? top.servers ?? top;
  if (!map || typeof map !== "object" || Array.isArray(map)) throw invalid("mcpServers must be an object of servers by name.");
  if ("command" in (map as object) || "url" in (map as object)) throw invalid('That is one server without a name. Paste it as { "name": { … } }, or add it with Add server.');
  const entries = Object.entries(map as Record<string, unknown>);
  if (!entries.length) throw invalid("There are no servers in what you pasted.");
  const problems: string[] = [];
  const ignored = new Set<string>();
  const servers: { name: string; input: McpServerInput }[] = [];
  for (const [name, value] of entries) {
    if (!MCP_NAME.test(name)) { problems.push(`"${name}" cannot be a server name (letters, digits, - and _, at most 64)`); continue; }
    if (!value || typeof value !== "object" || Array.isArray(value)) { problems.push(`${name} is not an object`); continue; }
    const v = value as Record<string, unknown>;
    for (const key of Object.keys(v)) if (!KNOWN_FIELDS.has(key)) ignored.add(`${name}.${key}`);
    const type = typeof v.type === "string" ? v.type : typeof v.transport === "string" ? v.transport : undefined;
    const url = v.url ?? v.serverUrl ?? v.httpUrl;
    if (type === "sse") { problems.push(`${name} uses SSE, which Socrates does not support; use the server's streamable HTTP address (often ending in /mcp) or its local command`); continue; }
    if (type !== undefined && !["stdio", "http", "streamable-http", "streamableHttp", "streamable_http"].includes(type)) { problems.push(`${name} has type ${type}; Socrates runs stdio and streamable HTTP servers`); continue; }
    const stringify = (r: unknown) => r && typeof r === "object" && !Array.isArray(r) ? Object.fromEntries(Object.entries(r).map(([k, x]) => [k, typeof x === "string" ? x : JSON.stringify(x)])) : r;
    const candidate = v.command !== undefined || type === "stdio"
      ? { transport: "stdio", command: v.command, args: v.args ?? [], env: stringify(v.env ?? {}), ...(typeof v.cwd === "string" ? { cwd: v.cwd } : {}), ...(v.disabled === true ? { disabled: true } : {}) }
      : { transport: "http", url: url ?? "", headers: stringify(v.headers ?? {}), ...(v.disabled === true ? { disabled: true } : {}) };
    const parsed = McpServerInput.safeParse(candidate);
    if (!parsed.success) { problems.push(`${name}: ${parsed.error.issues.slice(0, 2).map((i) => `${i.path.join(".") || "server"} ${i.message}`).join("; ")}`); continue; }
    if (parsed.data.transport === "http") {
      try { checkUrl(parsed.data.url ?? ""); } catch (error) { problems.push(`${name}: ${(error as Error).message}`); continue; }
    }
    servers.push({ name, input: parsed.data });
  }
  if (problems.length) throw invalid(`Nothing was added. ${problems.join(". ")}.`);
  return { servers, ignored: [...ignored] };
}

/** Add every pasted server at once (replacing ones with the same name), or none. */
export function importMcpServers(file: string, text: string): { added: string[]; replaced: string[]; ignored: string[] } {
  const { servers, ignored } = parsePastedMcp(text);
  const raw = readRaw(file);
  const added: string[] = [], replaced: string[] = [];
  for (const { name, input } of servers) {
    (Object.hasOwn(raw.mcpServers, name) ? replaced : added).push(name);
    raw.mcpServers[name] = toEntry(name, input, undefined);
  }
  writeRaw(file, raw);
  return { added, replaced, ignored };
}

// ---------------------------------------------------------------------- Skills

/** An upload, zipped or not, is at most this large; a zip unpacks to at most SKILL_UNPACKED_MAX_BYTES in at most SKILL_MAX_FILES files. */
export const SKILL_UPLOAD_MAX_BYTES = 20 * 1024 * 1024;
export const SKILL_UNPACKED_MAX_BYTES = 20 * 1024 * 1024;
export const SKILL_MAX_FILES = 500;
const SKILL_MD_MAX_BYTES = 1024 * 1024;
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const EXAMPLE = "---\nname: my-skill\ndescription: What it does and when to use it.\n---";

export interface SkillView { name: string; description: string; files: number }

function countFiles(dir: string, limit = 10_000): number {
  let n = 0;
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (n >= limit) return;
      if (e.isDirectory()) walk(path.join(d, e.name));
      else n++;
    }
  };
  try { walk(dir); } catch {}
  return n;
}

const skillsRoot = (home: string) => path.join(home, "skills");

export function listSkills(home: string): { skills: SkillView[]; problems: string[] } {
  const scan = scanSkills(skillsRoot(home));
  return { skills: scan.skills.map((s) => ({ name: s.name, description: s.description, files: countFiles(s.dir) })), problems: scan.problems };
}

/** The Skill's name from its frontmatter, or from `fallback` written into it; and the SKILL.md to save. */
function named(text: string, fallback: string | null): { name: string; text: string } {
  const parsed = parseSkillFile(text);
  if ("error" in parsed) throw invalid(`The Skill cannot be read: ${parsed.error}. It needs a block at the top like:\n${EXAMPLE}`);
  const { name, description } = parsed.frontmatter;
  if (typeof description !== "string" || !description.trim()) throw invalid(`The Skill needs a description in its frontmatter: a sentence on what it does and when to use it, as in:\n${EXAMPLE}`);
  if (name !== undefined && name !== null) {
    if (typeof name !== "string" || !SKILL_NAME.test(name)) throw invalid(`The Skill's name ${JSON.stringify(name)} must be letters, digits, - and _, at most 64.`);
    return { name, text };
  }
  if (!fallback) throw invalid(`Give the Skill a name in its frontmatter, as in:\n${EXAMPLE}`);
  return { name: fallback, text: text.replace(/^(﻿?---[ \t]*\r?\n)/, `$1name: ${JSON.stringify(fallback)}\n`) };
}

/** A name made from a file or folder name, or null when nothing usable is left. */
function nameFrom(base: string): string | null {
  const name = base.replace(/\.(md|markdown|zip)$/i, "").trim().replace(/\s+/g, "-").replace(/[^A-Za-z0-9_-]/g, "").replace(/^[^A-Za-z0-9]+/, "").slice(0, 64);
  return name && name.toLowerCase() !== "skill" && SKILL_NAME.test(name) ? name : null;
}

function utf8(data: Buffer, what: string): string {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    if (text.includes("\0")) throw new Error();
    return text;
  } catch {
    throw invalid(`${what} is not a text file.`);
  }
}

const isZip = (data: Buffer) => data.length >= 4 && data.readUInt32LE(0) === 0x04034b50 || data.length >= 4 && data.readUInt32LE(0) === 0x06054b50;
const junk = (p: string) => p.startsWith("__MACOSX/") || p.split("/").some((s) => s === ".DS_Store");

/** The files of a Skill from an upload, keyed by path inside its folder, with its name. */
function skillFiles(filename: string, data: Buffer): { name: string; files: Map<string, Buffer> } {
  const base = path.basename(filename.replace(/\\/g, "/"));
  if (isZip(data)) {
    let entries;
    try {
      entries = readZip(data, { maxFiles: SKILL_MAX_FILES, maxBytes: SKILL_UNPACKED_MAX_BYTES }).filter((f) => !junk(f.path));
    } catch (error) {
      if (error instanceof ZipError) throw invalid(error.message);
      throw error;
    }
    let prefix: string | null = entries.some((f) => f.path.toLowerCase() === "skill.md") ? "" : null;
    const tops = new Set(entries.map((f) => f.path.split("/")[0]!));
    if (prefix === null && tops.size === 1) {
      const top = [...tops][0]!;
      if (entries.some((f) => f.path.split("/").length === 2 && f.path.split("/")[1]!.toLowerCase() === "skill.md")) prefix = `${top}/`;
    }
    if (prefix === null) throw invalid(tops.size > 1 && [...tops].filter((t) => entries.some((f) => f.path.toLowerCase() === `${t}/skill.md`.toLowerCase())).length > 1
      ? "The zip holds several Skills; upload one Skill at a time."
      : "The zip needs a SKILL.md at its top, or inside one folder at its top (my-skill/SKILL.md).");
    const files = new Map<string, Buffer>();
    for (const f of entries) {
      const rel = f.path.slice(prefix.length);
      files.set(rel.toLowerCase() === "skill.md" ? SKILL_FILE : rel, f.data);
    }
    const skill = named(utf8(files.get(SKILL_FILE)!, "SKILL.md"), nameFrom(prefix ? prefix.slice(0, -1) : base));
    files.set(SKILL_FILE, Buffer.from(skill.text, "utf8"));
    return { name: skill.name, files };
  }
  if (/\.zip$/i.test(base)) throw invalid("This is not a zip file, or it is damaged.");
  if (!/\.(md|markdown)$/i.test(base)) throw invalid("Upload a Skill as a .md file (its SKILL.md) or a .zip of its folder.");
  if (data.length > SKILL_MD_MAX_BYTES) throw invalid("A SKILL.md is at most 1 MB; put large material in files beside it and upload a .zip.");
  const skill = named(utf8(data, base), nameFrom(base));
  return { name: skill.name, files: new Map([[SKILL_FILE, Buffer.from(skill.text, "utf8")]]) };
}

function assertNotLink(file: string, what: string): void {
  try {
    if (lstatSync(file).isSymbolicLink()) throw invalid(`${what} is a symbolic link; Socrates installs Skills only into its own folder.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * Install one Skill from an uploaded `.md` (it becomes `skills/<name>/SKILL.md`)
 * or `.zip` (its SKILL.md at the top or in one top-level folder, with the
 * files beside it). It is unpacked into a hidden folder and checked as the
 * scanner would, then moved into place whole, so a half-written Skill is
 * never seen. An installed Skill of the same name is replaced only with `replace`.
 */
export function installSkill(home: string, filename: string, data: Buffer, options: { replace?: boolean } = {}): { name: string; replaced: boolean; files: number } {
  if (!data.length) throw invalid("The file is empty.");
  const { name, files } = skillFiles(filename, data);
  const root = skillsRoot(home);
  assertNotLink(root, "The Skills folder");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const existing = readdirSync(root).find((e) => !e.startsWith(".") && e.toLowerCase() === name.toLowerCase()) ?? null;
  if (existing && !options.replace) throw new CapabilityError("exists", `A Skill named ${existing} is already installed. Replace it?`);
  const staging = path.join(root, `.install-${randomUUID()}`);
  const stage = path.join(staging, name);
  try {
    mkdirSync(stage, { recursive: true, mode: 0o700 });
    for (const [rel, bytes] of files) {
      const target = path.resolve(stage, rel);
      if (!target.startsWith(`${stage}${path.sep}`)) throw invalid(`The zip holds a path outside its folder (${rel}).`);
      mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      try {
        writeFileSync(target, bytes, { mode: 0o600, flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST" || (error as NodeJS.ErrnoException).code === "EISDIR" || (error as NodeJS.ErrnoException).code === "ENOTDIR") throw invalid(`The zip holds ${rel} twice (names that differ only in case, or a file and a folder of one name).`);
        throw error;
      }
    }
    const metadata = readSkillMetadata(stage);
    if ("error" in metadata) throw invalid(`This Skill cannot be installed: ${metadata.error}.`);
    if (existing) {
      const aside = path.join(staging, ".previous");
      renameSync(path.join(root, existing), aside);
      try {
        renameSync(stage, path.join(root, name));
      } catch (error) {
        renameSync(aside, path.join(root, existing));
        throw error;
      }
    } else {
      renameSync(stage, path.join(root, name));
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return { name, replaced: existing !== null, files: files.size };
}

/** Remove an installed Skill's folder. It is moved aside first, so it disappears at once. */
export function removeSkill(home: string, name: string): void {
  if (!SKILL_NAME.test(name)) throw new CapabilityError("not_found", `There is no Skill named ${name}.`);
  const root = skillsRoot(home);
  if (!existsSync(root) || !readdirSync(root).includes(name)) throw new CapabilityError("not_found", `There is no Skill named ${name}.`);
  const aside = path.join(root, `.removing-${randomUUID()}`);
  renameSync(path.join(root, name), aside);
  rmSync(aside, { recursive: true, force: true });
}
