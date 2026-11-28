import { EFFORTS, type Effort } from "@socrates/contracts";

/**
 * What each Claude model accepts for thinking (architecture/agent-harness.md,
 * "Thinking levels"). Anthropic's model list does not say, and OpenRouter's
 * list describes OpenRouter's own mapping, so the rules are written here:
 *
 * - Opus 5.5, Opus 5 and the Fable/Mythos models never stop thinking: no "off".
 * - Sonnet 5.5 refuses `{type: "disabled"}`; its "off" is `{type: "between_tools"}`,
 *   sent with no other thinking field and no effort above "high".
 * - Haiku 5.5 and the older adaptive models take `{type: "disabled"}`, also only
 *   at "high" or below.
 * - Haiku 4.5 and older take no effort at all.
 *
 * `preserved` marks the models whose thinking blocks are bound to the
 * conversation that produced them (preserved thinking), which get
 * `block_binding: drop_block` when their thinking is adaptive.
 */
export interface ClaudeModel {
  /** Thinking levels, weakest first; "off" only where the model can answer without thinking. */
  levels: Effort[];
  /** The level Socrates uses when the user chose none: the model's own default. */
  default: Effort | null;
  /** How "off" is sent. */
  off?: "disabled" | "between_tools";
  preserved?: boolean;
  /** Accepts the server-side refusal fallback in its `"default"` form. */
  fallback?: boolean;
  maxOutputTokens?: number;
}

const ALL: Effort[] = ["low", "medium", "high", "xhigh", "max"];
const NO_XHIGH: Effort[] = ["low", "medium", "high", "max"];
const OUTPUT = 128_000;

const MODELS: Record<string, ClaudeModel> = {
  "claude-fable-5-2": { levels: ALL, default: "high", preserved: true, fallback: true, maxOutputTokens: OUTPUT },
  "claude-mythos-5-2": { levels: ALL, default: "high", preserved: true, maxOutputTokens: OUTPUT },
  "claude-fable-5-1": { levels: ALL, default: "high", preserved: true, fallback: true, maxOutputTokens: OUTPUT },
  "claude-mythos-5-1": { levels: ALL, default: "high", preserved: true, maxOutputTokens: OUTPUT },
  "claude-fable-5": { levels: ALL, default: "high", maxOutputTokens: OUTPUT },
  "claude-mythos-5": { levels: ALL, default: "high", maxOutputTokens: OUTPUT },
  "claude-opus-5-5": { levels: ALL, default: "medium", preserved: true, fallback: true, maxOutputTokens: OUTPUT },
  "claude-opus-5": { levels: ALL, default: "high", fallback: true, maxOutputTokens: OUTPUT },
  "claude-opus-4-8": { levels: ["off", ...ALL], default: "high", off: "disabled", maxOutputTokens: OUTPUT },
  "claude-opus-4-7": { levels: ["off", ...ALL], default: "high", off: "disabled", maxOutputTokens: OUTPUT },
  "claude-opus-4-6": { levels: ["off", ...NO_XHIGH], default: "high", off: "disabled", maxOutputTokens: OUTPUT },
  "claude-sonnet-5-5": { levels: ["off", ...ALL], default: "high", off: "between_tools", preserved: true, fallback: true, maxOutputTokens: OUTPUT },
  "claude-sonnet-5": { levels: ["off", ...ALL], default: "high", off: "disabled", maxOutputTokens: OUTPUT },
  "claude-sonnet-4-6": { levels: ["off", ...NO_XHIGH], default: "high", off: "disabled", maxOutputTokens: OUTPUT },
  "claude-haiku-5-5": { levels: ["off", ...ALL], default: "medium", off: "disabled", preserved: true, maxOutputTokens: OUTPUT },
};

/** A model we know nothing about is sent no thinking settings at all. */
const UNKNOWN: ClaudeModel = { levels: [], default: null };

/** The rules for a Claude model id; a dated snapshot (`claude-haiku-4-5-20251001`) is its model. */
export function claudeModel(model: string): ClaudeModel {
  return MODELS[model.replace(/-\d{8}$/, "")] ?? UNKNOWN;
}

/**
 * The level to send for a requested one: the request's own when the model
 * accepts it, else the nearest it does (the weaker on a tie). "off" on a
 * model that cannot stop thinking becomes its weakest level. Null: send no
 * level.
 */
export function claudeLevel(caps: ClaudeModel, effort: Effort | undefined): Effort | null {
  if (!effort || !caps.levels.length) return null;
  if (caps.levels.includes(effort)) return effort;
  const thinking = caps.levels.filter((l) => l !== "off");
  if (effort === "off") return thinking[0] ?? null;
  const at = EFFORTS.indexOf(effort);
  let best: Effort | null = null;
  for (const level of thinking) {
    if (best === null || Math.abs(EFFORTS.indexOf(level) - at) < Math.abs(EFFORTS.indexOf(best) - at)) best = level;
  }
  return best;
}
