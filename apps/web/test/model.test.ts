import { describe, expect, it } from "vitest";
import { type Model, asked, continueKeep, currentRoute, dayLabel, emptyModel, fromHistory, handedAway, laneCopy, laneOf, limitOf, orbDocked, orbState, reduce, replayFrom, sendTarget, viewedExchange, workLine } from "../src/lib/model";
import type { Activity, ActivityBody, HistoryItem, ServerMessage } from "../src/lib/types";

let seq = 100;
const at = "2026-10-04T10:00:00Z";
const act = (conversation: string, body: ActivityBody): ServerMessage => ({ type: "activity", seq: ++seq, at, conversation, ...body } as { type: "activity" } & Activity);
const run = (model: Model, ...messages: ServerMessage[]) => messages.reduce((m, message) => reduce(m, { type: "server", message }), model);
const route = { goal: { number: 2, title: "Ship auth" }, task: { number: 3, title: "Fix login" } };
const readCall = { kind: "read" as const, verb: "Read", active: "Reading", target: "src/refresh.ts", detail: null };
const result = { summary: null, preview: "", truncated: false, diff: null, verb: null, ms: 12 };

const item = (over: Partial<HistoryItem>): HistoryItem => ({
  id: "ev", seq: 10, at, message: "Earlier question", unrouted: false, question: null,
  parts: [{ projectTurn: 1, status: "completed", ...route, chat: 1, lane: null, handedOff: false, answer: "Earlier answer", interrupted: null, toolCalls: [{ handle: "e1", line: "read a.ts", status: "ok" }] }],
  ...over,
});

describe("the conversation model", () => {
  it("keeps the router's thinking from progress and from history", () => {
    let m = reduce(emptyModel(), { type: "sent", id: "k1", text: "Where does this go?", to: "main", at });
    m = run(m, { type: "progress", id: "k1", conversation: "main", trail: [{ stage: "routing", at }], thinking: "Probably the login work." });
    expect(m.conversations.main![0]!.routingThinking).toBe("Probably the login work.");
    // Something to read moves the orb aside, as work does.
    expect(orbDocked(orbState(m.conversations.main![0]!, []))).toBe(true);
    m = run(m, { type: "progress", id: "k1", conversation: "main", trail: [{ stage: "routing", at }, { stage: "preparing", at }] });
    expect(m.conversations.main![0]!.routingThinking).toBe("Probably the login work.");
    const saved = reduce(emptyModel(), { type: "history", conversation: "main", items: [item({ parts: [{ ...item({}).parts[0]!, routingThinking: "It continues the login fix." }] })] });
    expect(saved.conversations.main![0]!.routingThinking).toBe("It continues the login fix.");
    expect(reduce(emptyModel(), { type: "history", conversation: "main", items: [item({})] }).conversations.main![0]!.routingThinking).toBeNull();
  });

  it("keeps the router's reason with the place, live and from history", () => {
    const reason = "You're continuing the login fix.";
    let m = reduce(emptyModel(), { type: "sent", id: "r1", text: "Try again", to: "main", at });
    m = run(m, act("main", { kind: "message", text: "Try again" }), act("main", { kind: "routed", turnId: "t1", projectTurn: 4, ...route, lane: null, reason }));
    expect(m.conversations.main![0]!.route).toMatchObject({ ...route, reason });
    const saved = reduce(emptyModel(), { type: "history", conversation: "main", items: [item({ parts: [{ ...item({}).parts[0]!, reason }] })] });
    expect(saved.conversations.main![0]!.route).toMatchObject({ ...route, reason });
    const unrouted = reduce(emptyModel(), { type: "history", conversation: "main", items: [item({})] });
    expect(unrouted.conversations.main![0]!.route).not.toHaveProperty("reason");
  });

  it("starts a fresh canvas empty while keeping saved history and live work selectable", () => {
    let m = reduce(emptyModel(), { type: "history", conversation: "main", items: [item({})] });
    const saved = m.conversations.main!;
    expect(viewedExchange(saved, undefined)).toBeNull();
    expect(viewedExchange(saved, saved[0]!.key)).toBe(saved[0]);
    expect(viewedExchange(saved, null)).toBe(saved[0]);
    m = reduce(m, { type: "sent", id: "fresh", text: "New question", to: "main", at });
    expect(viewedExchange(m.conversations.main!, undefined)?.message).toBe("New question");
    expect(saved).toHaveLength(1);
  });

  it("turns a sent message into one exchange with its steps, tools and answer, then done", () => {
    let m = reduce(emptyModel(), { type: "sent", id: "c1", text: "Why does login fail?", to: "main", at });
    expect(m.conversations.main![0]).toMatchObject({ key: "cc1", state: "sending", sendId: "c1" });
    expect(orbState(m.conversations.main![0]!, [])).toBe("thinking");
    m = run(m,
      act("main", { kind: "message", text: "Why does login fail?" }),
      act("main", { kind: "routed", turnId: "t1", projectTurn: 4, ...route, lane: null }),
    );
    expect(m.conversations.main).toHaveLength(1);
    expect(m.conversations.main![0]).toMatchObject({ key: `m${seq - 1}`, state: "working", sendId: "c1", route });
    expect(orbDocked(orbState(m.conversations.main![0]!, []))).toBe(false);
    m = run(m,
      act("main", { kind: "step", turnId: "t1", text: "Checking the refresh handler." }),
      act("main", { kind: "tool_started", turnId: "t1", task: "g2/t3", handle: "e4", line: "read src/refresh.ts", call: readCall }),
    );
    expect(orbState(m.conversations.main![0]!, [])).toBe("working");
    m = run(m,
      act("main", { kind: "tool_finished", turnId: "t1", task: "g2/t3", handle: "e4", status: "ok", result: { ...result, preview: "export function refresh" } }),
      act("main", { kind: "answer", turnId: "t1", text: "The refresh path drops the token." }),
      act("main", { kind: "finished", turnId: "t1", status: "completed", reason: null }),
    );
    const done = m.conversations.main![0]!;
    expect(done.steps).toEqual([
      { kind: "step", text: "Checking the refresh handler." },
      { kind: "tool", handle: "e4", task: "g2/t3", turnId: "t1", call: readCall, status: "ok", result: { ...result, preview: "export function refresh" }, at },
    ]);
    expect(done).toMatchObject({ answers: ["The refresh path drops the token."], state: "done" });
    expect(orbState(done, [])).toBe("done");
    expect(m.seq).toBe(seq);
  });

  it("waits on an approval, records stops, and marks a failed send", () => {
    let m = run(emptyModel(), act("main", { kind: "message", text: "Run it" }), act("main", { kind: "tool_started", turnId: "t1", task: "g1/t1", handle: "e1", line: "terminal npm test", call: readCall }));
    const approval = { id: "a1", conversation: "main", lane: null, turnId: "t1", task: null, kind: "action", tool: "terminal", detail: "Run npm test", preview: null };
    expect(orbState(m.conversations.main![0]!, [approval])).toBe("waiting");
    m = run(m, act("main", { kind: "finished", turnId: "t1", status: "interrupted", reason: "cancelled" }));
    expect(m.conversations.main![0]).toMatchObject({ state: "stopped", note: "Stopped." });
    m = reduce(m, { type: "sent", id: "c2", text: "Again", to: "main", at });
    m = run(m, { type: "error", id: "c2", code: "lane_limit", message: "Four lanes are already working." });
    expect(m.conversations.main!.at(-1)).toMatchObject({ state: "failed", note: "Four lanes are already working." });
    m = reduce(m, { type: "unsent", id: "c2" });
    expect(m.conversations.main).toHaveLength(1);
  });

  it("keeps a message that is only images as one exchange with an empty text", () => {
    const image = { id: "a".repeat(32), name: "screen.png", media_type: "image/png" as const, width: 10, height: 10, bytes: 100 };
    let m = reduce(emptyModel(), { type: "sent", id: "c9", text: "", to: "main", at, attachments: [image] });
    m = run(m, act("main", { kind: "message", text: "", attachments: [image] }), act("main", { kind: "routed", turnId: "t9", projectTurn: 9, ...route, lane: null }));
    expect(m.conversations.main).toHaveLength(1);
    expect(m.conversations.main![0]).toMatchObject({ message: "", attachments: [image], sendId: "c9", state: "working" });
  });

  it("moves a message sent to a new lane into that lane, and follows a handoff into the lane", () => {
    let m = reduce(emptyModel(), { type: "sent", id: "c3", text: "Write NOTES.md", to: "new_lane", at });
    expect(m.pending).toHaveLength(1);
    m = run(m, act("lane_1", { kind: "lane", laneId: "lane_1", number: 1, state: "opened" }), { type: "accepted", id: "c3", conversation: "lane_1" });
    expect(m.pending).toEqual([]);
    expect(m.conversations.lane_1![0]).toMatchObject({ message: "Write NOTES.md", conversation: "lane_1", state: "sending" });

    m = run(m,
      act("main", { kind: "message", text: "Also add a line to the notes" }),
      act("main", { kind: "routed", turnId: "t9", projectTurn: 7, ...route, lane: null }),
      act("main", { kind: "handed_off", turnId: "t9", lane: 1 }),
      act("lane_1", { kind: "message", text: "Write NOTES.md" }),
      act("lane_1", { kind: "answer", turnId: "t8", text: "Created." }),
      act("lane_1", { kind: "finished", turnId: "t8", status: "completed", reason: null }),
      act("lane_1", { kind: "tool_started", turnId: "t9", task: "g2/t3", handle: "e2", line: "edit NOTES.md", call: readCall }),
    );
    expect(m.conversations.main![0]).toMatchObject({ state: "done", steps: [{ kind: "handed_off", lane: 1 }] });
    expect(m.conversations.lane_1!.map((e) => [e.message, e.state])).toEqual([["Write NOTES.md", "done"], ["Also add a line to the notes", "working"]]);
    // The lane's copy of a message this page sent keeps its id, so the canvas can follow it there.
    let placed = reduce(emptyModel(), { type: "sent", id: "c7", text: "Check my calendar", to: "main", at });
    placed = run(placed,
      act("main", { kind: "message", text: "Check my calendar" }),
      act("main", { kind: "routed", turnId: "t12", projectTurn: 8, ...route, lane: null }),
      act("lane_1", { kind: "lane", laneId: "lane_1", number: 1, state: "opened" }),
      act("main", { kind: "handed_off", turnId: "t12", lane: 1, laneId: "lane_1", ...route }),
    );
    expect(placed.conversations.lane_1![0]).toMatchObject({ message: "Check my calendar", sendId: "c7", state: "working" });
  });

  it("shows main's own newest question, not one handed whole to a lane", () => {
    const m = run(emptyModel(),
      act("main", { kind: "message", text: "Add a --dry-run flag" }),
      act("main", { kind: "routed", turnId: "t30", projectTurn: 10, ...route, lane: null }),
      act("main", { kind: "message", text: "Unrelated: three taglines" }),
      act("main", { kind: "routed", turnId: "t31", projectTurn: 11, ...route, lane: null }),
      act("lane_1", { kind: "lane", laneId: "lane_1", number: 1, state: "opened" }),
      act("main", { kind: "handed_off", turnId: "t31", lane: 1, laneId: "lane_1", ...route, reason: "parallel" }),
    );
    const main = m.conversations.main!;
    expect(viewedExchange(main, null)?.message).toBe("Add a --dry-run flag");
    // Chosen from the list, the handed question still shows.
    expect(viewedExchange(main, main[1]!.key)?.message).toBe("Unrelated: three taglines");
    expect(m.conversations.lane_1![0]).toMatchObject({ message: "Unrelated: three taglines", state: "working" });
  });

  it("counts a question as handed away after a reload, though history gives it the lane's answer, unless a part ran in main", () => {
    const part = (turnId: string, handedOff: boolean, answer: string) => ({ turnId, projectTurn: 1, status: "completed" as const, ...route, chat: 1, lane: handedOff ? 1 : null, handedOff, answer, interrupted: null, toolCalls: [] });
    const handed = fromHistory(item({ parts: [part("t1", true, "Lane's answer")] }), "main");
    expect(handed.answers).toEqual(["Lane's answer"]);
    expect(handedAway(handed)).toBe(true);
    expect(handedAway(fromHistory(item({ parts: [part("t1", false, "Main's answer"), part("t2", true, "Lane's answer")] }), "main"))).toBe(false);
    expect(viewedExchange([fromHistory(item({ seq: 1, parts: [part("t0", false, "Mine")] }), "main"), handed], null)?.answers).toEqual(["Mine"]);
  });

  it("gives main's copy of a handed question the lane's answer, so it stays readable once the lane is closed", () => {
    const m = run(emptyModel(),
      act("main", { kind: "message", text: "Add a --dry-run flag" }),
      act("main", { kind: "routed", turnId: "t40", projectTurn: 12, ...route, lane: null }),
      act("main", { kind: "answer", turnId: "t40", text: "Added." }),
      act("main", { kind: "finished", turnId: "t40", status: "completed", reason: null }),
      act("main", { kind: "message", text: "Unrelated: three taglines" }),
      act("main", { kind: "routed", turnId: "t41", projectTurn: 13, ...route, lane: null }),
      act("lane_1", { kind: "lane", laneId: "lane_1", number: 1, state: "opened" }),
      act("main", { kind: "handed_off", turnId: "t41", lane: 1, laneId: "lane_1", ...route, reason: "parallel" }),
      act("lane_1", { kind: "answer", turnId: "t41", text: "One, two, three." }),
      act("lane_1", { kind: "finished", turnId: "t41", status: "completed", reason: null }),
      act("lane_1", { kind: "lane", laneId: "lane_1", number: 1, state: "closed" }),
    );
    const main = m.conversations.main!;
    expect(main[1]).toMatchObject({ message: "Unrelated: three taglines", answers: ["One, two, three."], state: "done" });
    expect(handedAway(main[1]!)).toBe(true);
    expect(viewedExchange(main, null)?.message).toBe("Add a --dry-run flag");
    expect(m.conversations.lane_1![0]!.answers).toEqual(["One, two, three."]);
  });

  it("names the lane a handed question went to, live and after a reload, and finds the lane's own copy of it", () => {
    const m = run(emptyModel(),
      act("main", { kind: "message", text: "Unrelated: three taglines" }),
      act("main", { kind: "routed", turnId: "t41", projectTurn: 13, ...route, lane: null }),
      act("lane_1", { kind: "lane", laneId: "lane_1", number: 1, state: "opened" }),
      act("main", { kind: "handed_off", turnId: "t41", lane: 1, laneId: "lane_1", ...route, reason: "parallel" }),
      act("lane_1", { kind: "answer", turnId: "t41", text: "One, two, three." }),
      act("lane_1", { kind: "finished", turnId: "t41", status: "completed", reason: null }),
    );
    const asked = m.conversations.main![0]!;
    expect(laneOf(asked)).toEqual({ number: 1, id: "lane_1" });
    // Live, the lane's copy has its own key: it is found by turn.
    expect(laneCopy(m.conversations.lane_1!, asked)?.answers).toEqual(["One, two, three."]);

    const part = (handedOff: boolean, laneId?: string) => ({ turnId: "t9", projectTurn: 1, status: "completed" as const, ...route, chat: 1, lane: 1, ...(laneId ? { laneId } : {}), handedOff, answer: "Lane's answer", interrupted: null, toolCalls: [] });
    const fromMain = fromHistory(item({ seq: 9, parts: [part(true, "lane_7")] }), "main");
    expect(laneOf(fromMain)).toEqual({ number: 1, id: "lane_7" });
    // An older server sends no lane id: the number still names it.
    expect(laneOf(fromHistory(item({ seq: 9, parts: [part(true)] }), "main"))).toEqual({ number: 1, id: null });
    // Loaded from history, the lane's copy shares main's key.
    const inLane = fromHistory(item({ seq: 9, parts: [part(false, "lane_7")] }), "lane_7");
    expect(laneCopy([inLane], fromMain)).toBe(inLane);
    // A question main answered itself, even in part, stays main's.
    expect(laneOf(fromHistory(item({ seq: 9, parts: [{ ...part(false), lane: null, turnId: "t8" }, part(true, "lane_7")] }), "main"))).toBeNull();
    expect(laneOf(inLane)).toBeNull();
  });

  it("shows what the user added while a turn worked as a step of that turn", () => {
    let m = run(emptyModel(),
      act("main", { kind: "message", text: "Fix the hero" }),
      act("main", { kind: "routed", turnId: "t20", projectTurn: 9, ...route, lane: null }),
      act("main", { kind: "steered", turnId: "t20", steeredTurnId: "t21", text: "use clamp(), not media queries" }),
    );
    expect(m.conversations.main![0]!.steps).toEqual([{ kind: "steer", text: "use clamp(), not media queries", at }]);
    expect(m.conversations.main![0]!.state).toBe("working");
  });

  it("keeps one exchange when a new lane's message is saved before the send is accepted", () => {
    let m = reduce(emptyModel(), { type: "sent", id: "c5", text: "Create NOTES.md", to: "new_lane", at });
    m = run(m,
      act("lane_2", { kind: "lane", laneId: "lane_2", number: 2, state: "opened" }),
      act("lane_2", { kind: "message", text: "Create NOTES.md" }),
      { type: "accepted", id: "c5", conversation: "lane_2" },
      act("lane_2", { kind: "answer", turnId: "t5", text: "Created." }),
    );
    expect(m.pending).toEqual([]);
    expect(m.conversations.lane_2).toHaveLength(1);
    expect(m.conversations.lane_2![0]).toMatchObject({ sendId: "c5", answers: ["Created."], state: "working" });
  });

  it("sends every message, even to main while it works: Socrates places it (Queue stays an explicit choice)", () => {
    expect(sendTarget("main", true)).toBe("send");
    expect(sendTarget("main", false)).toBe("send");
    expect(sendTarget("lane_1", true)).toBe("send");
  });

  it("loads history oldest first, pages older items, and rebuilds a replayed message from its events", () => {
    let m = reduce(emptyModel(), { type: "history", conversation: "main", items: [item({ seq: 20, message: "Newer" }), item({ seq: 10 })] });
    expect(m.conversations.main!.map((e) => [e.seq, e.message, e.state, e.answers[0]])).toEqual([[10, "Earlier question", "done", "Earlier answer"], [20, "Newer", "done", "Earlier answer"]]);
    // Steps come from the item's activities alone.
    expect(m.conversations.main![0]!.steps).toEqual([]);
    m = reduce(m, { type: "history", conversation: "main", items: [item({ seq: 5, message: "Oldest" })], older: true });
    expect(m.conversations.main!.map((e) => e.seq)).toEqual([5, 10, 20]);
    m = run(m, { type: "activity", seq: 20, at, conversation: "main", kind: "message", text: "Newer" } as ServerMessage);
    expect(m.conversations.main!.at(-1)).toMatchObject({ seq: 20, steps: [], answers: [], state: "working" });
    const stopped = reduce(emptyModel(), { type: "history", conversation: "main", items: [item({ parts: [{ ...item({}).parts[0]!, status: "interrupted", interrupted: "restarted", answer: null }] })] });
    expect(stopped.conversations.main![0]).toMatchObject({ state: "stopped", note: "Stopped when Socrates restarted." });
  });

  it("knows when a safeguard ended the work, from the live finish and from history", () => {
    // Only the three per-turn limits can be continued: a final answer, the context ceiling and old records cannot.
    expect(["steps", "time", "tokens", "final", "context", null, undefined].map(limitOf)).toEqual(["steps", "time", "tokens", null, null, null, null]);
    let m = run(reduce(emptyModel(), { type: "sent", id: "c1", text: "Do it all.", to: "main", at }),
      act("main", { kind: "message", text: "Do it all." }),
      act("main", { kind: "routed", turnId: "t1", projectTurn: 4, ...route, lane: null }),
      act("main", { kind: "answer", turnId: "t1", text: "Part of it is done." }),
      act("main", { kind: "finished", turnId: "t1", status: "completed", reason: null, stop: "steps" }),
    );
    expect(m.conversations.main![0]).toMatchObject({ state: "done", limit: "steps" });
    const part = item({}).parts[0]!;
    m = reduce(emptyModel(), { type: "history", conversation: "main", items: [item({ seq: 30, parts: [{ ...part, stop: "time" }] }), item({ seq: 20, parts: [{ ...part, stop: "final" }] }), item({ seq: 10 })] });
    expect(m.conversations.main!.map((e) => e.limit)).toEqual([null, null, "time"]);
  });

  it("keeps a continued message in its task in the main conversation, but not in General or a lane", () => {
    const exchange = reduce(emptyModel(), { type: "history", conversation: "main", items: [item({})] }).conversations.main![0]!;
    const goals = [{ number: 2, general: false }, { number: 1, general: true }];
    expect(continueKeep(exchange, "main", goals)).toEqual({ goal: 2, task: 3 });
    expect(continueKeep(exchange, "lane_1", goals)).toBeUndefined();
    expect(continueKeep(exchange, "main", [{ number: 2, general: true }])).toBeUndefined();
    expect(continueKeep({ ...exchange, route: null }, "main", goals)).toBeUndefined();
  });

  it("replays from just before the oldest unfinished message, or from the status", () => {
    const working = item({ seq: 30, parts: [{ ...item({}).parts[0]!, status: "in_progress", answer: null }] });
    expect(replayFrom([[item({ seq: 40 }), working], [item({ seq: 35, unrouted: true, parts: [] })]], 50)).toBe(29);
    expect(replayFrom([[item({ seq: 40 })]], 50)).toBe(50);
  });

  it("collects lane notices from results until dismissed", () => {
    let m = run(emptyModel(), { type: "result", id: "c1", conversation: "main", result: { kind: "answered", text: "ok", notices: ["Lane 1 finished: Create NOTES.md"] } });
    expect(m.notices.map((n) => n.text)).toEqual(["Lane 1 finished: Create NOTES.md"]);
    m = reduce(m, { type: "dismiss", id: m.notices[0]!.id });
    expect(m.notices).toEqual([]);
  });
});

describe("standard mode helpers", () => {
  it("finds the newest routed question and describes work in progress", () => {
    let m = run(emptyModel(), act("main", { kind: "message", text: "One" }), act("main", { kind: "routed", turnId: "a", projectTurn: 1, ...route, lane: null }), act("main", { kind: "message", text: "Two" }));
    expect(currentRoute(m.conversations.main!)).toEqual({ ...route, projectTurn: 1 });
    const latest = m.conversations.main!.at(-1)!;
    // The answer's own work says when it thinks or works; the thread line covers only approvals and sending.
    expect(workLine(orbState(latest, []), latest)).toBeNull();
    expect(workLine("waiting", latest)).toBe("Waiting for your approval");
    expect(workLine("thinking", { ...latest, state: "sending" })).toBe("Sending…");
    expect(workLine("done", null)).toBeNull();
  });
});

describe("drafts of a reply that is arriving", () => {
  const draft = (turnId: string, call: number, kind: "narration" | "answer" | "thinking", text: string, conversation = "main"): ServerMessage => ({ type: "draft", conversation, turnId, call, kind, text });
  const working = () => run(emptyModel(),
    act("main", { kind: "message", text: "Why does login fail?" }),
    act("main", { kind: "routed", turnId: "t1", projectTurn: 4, ...route, lane: null }),
  );
  const exchange = (m: Model, conversation = "main") => m.conversations[conversation]!.at(-1)!;

  it("shows the draft on the exchange of its turn, moves the orb, and never moves the page's place in the log", () => {
    const before = working();
    expect(orbState(exchange(before), [])).toBe("thinking");
    const m = run(before, draft("t1", 1, "answer", "The refresh"));
    expect(exchange(m).draft).toEqual({ turnId: "t1", call: 1, kind: "answer", text: "The refresh" });
    expect(orbState(exchange(m), [])).toBe("working");
    expect(orbDocked(orbState(exchange(m), []))).toBe(true);
    expect(m.seq).toBe(before.seq);
    expect(run(m, draft("t1", 1, "answer", "The refresh path")).conversations.main![0]!.draft!.text).toBe("The refresh path");
  });

  it("lets a later request's draft replace an earlier one, and ignores a stale one", () => {
    let m = run(working(), draft("t1", 2, "answer", "Second request"));
    m = run(m, draft("t1", 1, "narration", "Late and stale"));
    expect(exchange(m).draft).toMatchObject({ call: 2, text: "Second request" });
    m = run(m, draft("t1", 3, "answer", "Third"));
    expect(exchange(m).draft).toMatchObject({ call: 3, text: "Third" });
  });

  it("carries the visible plain-text prefix into the final answer instead of revealing it again", () => {
    const visible = "The answer is ready.\n\n";
    const final = `${visible}The remaining details follow.`;
    const candidate = run(working(), draft("t1", 1, "narration", visible));
    // Thinking-only activity during finalization leaves the candidate visible.
    const repairing = run(candidate, act("main", { kind: "step", turnId: "t1", text: "", thinking: "Formatting the answer." }));
    const saved = run(repairing, act("main", { kind: "answer", turnId: "t1", text: final }));
    expect(exchange(saved)).toMatchObject({ answers: [final], draft: null, answerStarts: { 0: visible.length } });
    const done = run(saved, act("main", { kind: "finished", turnId: "t1", status: "completed", reason: null }));
    expect(exchange(done)).toMatchObject({ answers: [final], answerStarts: { 0: visible.length } });
  });

  it("shows a rewritten final answer immediately after a plain-text candidate", () => {
    const candidate = run(working(), draft("t1", 1, "narration", "The initial wording."));
    const text = "The corrected wording.";
    const saved = run(candidate, act("main", { kind: "answer", turnId: "t1", text }));
    expect(exchange(saved)).toMatchObject({ answers: [text], draft: null, answerStarts: { 0: text.length } });
  });

  it("does not carry saved tool narration or another turn's draft into an answer", () => {
    const candidate = run(working(), draft("t1", 1, "narration", "Checking the file."));
    const toolNarration = run(candidate, act("main", { kind: "step", turnId: "t1", text: "Checking the file." }));
    const saved = run(toolNarration, act("main", { kind: "answer", turnId: "t1", text: "The file is correct." }));
    expect(exchange(saved).answerStarts).toEqual({});
    const other = run(candidate, act("main", { kind: "answer", turnId: "t0", text: "Another answer." }));
    expect(exchange(other).answerStarts).toEqual({});
    expect(exchange(other).draft?.turnId).toBe("t1");
    const own = run(other, act("main", { kind: "answer", turnId: "t1", text: "Checking the file. All correct." }));
    expect(exchange(own).answerStarts).toEqual({ 1: "Checking the file.".length });
    const replayed = run(own, { type: "activity", seq: exchange(own).seq!, at, conversation: "main", kind: "message", text: "Why does login fail?" });
    expect(exchange(replayed)).toMatchObject({ answers: [], answerStarts: {} });
  });

  it("is replaced by the saved narration, answer or end of its turn, and only for its own turn", () => {
    const base = run(working(), draft("t1", 1, "narration", "Checking the refresh handler"));
    const saved = run(base, act("main", { kind: "step", turnId: "t1", text: "Checking the refresh handler." }));
    expect(exchange(saved).draft).toBeNull();
    expect(exchange(saved).steps).toEqual([{ kind: "step", text: "Checking the refresh handler." }]);
    const answered = run(saved, draft("t1", 2, "answer", "The refresh path"), act("main", { kind: "answer", turnId: "t1", text: "The refresh path drops the token." }));
    expect(exchange(answered).draft).toBeNull();
    expect(exchange(answered).answers).toEqual(["The refresh path drops the token."]);
    // The end of a turn clears a draft whose answer never came, such as a stopped one.
    const stopped = run(base, act("main", { kind: "finished", turnId: "t1", status: "interrupted", reason: "cancelled" }));
    expect(exchange(stopped)).toMatchObject({ draft: null, state: "stopped" });
    // Another turn's activity leaves it alone.
    const other = run(base, act("main", { kind: "answer", turnId: "t0", text: "Something else" }));
    expect(exchange(other).draft).toMatchObject({ turnId: "t1" });
  });

  it("puts a lane's draft in the lane and rebuilds a replayed message without one", () => {
    let m = run(emptyModel(),
      act("lane1", { kind: "lane", laneId: "lane1", number: 1, state: "opened" }),
      act("lane1", { kind: "message", text: "Write the docs." }),
      act("lane1", { kind: "routed", turnId: "t9", projectTurn: 1, ...route, lane: 1 }),
      draft("t9", 1, "answer", "The docs", "lane1"),
    );
    expect(exchange(m, "lane1").draft).toMatchObject({ turnId: "t9", text: "The docs" });
    expect(m.conversations.main).toEqual([]);
    const messageSeq = exchange(m, "lane1").seq!;
    m = reduce(m, { type: "server", message: { type: "activity", seq: messageSeq, at, conversation: "lane1", kind: "message", text: "Write the docs." } });
    expect(exchange(m, "lane1")).toMatchObject({ draft: null, steps: [], answers: [] });
  });

  it("does not count a draft that arrives for a finished exchange as work", () => {
    const done = run(working(), act("main", { kind: "answer", turnId: "t1", text: "Done." }), act("main", { kind: "finished", turnId: "t1", status: "completed", reason: null }));
    expect(exchange(done).state).toBe("done");
    expect(orbState(exchange(run(done, draft("t1", 1, "answer", "late"))), [])).toBe("done");
    expect(exchange(run(done, draft("t1", 1, "answer", "late"))).draft).toBeNull();
  });

  it("ignores late drafts after narration settles, shorter pieces, and unknown finished turns", () => {
    const base = run(working(), draft("t1", 2, "narration", "Checking the configuration."));
    expect(exchange(run(base, draft("t1", 2, "narration", "Checking"))).draft?.text).toBe("Checking the configuration.");
    const settled = run(base, act("main", { kind: "step", turnId: "t1", text: "Checking the configuration." }));
    expect(exchange(run(settled, draft("t1", 1, "answer", "Old attempt"))).draft).toBeNull();
    expect(exchange(run(settled, draft("t1", 2, "narration", "Late callback"))).draft).toBeNull();
    expect(exchange(run(settled, draft("t1", 3, "answer", "New answer"))).draft?.text).toBe("New answer");
    const done = run(settled, act("main", {kind:"finished",turnId:"t1",status:"completed",reason:null}));
    expect(run(done, draft("unknown",1,"answer","Late")).conversations.main).toHaveLength(1);
  });

  it("does not advance the replay cursor to the state sent before replay", () => {
    const model = working();
    const state = { type:"state", seq:model.seq+100, ready:true, setup:[], access:{scope:"folders",folders:[],approvals:"ask"}, busy:true, lanes:[], queue:[], approvals:[] } as const;
    expect(run(model, state as unknown as ServerMessage).seq).toBe(model.seq);
  });

  it("places a handed-off turn in its lane before its first draft, with the exact task", () => {
    const moved = run(working(), act("main",{kind:"handed_off",turnId:"t1",lane:2,laneId:"lane2",...route}), draft("t1",1,"answer","In the lane","lane2"));
    expect(exchange(moved,"lane2")).toMatchObject({route,turns:["t1"],open:["t1"],draft:{text:"In the lane"}});
    expect(exchange(moved).state).toBe("done");
    expect(exchange(moved,"lane2").message).toBe(exchange(moved).message);
  });

  it("restores ordered narration and tool previews and ignores activity already in the snapshot", () => {
    const page = item({throughSeq:500,activities:[
      {seq:12,at,conversation:"main",kind:"step",turnId:"old",text:"Reading first."},
      {seq:13,at,conversation:"main",kind:"tool_started",turnId:"old",task:"g2/t3",handle:"e1",line:"read a.ts",call:readCall},
      {seq:14,at,conversation:"main",kind:"tool_finished",turnId:"old",task:"g2/t3",handle:"e1",status:"ok",result:{...result,preview:"File text"}},
    ],parts:[{...item({}).parts[0]!,turnId:"old"}]});
    const model = reduce(emptyModel(), {type:"history",conversation:"main",items:[page]});
    expect(model.conversations.main![0]!.steps).toEqual([{kind:"step",text:"Reading first."},{kind:"tool",task:"g2/t3",handle:"e1",turnId:"old",call:readCall,status:"ok",result:{...result,preview:"File text"},at}]);
    const replay = run(model, {type:"activity",seq:10,at,conversation:"main",kind:"message",text:page.message}, {type:"activity",seq:15,at,conversation:"main",kind:"answer",turnId:"old",text:"Duplicate answer"});
    expect(replay.conversations.main).toEqual(model.conversations.main);
  });

  it("keeps the answer written before a stop, in the place its draft had, and marks the question stopped", () => {
    const m = run(working(), draft("t1", 2, "answer", "The refresh path"), act("main", { kind: "finished", turnId: "t1", status: "interrupted", reason: "cancelled", partial: "The refresh path drops" }));
    expect(exchange(m)).toMatchObject({ draft: null, answers: ["The refresh path drops"], state: "stopped", note: "Stopped." });
    const plain = run(working(), act("main", { kind: "finished", turnId: "t1", status: "interrupted", reason: "cancelled" }));
    expect(exchange(plain).answers).toEqual([]);
  });

  it("keeps thinking beside the reply's draft, and a step that only thought leaves the answer being written", () => {
    let m = run(working(), draft("t1", 1, "thinking", "Weighing"), draft("t1", 1, "answer", "The refresh"));
    expect(exchange(m)).toMatchObject({ thinking: { kind: "thinking", text: "Weighing" }, draft: { kind: "answer", text: "The refresh" } });
    expect(orbState({ ...exchange(working()), thinking: exchange(m).thinking }, [])).toBe("working");
    m = run(m, act("main", { kind: "step", turnId: "t1", text: "", thinking: "Weighing it all.", thinkingTruncated: true }));
    expect(exchange(m)).toMatchObject({ thinking: null, draft: { text: "The refresh" } });
    // The step's sequence number fetches all of a cut-off thought.
    expect(exchange(m).steps).toEqual([{ kind: "thinking", text: "Weighing it all.", truncated: true, seq, ms: 0 }]);
    // A long thought arrives as its end with its full length: a longer one replaces it, an older one does not.
    const long = (text: string, length: number): ServerMessage => ({ type: "draft", conversation: "main", turnId: "t1", call: 2, kind: "thinking", text, length });
    let t = run(m, long("…end of 6000", 6_000), long("…end of 7000", 7_000), long("…end of 6500", 6_500));
    expect(exchange(t).thinking).toMatchObject({ text: "…end of 7000", length: 7_000 });
    t = run(t, draft("t1", 2, "thinking", "short but stale"));
    expect(exchange(t).thinking).toMatchObject({ text: "…end of 7000" });
    // A late thinking draft of the saved request is ignored; the answer still grows.
    m = run(m, draft("t1", 1, "thinking", "Weighing it all. late"), draft("t1", 1, "answer", "The refresh path"));
    expect(exchange(m)).toMatchObject({ thinking: null, draft: { text: "The refresh path" } });
  });
});


describe("attachments on questions", () => {
  const image = { id: "b".repeat(32), name: "shot.png", media_type: "image/png", width: 10, height: 10, bytes: 99 };
  it("keeps a message's images, from the page that sent it, a page that only sees the activity, and history", () => {
    let m = reduce(emptyModel(), { type: "sent", id: "c9", text: "Look", to: "main", at, attachments: [image] });
    m = run(m, act("main", { kind: "message", text: "Look", attachments: [image] }));
    expect(m.conversations.main![0]).toMatchObject({ sendId: "c9", attachments: [image] });
    expect(run(emptyModel(), act("main", { kind: "message", text: "Look", attachments: [image] })).conversations.main![0]!.attachments).toEqual([image]);
    const loaded = reduce(emptyModel(), { type: "history", conversation: "main", items: [item({ attachments: [image] })] });
    expect(loaded.conversations.main![0]!.attachments).toEqual([image]);
  });
});

describe("an earlier question and a new message", () => {
  const fresh = () => {
    let m = run(emptyModel(), act("main", { kind: "message", text: "First" }), act("main", { kind: "finished", turnId: "t1", status: "completed", reason: null }), act("main", { kind: "message", text: "Second" }));
    m = reduce(m, { type: "sent", id: "c9", text: "Third, written while the first is shown", to: "main", at });
    return m.conversations.main!;
  };

  it("is appended after the last question however the canvas is placed, and the canvas follows it once the choice is cleared", () => {
    const list = fresh();
    expect(list.map((e) => e.message)).toEqual(["First", "Second", "Third, written while the first is shown"]);
    // An earlier question stays on the canvas while it is chosen, and the newest while nothing is.
    expect(viewedExchange(list, list[0]!.key)?.message).toBe("First");
    expect(viewedExchange(list, null)?.message).toBe("Third, written while the first is shown");
    // A choice that no longer exists, or a message sent to a new lane, wins as before.
    expect(viewedExchange(list, "gone")?.message).toBe("Third, written while the first is shown");
    expect(viewedExchange(list, list[0]!.key, list[1]!)?.message).toBe("Second");
    expect(viewedExchange([], null)).toBeNull();
  });
});

describe("when a question was asked", () => {
  it("reads as the time of day, and as nothing for a time it cannot read", () => {
    expect(asked("2026-10-05T19:35:00Z", "en-US", "UTC")).toBe("7:35 PM");
    expect(asked("2026-10-04T08:05:00Z", "en-US", "UTC")).toBe("8:05 AM");
    expect(asked("not a time")).toBe("");
  });

  it("groups by day: Today, Yesterday, then the date", () => {
    const now = new Date(2026, 9, 6, 12, 0);
    const at = (y: number, m: number, d: number) => new Date(y, m, d, 9, 30).toISOString();
    expect(dayLabel(at(2026, 9, 6), now, "en-GB")).toBe("Today");
    expect(dayLabel(at(2026, 9, 5), now, "en-GB")).toBe("Yesterday");
    expect(dayLabel(at(2026, 9, 4), now, "en-GB")).toBe("4 October");
    expect(dayLabel(at(2025, 11, 31), now, "en-GB")).toBe("31 December 2025");
    expect(dayLabel("not a time", now)).toBe("");
  });
});
