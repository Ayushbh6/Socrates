/**
 * Settings > Skills & MCP (architecture/web.md, "Skills & MCP"): what the
 * page reads from the server, and the small parsing the add-server form
 * needs. Values of environment variables and headers never come back from
 * the server; an edit sends `null` for a saved value it did not see.
 */

export type Availability = "available" | "authentication_required" | "offline" | "disabled" | "unavailable";

export interface McpServerView {
  name: string;
  transport: "stdio" | "http" | "invalid";
  command?: string;
  args?: string[];
  argsHidden?: boolean;
  cwd?: string;
  url?: string;
  urlHidden?: boolean;
  env: string[];
  headers: string[];
  disabled: boolean;
  needs: string[];
  state: "loaded" | "new" | "changed";
  availability?: Availability;
  tools?: number;
  problem?: string;
}

export interface McpList {
  servers: McpServerView[];
  removed: string[];
  pending: boolean;
  problems: string[];
  canApply: boolean;
}

export interface SkillView { name: string; description: string; files: number }
export interface SkillList { skills: SkillView[]; problems: string[] }

export type McpServerInput =
  | { transport: "stdio"; command: string; args: string[] | null; env: Record<string, string | null> }
  | { transport: "http"; url: string | null; headers: Record<string, string | null> };

/**
 * Split a command line's arguments as a shell would for the common cases:
 * spaces separate, '…' is literal, "…" allows \" and \\, and a backslash
 * outside quotes escapes a space, a quote or a backslash (others stay, so a
 * path keeps its backslashes).
 */
export function splitArgs(line: string): { args: string[] } | { error: string } {
  const args: string[] = [];
  let current = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote === "'") {
      if (c === "'") quote = null;
      else current += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && (line[i + 1] === '"' || line[i + 1] === "\\")) current += line[++i];
      else current += c;
    } else if (/\s/.test(c)) {
      if (started) args.push(current);
      current = "";
      started = false;
    } else if (c === "'" || c === '"') {
      quote = c;
      started = true;
    } else if (c === "\\" && i + 1 < line.length && /[\s'"\\]/.test(line[i + 1]!)) {
      current += line[++i];
      started = true;
    } else {
      current += c;
      started = true;
    }
  }
  if (quote) return { error: `An argument's ${quote === "'" ? "single" : "double"} quote is not closed.` };
  if (started) args.push(current);
  return { args };
}

/** The arguments as one line that `splitArgs` reads back the same. */
export function joinArgs(args: string[]): string {
  return args.map((a) => (a === "" || /[\s'"\\]/.test(a) ? `"${a.replace(/["\\]/g, "\\$&")}"` : a)).join(" ");
}

/**
 * `NAME=value` (environment) or `Name: value` (headers) lines. A saved name
 * left without a value is kept as saved (`null`); blank lines are skipped.
 */
export function parsePairs(text: string, separator: "=" | ":", saved: string[] = []): { values: Record<string, string | null> } | { error: string } {
  const values: Record<string, string | null> = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    const at = line.indexOf(separator);
    if (at <= 0) return { error: `Line ${i + 1}: write ${separator === "=" ? "NAME=value" : "Name: value"}.` };
    const name = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    values[name] = value === "" && saved.includes(name) ? null : value;
  }
  return { values };
}

/** Saved names as lines to edit: the values stay hidden, and left empty they are kept. */
export const savedLines = (names: string[], separator: "=" | ":") => names.map((n) => (separator === "=" ? `${n}=` : `${n}: `)).join("\n");

/** The badge beside a server: what it is doing, or what it waits for. */
export function serverBadge(s: McpServerView): { label: string; tone: "good" | "warn" | "bad" | "muted" } {
  if (s.transport === "invalid") return { label: "Cannot be used", tone: "bad" };
  if (s.state === "new") return { label: "Added · after restart", tone: "warn" };
  if (s.state === "changed") return { label: "Changed · after restart", tone: "warn" };
  if (s.availability === "disabled") return { label: "Off", tone: "muted" };
  if (s.availability === "authentication_required") return { label: s.needs.length ? `Needs ${s.needs.join(", ")}` : "Needs sign-in", tone: "bad" };
  if (s.availability === "offline" || s.availability === "unavailable") return { label: "Not reachable", tone: "bad" };
  return { label: s.tools ? `${s.tools} tool${s.tools === 1 ? "" : "s"}` : "Ready", tone: "good" };
}
