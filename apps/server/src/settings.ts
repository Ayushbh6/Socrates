import { existsSync, readFileSync } from "node:fs";
import { EFFORTS } from "@socrates/contracts";
import { DEFAULT_CONTEXT_TOKENS, MAX_CONTEXT_TOKENS, MIN_CONTEXT_TOKENS } from "@socrates/agent";
import { PROVIDER_DEFAULTS } from "@socrates/providers";
import { z } from "zod";
import { writePrivateFile } from "./private-file";

const PROVIDERS = Object.keys(PROVIDER_DEFAULTS) as [keyof typeof PROVIDER_DEFAULTS, ...(keyof typeof PROVIDER_DEFAULTS)[]];

const ModelChoice = z.object({ provider: z.enum(PROVIDERS), model: z.string().trim().min(1).max(200) }).strict();
/** A chat or routing model, with the thinking level the user chose for it (null or absent: Socrates' default for the model). */
const ChatChoice = ModelChoice.extend({ effort: z.enum(EFFORTS).nullable().optional() }).strict();

const TimeZone = z.string().refine((zone) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}, "Use an IANA time zone such as Europe/Berlin.");

/** At most this many folders in "My folders". */
export const MAX_ACCESS_FOLDERS = 50;

/**
 * Where Socrates may work and when it asks (architecture/server.md, "Access"):
 * - scope: "folders" limits file tools to `folders` (any other path asks);
 *   "full" allows any path except Socrates' own data;
 * - approvals: "ask" approves every edit, patch, command and changing MCP
 *   call first; "auto" runs them without asking.
 */
export const Access = z.object({
  scope: z.enum(["folders", "full"]),
  folders: z.array(z.string().min(1)).max(MAX_ACCESS_FOLDERS),
  approvals: z.enum(["ask", "auto"]),
}).strict();
export type Access = z.infer<typeof Access>;

/**
 * Who the user is and whether they have been through onboarding (the web
 * app's `#/onboarding` page, `web.md`): their name, and a flag that stays set
 * once they chose to start.
 */
export const Profile = z.object({
  name: z.string().trim().max(80).nullable().default(null),
  onboarded: z.boolean().default(false),
}).strict();
export type Profile = z.infer<typeof Profile>;
/** A change to the profile: only the fields sent (a default here would reset the others). */
const ProfilePatch = z.object({ name: Profile.shape.name.unwrap().nullable().optional(), onboarded: z.boolean().optional() }).strict();

/**
 * Memory's switches (agent-harness.md, "Memory"): save new memories from what the user says, show memories to the agent,
 * and let a small model (the decider, through OpenRouter) say when a message may need a recall or hold something to save.
 */
/** Saved terminal output (docs/terminal-output-and-memory.md, T1): how much the agent sees without asking, and how long and how much is kept. */
export const TerminalSettings = z.object({
  previewTokens: z.number().int().min(4_000).max(5_000).default(4_500),
  retentionDays: z.number().int().min(1).max(365).default(15),
  totalCapMB: z.number().int().min(50).max(1_000_000).default(1_024),
  perOutputCapMB: z.number().int().min(1).max(100_000).default(100),
}).strict();
export type TerminalSettings = z.infer<typeof TerminalSettings>;

export const MemorySwitches = z.object({ save: z.boolean(), use: z.boolean(), decider: z.boolean().default(true) }).strict();

/** What a model costs, in US dollars per million tokens; where cache prices are null, input tokens' price applies. */
export const PriceSetting = z.object({
  input: z.number().min(0).max(100_000),
  cachedInput: z.number().min(0).max(100_000).nullable().default(null),
  cacheWrite: z.number().min(0).max(100_000).nullable().default(null),
  output: z.number().min(0).max(100_000),
}).strict();
export type PriceSetting = z.infer<typeof PriceSetting>;

/**
 * The user's choices (architecture/server.md, "Settings"). API keys are not
 * settings: they live in the data folder's `.env` and are never returned.
 * - chat / router: null picks the first provider with a key, and its defaults;
 * - compactor: the model that writes history checkpoints when a long turn's context is compacted; null uses the chat model;
 * - titler: the model that names standard-mode chats; null uses qwen/qwen3-30b-a3b-instruct-2507 on OpenRouter when there is an OpenRouter key, else the router model;
 *   chat.effort: the thinking level, which applies to the next model request without a restart;
 * - embeddings: local Ollama with embeddinggemma unless changed;
 * - timeZone: null follows the Mac;
 * - workingFolder: the workspace new work is bound to, or null; choosing it adds its folder to `access`;
 * - access: where Socrates may work and when it asks; by default only the user's folders, asking first;
 * - profile: the user's name and whether onboarding is done;
 * - memory: whether Socrates saves new memories, whether it uses them, and whether the decider is asked about each message; all on by default (the decider also needs an OpenRouter key);
 * - prices: what a model costs, by its id ("deepseek:deepseek-flash"), over the list prices Socrates looks up;
 * - voice: the OpenRouter model that turns speech into text for the composer's microphone, and its language (null lets the model detect it);
 * - terminal: how much of a long command output the agent is shown (4,000–5,000 tokens), and how long (15 days) and how much (1 GB in all, 100 MB for one output) saved output is kept;
 * - contextTokens: the largest request Socrates sends (180,000 by default); compaction scales with it (agent-harness.md, "Context limit");
 * - ollama: where a local Ollama listens, for Ollama models (agent-harness.md, "Ollama").
 */
/** A local Ollama: its base URL, by default Ollama's own port on this computer. */
export const OllamaSettings = z.object({
  url: z.url().refine((value) => {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  }, "Use an HTTP or HTTPS base URL without credentials, query parameters or a fragment."),
}).strict();
export const DEFAULT_OLLAMA = { url: "http://127.0.0.1:11434" };

/** Speaking to Socrates (architecture/server.md, "Voice"). */
export const VoiceSettings = z.object({
  model: z.string().trim().min(1).max(200).regex(/^[\w.-]+\/[\w.:-]+$/, "Use an OpenRouter model id such as mistralai/voxtral-small-24b-2507-stt."),
  language: z.string().trim().regex(/^[a-z]{2}$/, "Use a two-letter language code such as en, or leave it empty to detect it.").nullable(),
}).strict();
export type VoiceSettings = z.infer<typeof VoiceSettings>;
export const DEFAULT_VOICE: VoiceSettings = { model: "mistralai/voxtral-small-24b-2507-stt", language: null };

export const Settings = z.object({
  chat: ChatChoice.nullable().default(null),
  router: ChatChoice.nullable().default(null),
  compactor: ModelChoice.nullable().default(null),
  titler: ModelChoice.nullable().default(null),
  embeddings: z.object({
    provider: z.enum(["ollama", "openrouter", "openai", "custom"]),
    model: z.string().trim().min(1).max(200).nullable(),
    url: z.url().refine((value) => {
      const url = new URL(value);
      return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
    }, "Use an HTTP or HTTPS base URL without credentials, query parameters or a fragment.").nullable(),
  }).strict().default({ provider: "ollama", model: null, url: null }),
  inactiveTaskMonths: z.number().int().min(1).max(24).nullable().default(12),
  timeZone: TimeZone.nullable().default(null),
  workingFolder: z.string().min(1).nullable().default(null),
  access: Access.default({ scope: "folders", folders: [], approvals: "ask" }),
  profile: Profile.default({ name: null, onboarded: false }),
  memory: MemorySwitches.default({ save: true, use: true, decider: true }),
  prices: z.record(z.string().min(1).max(250), PriceSetting).default({}),
  terminal: TerminalSettings.default({ previewTokens: 4_500, retentionDays: 15, totalCapMB: 1_024, perOutputCapMB: 100 }),
  voice: VoiceSettings.default(DEFAULT_VOICE),
  contextTokens: z.number().int().min(MIN_CONTEXT_TOKENS).max(MAX_CONTEXT_TOKENS).default(DEFAULT_CONTEXT_TOKENS),
  ollama: OllamaSettings.default(DEFAULT_OLLAMA),
}).strict();
export type Settings = z.infer<typeof Settings>;

/** What PUT /api/settings accepts: any subset of the settings, and of `access`, `profile` and `memory`. */
export const SettingsPatch = Settings.partial().extend({ access: Access.partial().strict().optional(), profile: ProfilePatch.optional(), memory: MemorySwitches.partial().strict().optional(), terminal: TerminalSettings.partial().strict().optional(), voice: VoiceSettings.partial().strict().optional() }).strict();

export function loadSettings(file: string): Settings {
  if (!existsSync(file)) return Settings.parse({});
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${file} is not valid JSON. Fix it or delete it to start from the defaults.`);
  }
  const parsed = Settings.safeParse(raw);
  if (!parsed.success) throw new Error(`${file} is not valid: ${parsed.error.issues.map((i) => `${i.path.join(".") || "settings"}: ${i.message}`).join("; ")}`);
  return parsed.data;
}

/** Written whole and swapped in, so a crash never leaves half a file. */
export function saveSettings(file: string, settings: Settings): void {
  writePrivateFile(file, `${JSON.stringify(settings, null, 2)}\n`);
}
