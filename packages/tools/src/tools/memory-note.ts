import { MemoryNoteInput } from "@socrates/contracts";
import type { HandlerContext } from "../context";
import { ToolError } from "../errors";
import { type ToolHandler, json } from "../handler";
import { JOT_MAX_CHARS } from "./work-memory";

/**
 * Jot one lesson for the project's notes the moment it is learned, mid-work
 * (agent-harness.md, "Work memory", "Jots"). It is saved at once, so it
 * survives a stop or a limit; the step after the turn files it into a topic.
 * A permanent tool of the working turn; the step after a turn does not have it.
 */
export const memoryNoteTool: ToolHandler<MemoryNoteInput> = {
  name: "memory_note",
  description: `Jot a lesson for this project's notes the moment you learn it mid-work: a pitfall and its fix, where something lives, a command that works, a decision the user confirmed. One or two sentences, at most ${JOT_MAX_CHARS} characters. Saved at once and filed after the turn. Not progress, plans, or what the files say plainly.`,
  schema: MemoryNoteInput,
  concurrency: "serial",
  mutating: false,
  async execute(input, ctx: HandlerContext) {
    const jot = ctx.workMemory?.jot;
    if (!jot) throw new ToolError("memory_off", "Saving memories is off, so nothing was noted.", "Carry on with the work; say what you learned in your answer instead.", false);
    const text = input.text.replace(/\s+/g, " ").trim();
    if ([...text].length > JOT_MAX_CHARS) throw new ToolError("note_too_long", `The note is ${[...text].length} characters; the limit is ${JOT_MAX_CHARS}.`, "Keep the one lesson: what to do or avoid, and where. Jot a second lesson in a call of its own.");
    try {
      const kept = jot(text);
      const result = { noted: kept.noted, ...(kept.noted ? {} : { note: "Already noted." }), pending: kept.pending };
      return { content: json(result), result };
    } catch (error) {
      throw new ToolError("note_refused", error instanceof Error ? error.message : String(error), "Carry on with the work.", false);
    }
  },
};
