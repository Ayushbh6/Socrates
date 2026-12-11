import { describe, expect, it } from "vitest";
import { fixedClock } from "@socrates/shared";
import { LedgerStore } from "@socrates/store";
import { activityOf } from "../src/activity";
import { conversationHistory, goalsView } from "../src/views";

/** Selectors are for the model and the harness (agent-harness.md, "Selectors stay inside"). */
describe("what the page shows of the agent's own words", () => {
  function seed() {
    const store = LedgerStore.open({ path: ":memory:", clock: fixedClock("2026-12-11T10:00:00Z") });
    const goal = store.createGoal({ title: "ITG project" });
    const review = store.createTask(goal.id, { title: "Review ITG sammy work so far" });
    const search = store.createTask(goal.id, { title: "Find the Qwen settings" });
    const message = store.recordUserMessage("how far is the review?");
    const turn = store.bindTurn({ userEventId: message.id, taskId: review.id, route: "create_new" });
    const response = store.recordResponse("The qwen grep in the main conversation belongs to g1/t2, and I haven't seen its results.", { turn_id: turn.id });
    store.completeTurn(turn.id, { responseEventId: response.id, continuationNote: "Review delivered; the grep runs in g1/t2.", goalNote: "ITG: RAG-P1 (g1/t1) found three unpushed commits. This goal (g1) is the only one." });
    return { store, response, search };
  }
  const titled = "The qwen grep in the main conversation belongs to “Find the Qwen settings”, and I haven't seen its results.";

  it("names tasks by their titles in answers, live and after a reload", () => {
    const { store, response } = seed();
    expect(activityOf(store, store.getEvent(response.id)!)).toMatchObject({ kind: "answer", text: titled });
    expect(conversationHistory(store, null).items[0]!.parts[0]!.answer).toBe(titled);
  });

  it("names tasks by their titles in the notes on the goal and task cards", () => {
    const { store } = seed();
    const [goal] = goalsView(store);
    expect(goal!.note).toBe("ITG: RAG-P1 (“Review ITG sammy work so far”) found three unpushed commits. This goal (“ITG project”) is the only one.");
    expect(goal!.tasks.find((t) => t.number === 1)!.note).toBe("Review delivered; the grep runs in “Find the Qwen settings”.");
  });

  it("leaves the ledger as written, so the agent still reads its selectors", () => {
    const { store, response, search } = seed();
    expect((store.getEvent(response.id)!.payload as { text: string }).text).toContain("g1/t2");
    expect(store.requireGoal(search.goalId).note).toContain("(g1/t1)");
  });
});
