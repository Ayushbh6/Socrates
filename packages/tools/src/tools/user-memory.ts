import { UserMemoryInput } from "@socrates/contracts";
import type { HandlerContext } from "../context";
import { ToolError } from "../errors";
import { type ToolHandler, json } from "../handler";

/**
 * The tool of the step after a turn that learns about the user (agent-harness.md,
 * "Memory", "Learning after the turn"): it saves entries of user memory, shown
 * under the turn's answer with Undo. It is offered only in that step, and the
 * runner refuses it anywhere else.
 */
export const userMemoryTool: ToolHandler<UserMemoryInput> = {
  name: "user_memory",
  description: "Save what this turn showed, from the user's own words. scope user, everywhere: kind about (who they are, what they build or aim for), preference (how they want you to work in every project) or knowledge (a fact or decision for later). scope goal, this project only: a rule the user wants followed here. One sentence each, at most 280 characters.",
  schema: UserMemoryInput,
  concurrency: "serial",
  mutating: false,
  async execute(input, ctx: HandlerContext) {
    const remember = ctx.workMemory?.remember;
    if (!remember) throw new ToolError("unknown_tool", "There is no tool named user_memory.", "Use the permanent tools.");
    const results = input.save.map((save) => {
      try {
        const kept = remember(save);
        return { text: save.text, handle: kept.handle, ...(kept.created ? {} : { note: "Already remembered." }) };
      } catch (error) {
        return { text: save.text, refused: error instanceof Error ? error.message : String(error) };
      }
    });
    const result = { action: "save", results };
    return { content: json(result), result };
  },
};
