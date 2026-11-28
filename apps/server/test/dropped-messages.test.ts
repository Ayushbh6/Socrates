import { describe, expect, it } from "vitest";
import { interruptUnfinishedTurns } from "@socrates/agent";
import { fixedClock } from "@socrates/shared";
import { LedgerStore } from "@socrates/store";
import { conversationHistory } from "../src/views";

describe("messages a restart left unplaced", () => {
  it("are marked dropped once, with a reason, instead of showing as working forever", () => {
    const store = LedgerStore.open({ path: ":memory:", clock: fixedClock("2026-09-01T10:00:00Z") });
    const lane = store.openLane();
    store.recordUserMessage("queued behind the running lane turn", lane.id);
    store.recordUserMessage("main message mid-routing", null);
    // The restart.
    interruptUnfinishedTurns(store);
    store.recoverClarificationReplies();
    expect(store.dropUnplacedMessages()).toBe(2);
    expect(store.dropUnplacedMessages()).toBe(0);
    for (const laneId of [lane.id, null]) {
      const [item] = conversationHistory(store, laneId).items;
      expect(item).toMatchObject({ unrouted: false, dropped: expect.stringContaining("send it again") });
    }
    // Events alone rebuild the same state.
    const copy = LedgerStore.open({ path: ":memory:", clock: fixedClock("2026-09-01T10:00:00Z") });
    copy.restoreEvents(store.listEvents());
    expect(conversationHistory(copy, null).items[0]).toMatchObject({ unrouted: false, dropped: expect.any(String) });
  });
});
