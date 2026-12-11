import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type DeciderClient, type DecisionRequest, type DecisionResponse, type EventPayloads, userText } from "@socrates/contracts";
import { HashEmbedder } from "@socrates/providers";
import { Retrieval } from "@socrates/retrieval";
import { LedgerStore } from "@socrates/store";
import { describe, expect, it } from "vitest";
import { continueTask, general } from "../../router/test/helpers";
import { JOTS_PER_TURN, JOT_MAX_CHARS, MID_WORK_JOTS, MemoryGate, USER_AT, USER_QUESTION, clearJots, jotMidWork, memoryStepSkill, pendingJots, userMemorySkill, WORK_MEMORY_INDEX_MAX_TOKENS, WORK_QUESTION, WorkMemoryFiles, WORK_AT, workMemoryBlock, workMemoryScope, workMemorySkill, workState } from "../src";
import { call, contextParts, final, tempDir, world } from "./helpers";

/**
 * Work memory, kept by Socrates (agent-harness.md, "Work memory"; plan in
 * docs/goal-task-memory-plan.md): each goal's and each task's index and
 * topics, in the ledger and Socrates' data folder, never in the user's
 * folders.
 */

/** A decider that answers the work question (and the question about the user) from a script and remembers what it was asked. */
function workDecider(work: () => number | Promise<number>, user = 0) {
  const asked: DecisionRequest[] = [];
  const decider: DeciderClient = {
    id: "fake:decider",
    async decide(request: DecisionRequest): Promise<DecisionResponse> {
      asked.push(request);
      const probability = "work" in request.questions ? await work() : 0;
      return { model: "fake", probabilities: Object.fromEntries(Object.keys(request.questions).map((q) => [q, q === "work" ? probability : q === "user" ? user : 0])), usage: { inputTokens: 1, outputTokens: 1, costUsd: null }, id: null };
    },
  };
  return { decider, asked };
}

const LEGACY = "---\nsocrates_doc: project_memory\nschema_version: 1\n---\n\n# Project Memory\n";
const INDEX = "- Change the store schema → topic store-schema · turns 4, 9\n- Fix a flaky test → topic flaky-tests · turn 12";

function steps(store: LedgerStore, turnId?: string) {
  return store.listEvents({ type: "work_memory_step" }).filter((e) => !turnId || e.turn_id === turnId).map((e) => (e.payload as EventPayloads["work_memory_step"]).outcome);
}

/** Write a goal's (taskId null) or a task's notes straight into the ledger, as a step would. */
function seed(store: LedgerStore, goalId: string, taskId: string | null, entries: { name: string | null; text: string }[], turnId: string | null = null) {
  for (const e of entries) store.recordWorkMemoryWrite({ goal_id: goalId, task_id: taskId, turn_id: turnId }, { level: taskId ? "task" : "goal", goal_id: goalId, task_id: taskId, target: e.name === null ? "index" : "topic", name: e.name, text: e.text });
}

const scopeOf = (store: LedgerStore, goalId: string, taskId: string | null) => workMemoryScope(store.requireGoal(goalId), taskId ? store.requireTask(taskId) : null);

describe("the task's and goal's indexes", () => {
  it("are shown as WORK_MEMORY from Socrates' own record, never from a file in the repository", async () => {
    // The live v0.1.20 keeps its own project memory at this path; v2 must neither show nor change it.
    const w = await world({ files: { ".socrates/MEMORY.md": LEGACY } });
    seed(w.store, w.goalId, w.taskId, [{ name: "store-schema", text: "Store schema\nSteps\n1. Bump the version." }, { name: null, text: "- Change the store schema → topic store-schema · turns 4, 9" }]);
    seed(w.store, w.goalId, null, [{ name: "flaky-tests", text: "Flaky tests\nSteps\n1. Rerun alone." }, { name: null, text: "- Fix a flaky test → topic flaky-tests · turn 12" }]);
    const { socrates, model } = w.socrates([continueTask(), continueTask()], [final(), final()]);
    await socrates.handle("Change the schema.");
    const first = contextParts(model.requests[0]!)[0]!.text;
    const t = w.store.requireTask(w.taskId).number;
    expect(first).toContain("# WORK_MEMORY");
    expect(first).toContain(`# THIS_TASK (t${t})`);
    expect(first).toContain(`topic_ref: topic:t${t}/store-schema`);
    expect(first).toContain("# THIS_GOAL");
    expect(first).toContain("topic_ref: topic:goal/flaky-tests");
    // The task's own lines come first.
    expect(first.indexOf("THIS_TASK")).toBeLessThan(first.indexOf("THIS_GOAL"));
    expect(first).not.toContain("socrates_doc");
    expect(first.indexOf("# WORK_MEMORY")).toBeLessThan(first.indexOf("# GOAL"));
    expect(readFileSync(path.join(w.root, ".socrates/MEMORY.md"), "utf8")).toBe(LEGACY);

    // A new index is shown from the next turn.
    seed(w.store, w.goalId, null, [{ name: "release", text: "Release\n1. Tag." }, { name: null, text: "- Release → topic release · turn 20" }]);
    await socrates.handle("Release it.");
    expect(contextParts(model.requests.at(-1)!)[0]!.text).toContain("topic_ref: topic:goal/release");
  });

  it("belong to one goal and one task: another goal on the same folder, and another task, see none of them", () => {
    const store = LedgerStore.open({ path: ":memory:" });
    const workspace = store.createWorkspace("work", tempDir());
    const a = store.createGoal({ title: "Socrates development", workspaceId: workspace.id });
    const b = store.createGoal({ title: "Career profile", workspaceId: workspace.id });
    const a1 = store.createTask(a.id, { title: "Routing review" });
    const a2 = store.createTask(a.id, { title: "Memory split" });
    seed(store, a.id, a1.id, [{ name: "router", text: "x" }, { name: null, text: "- Router → topic router · turn 1" }]);
    expect(workMemoryBlock(store, scopeOf(store, a.id, a1.id), null)).toContain("topic:t1/router");
    expect(workMemoryBlock(store, scopeOf(store, a.id, a2.id), null)).toBeNull();
    expect(workMemoryBlock(store, scopeOf(store, b.id, null), null)).toBeNull();
    seed(store, a.id, null, [{ name: "release", text: "y" }, { name: null, text: "- Release → topic release · turn 2" }]);
    expect(workMemoryBlock(store, scopeOf(store, a.id, a2.id), null)).toContain("topic:goal/release");
    expect(workMemoryBlock(store, scopeOf(store, b.id, null), null)).toBeNull();
    store.close();
  });

  it("are left out without a scope, when empty or when memories are not used, and are held to their budget", () => {
    const store = LedgerStore.open({ path: ":memory:" });
    const goal = store.createGoal({ title: "g" });
    const task = store.createTask(goal.id, { title: "t" });
    const scope = scopeOf(store, goal.id, task.id);
    expect(workMemoryBlock(store, null, null)).toBeNull();
    expect(workMemoryBlock(store, scope, null)).toBeNull();
    seed(store, goal.id, null, [{ name: "store-schema", text: "x" }, { name: "flaky-tests", text: "y" }, { name: null, text: INDEX }]);
    expect(workMemoryBlock(store, scope, { save: true, use: false })).toBeNull();
    expect(workMemoryBlock(store, scope, { save: true, use: true })).toContain("Fix a flaky test");

    const lines = (word: string) => Array.from({ length: 200 }, (_, i) => `- ${word} number ${i} with some words to cost tokens → topic t${i} · turns ${i}`).join("\n");
    seed(store, goal.id, null, [{ name: null, text: lines("Goal") }]);
    seed(store, goal.id, task.id, [{ name: null, text: lines("Task") }]);
    const block = workMemoryBlock(store, scope, null)!;
    expect(block).toContain("Task number 0 ");
    expect(block).not.toContain("Task number 199 ");
    // The task's lines take their share, the goal's still show.
    expect(block).toContain("Goal number 0 ");
    expect(block.match(/older lines not shown: this index is over its share/g)).toHaveLength(2);
    expect(WORK_MEMORY_INDEX_MAX_TOKENS).toBe(1_500);
    store.close();
  });

  it("is one memory for every day in General, with no task memory", () => {
    const store = LedgerStore.open({ path: ":memory:" });
    const goal = store.createGoal({ title: "General conversation", general: true });
    const day = store.createTask(goal.id, { title: "General · Fri 9 Oct", general: true });
    expect(workMemoryScope(goal, day)).toMatchObject({ goalId: goal.id, taskId: null, general: true });
    seed(store, goal.id, null, [{ name: "devices", text: "Laptop" }, { name: null, text: "- Laptop setup → topic devices · turn 1" }]);
    const block = workMemoryBlock(store, workMemoryScope(goal, day), null)!;
    expect(block).toContain("# GENERAL");
    expect(block).not.toContain("THIS_TASK");
    store.close();
  });
});

describe("which turns are asked about", () => {
  const ev = (tool: string, input: unknown, status: "ok" | "error" = "ok", result: unknown = null) => ({ taskId: "t", number: 1, handle: "e1", callId: "c", tool, turnId: "x", input, status, result: result === null ? null : { result } as never, createdAt: "" });

  it("are every finished turn; the decider reads its calls as lines", () => {
    expect(WORK_AT).toBe(0.4);
    const calls = [ev("read", { path: "src/schema.ts" }), ev("edit", { path: "src/schema.ts" }), ev("terminal", { command: "pnpm test" }, "error")];
    const state = workState({ request: "Add a column to the store.", calls, answer: "Done." });
    expect(state).toContain("Add a column to the store.");
    expect(state).toContain("# FINAL_ANSWER");
    expect(state).toContain("Done.");
    expect(state).toContain("TOOL CALL [e1]");
    expect(state).toContain("call_status: error");
    expect(WORK_QUESTION.instructions).toContain("repeatable procedure");
    expect(WORK_QUESTION.instructions).toContain("a new decision the user made or confirmed");
    expect(WORK_QUESTION.instructions).toContain("a fact or preference about the user themselves");
    // A conversation without tools reads as the request and the answer.
    expect(workState({ request: "Lock it: one page.", calls: [], answer: "Agreed." })).toContain("shown_calls: 0");
  });
});

const work = [
  { toolCalls: [call("edit", { path: "src/a.ts", old_text: "", new_text: "export const a = 1;\n" })] },
  final({ full_answer: "Added a; the checks pass." }),
];
const memory = [
  { toolCalls: [call("work_memory", { action: "write_topic", level: "task", topic: "new-module", text: "New module\nSteps\n1. Add the file.\nEvidence: turns 2" })] },
  { toolCalls: [call("work_memory", { action: "write_index", level: "task", text: "- Add a module → topic new-module · turn 2" })] },
  { text: "Wrote new-module." },
];
const policy = (root: string) => ({ folders: [root], approvals: "ask" as const, protected: [] });

describe("recording what a turn established", () => {

  it("writes the task's notes after the answer is saved, in Socrates' data folder, without asking", async () => {
    const w = await world();
    const dir = path.join(tempDir(), "memory");
    const { decider, asked } = workDecider(() => 0.9);
    const { socrates, model } = w.socrates([continueTask()], [...work, ...memory], { gate: () => new MemoryGate({ decider }), memory: () => ({ save: true, use: true }), access: () => policy(w.root), memoryDir: dir });
    const result = await socrates.handle("Add the module a.");
    expect(result.kind === "answered" && result.text).toBe("Added a; the checks pass.");
    const turn = w.store.turnsForTask(w.taskId).at(-1)!;
    expect(turn.status).toBe("completed");
    await socrates.workMemoryIdle();

    // The decider read the request, the calls and the answer.
    expect(Object.keys(asked.at(-1)!.questions)).toEqual(["work", "user"]);
    expect(asked.at(-1)!.state).toContain("edit src/a.ts");
    // The step continues the turn's conversation with the guide, and has only its two tools.
    const step = model.requests[2]!;
    const guide = step.messages.at(-1)!;
    expect(guide.role === "user" ? userText(guide.content) : "").toContain(`this turn is turn ${turn.projectTurn}`);
    expect(step.tools?.map((t) => t.name)).toEqual(["work_memory", "user_memory", "context_retrieve"]);
    expect(step.messages.at(-2)!.role).toBe("assistant");

    expect(w.store.workMemoryIndex(w.goalId, w.taskId)!.text).toBe("- Add a module → topic new-module · turn 2");
    expect(w.store.workTopic(w.goalId, w.taskId, "new-module")!.text).toContain("1. Add the file.");
    expect(w.store.workMemoryIndex(w.goalId, null)).toBeNull();
    const goal = w.store.requireGoal(w.goalId);
    const task = w.store.requireTask(w.taskId);
    const folder = path.join(dir, "goals", `g${goal.number}-project-work`, "tasks", `t${task.number}-fix-the-server`);
    expect(readFileSync(path.join(folder, "MEMORY.md"), "utf8")).toBe("- Add a module → topic new-module · turn 2\n");
    expect(readFileSync(path.join(folder, "topics", "new-module.md"), "utf8")).toContain("Evidence: turns 2");
    // Nothing in the repository; only the project's own edit asked.
    expect(existsSync(path.join(w.root, ".socrates"))).toBe(false);
    expect(w.approvals.map((a) => a.detail)).toEqual(["Create src/a.ts"]);
    expect(steps(w.store, turn.id)).toEqual(["pending", "written"]);
  });

  it("is queued in a goal without a folder too", async () => {
    const w = await world({ workspace: false });
    const { decider } = workDecider(() => 0.9);
    const { socrates } = w.socrates([continueTask()], [{ toolCalls: [call("terminal", { command: "echo checked" })] }, final(), ...memory], { gate: () => new MemoryGate({ decider }), memory: () => ({ save: true, use: true }), access: () => policy(w.root) });
    await socrates.handle("Check it.");
    await socrates.workMemoryIdle();
    expect(w.store.requireGoal(w.goalId).workspaceId).toBeNull();
    expect(steps(w.store)).toEqual(["pending", "written"]);
    expect(w.store.workMemoryIndex(w.goalId, w.taskId)).not.toBeNull();
  });

  it("moves a lesson up to the goal: written there, then removed from the task once its index lets go", async () => {
    const w = await world();
    const dir = path.join(tempDir(), "memory");
    seed(w.store, w.goalId, w.taskId, [{ name: "new-module", text: "New module\n1. Add the file." }, { name: null, text: "- Add a module → topic new-module · turn 1" }]);
    const { decider } = workDecider(() => 0.9);
    const move = [
      { toolCalls: [call("work_memory", { action: "read" })] },
      { toolCalls: [call("work_memory", { action: "remove_topic", level: "task", topic: "new-module" })] },
      { toolCalls: [call("work_memory", { action: "write_topic", level: "goal", topic: "new-module", text: "New module\n1. Add the file.\n2. Export it." })] },
      { toolCalls: [call("work_memory", { action: "write_index", level: "goal", text: "- Add a module → topic new-module · turns 1, 2" })] },
      { toolCalls: [call("work_memory", { action: "write_index", level: "task", text: "" })] },
      { toolCalls: [call("work_memory", { action: "remove_topic", level: "task", topic: "new-module" })] },
      { text: "Moved new-module to the goal." },
    ];
    const { socrates } = w.socrates([continueTask()], [...work, ...move], { gate: () => new MemoryGate({ decider }), memory: () => ({ save: true, use: true }), access: () => policy(w.root), memoryDir: dir });
    await socrates.handle("Add the module a.");
    await socrates.workMemoryIdle();
    const results = w.store.listEvents({ type: "tool_completed" }).slice(-6).map((e) => e.payload as EventPayloads["tool_completed"]);
    expect(JSON.parse(results[0]!.content)).toMatchObject({ task: { topics: ["new-module"] }, goal: { topics: [] } });
    // Refused while the task's index still names it.
    expect(results[1]!.error?.code).toBe("topic_in_index");
    expect(results.slice(2).map((r) => r.error ?? null)).toEqual([null, null, null, null]);
    expect(w.store.workTopic(w.goalId, w.taskId, "new-module")).toBeNull();
    expect(w.store.workMemoryIndex(w.goalId, w.taskId)).toBeNull();
    expect(w.store.workTopic(w.goalId, null, "new-module")!.text).toContain("2. Export it.");
    const goal = path.join(dir, "goals", `g${w.store.requireGoal(w.goalId).number}-project-work`);
    expect(readFileSync(path.join(goal, "topics", "new-module.md"), "utf8")).toContain("2. Export it.");
    // The task's folder held only that note, so it is gone.
    expect(existsSync(path.join(goal, "tasks"))).toBe(false);
  });

  it("writes General's notes at the goal only, in one folder for every day", async () => {
    const w = await world();
    const dir = path.join(tempDir(), "memory");
    const { decider } = workDecider(() => 0.9);
    const notes = [
      { toolCalls: [call("work_memory", { action: "write_topic", level: "task", topic: "devices", text: "Laptop" })] },
      { toolCalls: [call("work_memory", { action: "write_topic", level: "goal", topic: "devices", text: "Laptop setup\n1. Use the dock." })] },
      { toolCalls: [call("work_memory", { action: "write_index", level: "goal", text: "- Laptop setup → topic devices · turn 2" })] },
      { text: "Wrote devices." },
    ];
    const { socrates, model } = w.socrates([general()], [{ toolCalls: [call("terminal", { command: "echo docked" })] }, final(), ...notes], { gate: () => new MemoryGate({ decider }), memory: () => ({ save: true, use: true }), access: () => policy(w.root), memoryDir: dir });
    await socrates.handle("Check my laptop dock.");
    await socrates.workMemoryIdle();
    const guide = model.requests[2]!.messages.at(-1)!;
    expect(guide.role === "user" ? userText(guide.content) : "").toContain("General conversation: it keeps one memory for every day");
    const codes = w.store.listEvents({ type: "tool_completed" }).slice(-3).map((e) => (e.payload as EventPayloads["tool_completed"]).error?.code ?? null);
    expect(codes).toEqual(["no_task_memory", null, null]);
    expect(readFileSync(path.join(dir, "goals", "general", "topics", "devices.md"), "utf8")).toContain("Use the dock.");
    expect(readdirSync(path.join(dir, "goals", "general")).sort()).toEqual(["MEMORY.md", "topics"]);
  });

  it("does not hold the chat: the next message runs while the step is still waiting", async () => {
    const w = await world();
    let release!: (p: number) => void;
    let calls = 0;
    // The first turn's question waits; the second turn, a plain answer, is asked too and answered no.
    const { decider } = workDecider(() => calls++ === 0 ? new Promise<number>((done) => { release = done; }) : 0);
    const { socrates } = w.socrates([continueTask(), continueTask()], [...work, final({ full_answer: "Second answer." }), { text: "Nothing to record." }], { gate: () => new MemoryGate({ decider, timeoutMs: 60_000 }), memory: () => ({ save: true, use: true }) });
    await socrates.handle("Add the module a.");
    const second = await socrates.handle("And now?");
    expect(second.kind === "answered" && second.text).toBe("Second answer.");
    const first = w.store.turnsForTask(w.taskId).at(-2)!;
    expect(steps(w.store, first.id)).toEqual(["pending"]);
    release(0.9);
    await socrates.workMemoryIdle();
    expect(steps(w.store, first.id)).toEqual(["pending", "nothing"]);
  });

  it("refuses anything but its notes in the step, and work_memory anywhere else", async () => {
    const w = await world();
    const { decider } = workDecider(() => 0.9);
    const sneaky = [{ toolCalls: [call("edit", { path: "src/evil.ts", old_text: "", new_text: "x\n" }), call("terminal", { command: "touch evil" })] }, { text: "Done." }];
    const { socrates } = w.socrates([continueTask()], [...work, ...sneaky], { gate: () => new MemoryGate({ decider }), memory: () => ({ save: true, use: true }) });
    await socrates.handle("Add the module a.");
    await socrates.workMemoryIdle();
    expect(existsSync(path.join(w.root, "src/evil.ts"))).toBe(false);
    expect(existsSync(path.join(w.root, "evil"))).toBe(false);
    const refused = w.store.listEvents({ type: "tool_completed" }).slice(-2).map((e) => (e.payload as EventPayloads["tool_completed"]).error?.code);
    expect(refused).toEqual(["unknown_tool", "unknown_tool"]);

    // In an ordinary turn the tool does not exist.
    const { socrates: plain } = w.socrates([continueTask()], [{ toolCalls: [call("work_memory", { action: "read" })] }, final()]);
    await plain.handle("Read your notes.");
    expect((w.store.listEvents({ type: "tool_completed" }).at(-1)!.payload as EventPayloads["tool_completed"]).error?.code).toBe("unknown_tool");
  });

  it("checks names, sizes and the index's topics", async () => {
    const w = await world();
    const { decider } = workDecider(() => 0.9);
    const bad = [
      { toolCalls: [
        call("work_memory", { action: "write_topic", level: "task", topic: "Bad Name", text: "x" }),
        call("work_memory", { action: "write_topic", level: "task", topic: "long", text: "x".repeat(3_001) }),
        call("work_memory", { action: "write_index", level: "goal", text: "- Missing → topic nowhere · turn 1" }),
        call("work_memory", { action: "write_index", level: "task", text: Array.from({ length: 61 }, (_, i) => `- line ${i}`).join("\n") }),
        call("work_memory", { action: "read", topic: "nowhere" }),
      ] },
      { text: "Nothing to record." },
    ];
    const { socrates } = w.socrates([continueTask()], [...work, ...bad], { gate: () => new MemoryGate({ decider }), memory: () => ({ save: true, use: true }) });
    await socrates.handle("Add the module a.");
    await socrates.workMemoryIdle();
    const codes = w.store.listEvents({ type: "tool_completed" }).slice(-5).map((e) => (e.payload as EventPayloads["tool_completed"]).error?.code);
    expect(codes).toEqual(["invalid_topic", "topic_too_long", "topic_not_found", "index_too_long", "topic_not_found"]);
    expect(steps(w.store)).toEqual(["pending", "nothing"]);
  });

  it("asks after a turn without changes too, writes nothing when the decider says no or saving is off, and is skipped when Socrates stops", async () => {
    for (const setup of [
      { work: 0.1, steps: work, memory: { save: true, use: true }, expected: ["pending", "not_worth"], writer: false },
      { work: 0.39, steps: [final({ full_answer: "Hello!" })], memory: { save: true, use: true }, expected: ["pending", "not_worth"], writer: false },
      { work: 0.9, steps: [{ toolCalls: [call("read", { path: "nothing" })] }, final()], memory: { save: true, use: true }, expected: ["pending", "written"], writer: true },
      { work: 0.9, steps: work, memory: { save: false, use: true }, expected: [], writer: false },
    ]) {
      const w = await world();
      const { decider } = workDecider(() => setup.work);
      const { socrates, model } = w.socrates([continueTask()], [...setup.steps, ...memory], { gate: () => new MemoryGate({ decider }), memory: () => setup.memory });
      await socrates.handle("Add the module a.");
      await socrates.workMemoryIdle();
      expect(model.requests).toHaveLength(setup.steps.length + (setup.writer ? memory.length : 0));
      expect(steps(w.store)).toEqual(setup.expected);
    }

    const w = await world();
    const { decider } = workDecider(() => new Promise<number>(() => {}));
    const { socrates } = w.socrates([continueTask()], work, { gate: () => new MemoryGate({ decider, timeoutMs: 60_000 }), memory: () => ({ save: true, use: true }) });
    await socrates.handle("Add the module a.");
    await socrates.close();
    expect(steps(w.store)).toEqual(["pending", "skipped"]);
  });

  it("runs after a turn its limit ended, whatever the decider reads, told that the work was cut short; never after a turn the user stopped", async () => {
    // One step allowed: an edit, then the forced wrap-up. The decider reads the unfinished turn as nothing worth keeping.
    for (const setup of [
      { gate: true, reply: memory, memory: { save: true, use: true }, expected: ["pending", "written"] },
      { gate: false, reply: memory, memory: { save: true, use: true }, expected: ["pending", "written"] },
      { gate: true, reply: [{ text: "Nothing to record." }], memory: { save: true, use: true }, expected: ["pending", "nothing"] },
      { gate: true, reply: memory, memory: { save: false, use: true }, expected: [] },
    ]) {
      const w = await world();
      const { decider } = workDecider(() => 0.05);
      const { socrates, model } = w.socrates([continueTask()], [work[0]!, final({ full_answer: "Stopped at the step limit: a exists, the checks have not run." }), ...setup.reply], { ...(setup.gate ? { gate: () => new MemoryGate({ decider }) } : {}), memory: () => setup.memory, limits: { maxSteps: 1 } });
      const result = await socrates.handle("Add the module a.");
      if (result.kind !== "answered") throw new Error("expected an answer");
      expect(w.store.listEvents({ type: "turn_completed" }).at(-1)!.payload).toMatchObject({ stop: "steps" });
      await socrates.workMemoryIdle();
      expect(steps(w.store)).toEqual(setup.expected);
      if (!setup.expected.length) continue;
      const guide = userText(model.requests[2]!.messages.at(-1)!.content as never);
      expect(guide).toContain("This turn was cut short by its step limit, before the work was finished. Keep only what the work had already proved by then");
      expect(guide).toContain("Never the unfinished part as if it were done");
      expect(w.store.listEvents({ type: "work_memory_step" }).at(-1)!.payload).toMatchObject({ cut: "steps" });
    }
    // A finished turn's guide says nothing of a limit.
    expect(memoryStepSkill({ turnNumber: 2, general: false, remembered: [], savedThisTurn: [] })).not.toContain("cut short");
    expect(memoryStepSkill({ turnNumber: 2, general: false, remembered: [], savedThisTurn: [], cut: "time" })).toContain("cut short by its time limit");

    // Stopped by the user: no step, as before.
    const w = await world();
    const stop = new AbortController();
    const { decider } = workDecider(() => 0.9);
    const { socrates } = w.socrates([continueTask()], [work[0]!, () => { stop.abort(); return final(); }, ...memory], { gate: () => new MemoryGate({ decider }), memory: () => ({ save: true, use: true }) });
    await socrates.handle("Add the module a.", { signal: stop.signal });
    await socrates.workMemoryIdle();
    expect(steps(w.store)).toEqual([]);
  });

  it("skips a decider result after saving is disabled and cancels pending decisions immediately", async () => {
    for (const cancel of [false, true]) {
      const w = await world();
      let save = true;
      let release!: (p: number) => void;
      const { decider } = workDecider(() => new Promise<number>((resolve) => { release = resolve; }));
      const { socrates, model } = w.socrates([continueTask()], [...work, ...memory], { gate: () => new MemoryGate({ decider, timeoutMs: 60_000 }), memory: () => ({ save, use: true }) });
      await socrates.handle("Add a module");
      save = false;
      if (cancel) socrates.cancelWorkMemory(); else release(0.9);
      await socrates.workMemoryIdle();
      expect(model.requests).toHaveLength(2);
      expect(w.store.listWorkTopics()).toEqual([]);
      expect(steps(w.store)).toEqual(["pending", "skipped"]);
    }
  });

  it("checks saving at the write boundary and preserves earlier writes when disabled mid-step", async () => {
    const w = await world();
    let save = true;
    const { decider } = workDecider(() => 0.9);
    const { socrates } = w.socrates([continueTask()], [...work, memory[0]!, () => {
      save = false;
      return { toolCalls: [call("work_memory", { action: "write_topic", level: "task", topic: "new-module", text: "Should not replace the good note" })] };
    }], { gate: () => new MemoryGate({ decider }), memory: () => ({ save, use: true }) });
    await socrates.handle("Add a module");
    await socrates.workMemoryIdle();
    expect(w.store.listWorkTopics()).toHaveLength(1);
    expect(w.store.listWorkTopics()[0]!.text).toContain("New module");
    expect(steps(w.store)).toEqual(["pending", "skipped"]);
    expect(w.store.listEvents({ type: "work_memory_written" })).toHaveLength(1);
  });

  it("indexes background writes after the foreground sync, including writes before a later failure", async () => {
    const w = await world();
    const retrieval = await Retrieval.open({ store: w.store, embedder: new HashEmbedder({ concepts: [["automobile", "car"], ["repair", "maintenance"]] }), uri: tempDir(), workspaceFiles: false });
    try {
      await retrieval.idle();
      let release!: (p: number) => void;
      const { decider } = workDecider(() => new Promise<number>((resolve) => { release = resolve; }));
      const { socrates } = w.socrates([continueTask()], [...work,
        { toolCalls: [call("work_memory", { action: "write_topic", level: "task", topic: "transport", text: "automobile repair" })] },
        () => { throw new Error("provider failed after the durable write"); },
      ], { gate: () => new MemoryGate({ decider, timeoutMs: 60_000 }), memory: () => ({ save: true, use: true }), semantic: retrieval });
      await socrates.handle("Add a module"); await retrieval.idle();
      expect(await retrieval.search("car maintenance", { kinds: ["work_topic"], limit: 20 })).toEqual([]);
      release(0.9); await socrates.workMemoryIdle(); await retrieval.idle();
      expect(steps(w.store)).toEqual(["pending", "failed"]);
      expect((await retrieval.search("car maintenance", { kinds: ["work_topic"], limit: 20 })).map((h) => h.sourceId)).toContain(`${w.goalId}/${w.taskId}/transport`);
    } finally { await retrieval.close(); }
  });

  it("does not record again what the answer saved as user memory, and marks what the user undid", async () => {
    const w = await world();
    let release!: (p: number) => void;
    const { decider } = workDecider(() => new Promise<number>((done) => { release = done; }));
    const lock = { text: "Resume stays one page and leads with the Socrates project.", kind: "knowledge" as const, scope: "goal" as const };
    const undo = { text: "Drop the Bosch internship from the resume.", kind: "knowledge" as const, scope: "goal" as const };
    const { socrates, model } = w.socrates([continueTask()], [final({ full_answer: "Locked.", memory: { save: [lock, undo], forget: [] } }), { text: "Nothing to record." }], { gate: () => new MemoryGate({ decider, timeoutMs: 60_000 }), memory: () => ({ save: true, use: true }) });
    await socrates.handle("Lock it: one page, Socrates first, drop Bosch.");
    const saved = w.store.listMemories();
    expect(saved.map((m) => m.text)).toEqual(expect.arrayContaining([lock.text, undo.text]));
    // The user clicks Undo on one before the step runs.
    w.store.forgetMemory(saved.find((m) => m.text === undo.text)!.id, "user");
    release(0.9);
    await socrates.workMemoryIdle();
    const guide = model.requests.at(-1)!.messages.at(-1)!;
    const text = guide.role === "user" ? userText(guide.content) : "";
    expect(text).toContain("Already saved this turn as user memory");
    expect(text).toContain(`: ${JSON.stringify(lock.text)}`);
    expect(text).toMatch(/- m\d+ \(undone by the user\): "Drop the Bosch internship/);
    expect(steps(w.store)).toEqual(["pending", "nothing"]);
    // Without saves this turn the guide carries no list.
    expect(workMemorySkill(3)).not.toContain("Already saved");
  });

  it("carries a guide that names the tool, the index's form and the turn", () => {
    const guide = workMemorySkill(41);
    expect(guide).toContain("this turn is turn 41");
    expect(guide).toContain("work_memory");
    expect(guide).toContain("→ topic <name> · turns N, M");
    expect(guide).toContain("about 40 lines");
    expect(guide).toContain("Nothing to record.");
    expect(guide).not.toContain(".socrates");
    expect(guide).toContain("Write at level task first");
    expect(guide).toContain("remove_topic");
    expect(workMemorySkill(41, true)).toContain("write at level goal and name topics by subject");
  });
});

describe("learning about the user after the turn", () => {
  const LEARNED = ["The user builds Socrates, an agent harness, in their Work folder.", "The user wants work to stay read-only, and to be talked to first, before any change.", "The user wants main never touched in this repo."];
  const learn = [
    { toolCalls: [call("user_memory", { save: [
      { kind: "about", scope: "user", text: LEARNED[0] },
      { kind: "preference", scope: "user", text: LEARNED[1] },
      { kind: "preference", scope: "goal", text: LEARNED[2] },
    ] })] },
    { text: "Remembered three things." },
  ];
  const guideOf = (request: { messages: { role: string; content: unknown }[] }) => {
    const last = request.messages.at(-1)!;
    return last.role === "user" ? userText(last.content as never) : "";
  };

  it("is asked with the work question, and files each thing in its level under the turn's answer", async () => {
    expect(USER_AT).toBe(0.35);
    expect(USER_QUESTION.instructions).toContain("the user's own words");
    expect(USER_QUESTION.instructions).toContain("Facts found only in files, tool output");
    const w = await world();
    w.store.saveMemory({ kind: "about", goalId: null, text: "The user's name is Ayush.", by: "user" });
    const elsewhere = w.store.createGoal({ title: "Career profile" });
    w.store.saveMemory({ kind: "preference", goalId: elsewhere.id, text: "British spelling in the resume.", by: "user" });
    const { decider, asked } = workDecider(() => 0.1, 0.6);
    const { socrates, model } = w.socrates([continueTask()], [final({ full_answer: "Read-only, as you asked." }), ...learn], { gate: () => new MemoryGate({ decider }), memory: () => ({ save: true, use: true }) });
    await socrates.handle("this is my own project, socrates. stay read only and talk to me first, and never touch main here");
    await socrates.workMemoryIdle();
    // One request after the turn asks both questions.
    expect(asked.filter((a) => "work" in a.questions).map((a) => Object.keys(a.questions))).toEqual([["work", "user"]]);
    // One step files everything: both tools, and the guide of the three levels.
    const step = model.requests[1]!;
    expect(step.tools?.map((t) => t.name)).toEqual(["work_memory", "user_memory", "context_retrieve"]);
    const text = guideOf(step);
    expect(text.indexOf("<MEMORY_LEVELS>")).toBeLessThan(text.indexOf("<WORK_MEMORY_SKILL>"));
    expect(text.indexOf("<WORK_MEMORY_SKILL>")).toBeLessThan(text.indexOf("<USER_MEMORY_SKILL>"));
    expect(text).toContain("would it still be true in another project?");
    expect(text.match(/Your answer is saved\./g)).toHaveLength(1);
    expect(text).toMatch(/- m1 \(about, everywhere\): "The user's name is Ayush\."/);
    // Another project's rule is not listed here.
    expect(text).not.toContain("British spelling");
    const turn = w.store.turnsForTask(w.taskId).at(-1)!;
    const saved = w.store.listEvents({ type: "memory_saved" }).filter((e) => e.turn_id === turn.id);
    expect(saved.map((e) => (e.payload as EventPayloads["memory_saved"]).text)).toEqual(LEARNED);
    const mine = w.store.listMemories().filter((m) => m.by === "agent");
    expect(mine.map((m) => m.sourceTurnId)).toEqual([turn.id, turn.id, turn.id]);
    // The rule belongs to this project; the rest applies everywhere.
    expect(mine.map((m) => [m.text, m.goalId])).toEqual(expect.arrayContaining([[LEARNED[0], null], [LEARNED[1], null], [LEARNED[2], w.goalId]]));
    expect(w.store.listEvents({ type: "work_memory_step" }).at(-1)!.payload).toMatchObject({ outcome: "written", writes: 0, remembered: 3, readings: { work: 0.1, user: 0.6 } });
  });

  it("shows a project's rule in that project's requests and in no other's", async () => {
    const w = await world();
    const other = w.store.createGoal({ title: "Career profile" });
    w.store.saveMemory({ kind: "preference", goalId: w.goalId, text: "Never touch main in this repo.", by: "user" });
    w.store.saveMemory({ kind: "preference", goalId: other.id, text: "British spelling in the resume.", by: "user" });
    w.store.saveMemory({ kind: "preference", goalId: null, text: "Uses uv, not pip.", by: "user" });
    w.store.saveMemory({ kind: "about", goalId: null, text: "Builds Socrates.", by: "user" });
    seed(w.store, other.id, null, [{ name: "resume", text: "Resume\n1. One page." }, { name: null, text: "- Resume rules → topic resume · turn 3" }]);
    const { socrates, model } = w.socrates([continueTask()], [final()]);
    await socrates.handle("Continue.");
    const first = contextParts(model.requests[0]!)[0]!.text;
    expect(first).toContain("Never touch main in this repo.");
    expect(first).toMatch(/scope: this project only\nkind: preference\ntext:\n[^\n]*\n?[^\n]*Never touch main/);
    expect(first).toMatch(/scope: user, every project\nkind: preference\ntext:\n[^\n]*\n?[^\n]*Uses uv, not pip/);
    expect(first).toMatch(/scope: user, every project\nkind: about\ntext:\n[^\n]*\n?[^\n]*Builds Socrates/);
    expect(first).not.toContain("British spelling");
    expect(first).not.toContain("topic:goal/resume");
    // The other project sees its own rule and notes, the shared levels, and nothing of this one.
    expect(w.store.profileMemories(other.id).map((m) => m.text).sort()).toEqual(["British spelling in the resume.", "Builds Socrates.", "Uses uv, not pip."]);
    expect(workMemoryBlock(w.store, scopeOf(w.store, other.id, null), null)).toContain("topic:goal/resume");
  });

  it("runs on either yes and on neither no", async () => {
    for (const [workP, userP, ran] of [[0.9, 0.1, true], [0.1, 0.9, true], [0.1, 0.2, false]] as const) {
      const w = await world();
      const { decider } = workDecider(() => workP, userP);
      const { socrates, model } = w.socrates([continueTask()], [...work, { text: "Nothing to record." }], { gate: () => new MemoryGate({ decider }), memory: () => ({ save: true, use: true }) });
      await socrates.handle("Add the module a.");
      await socrates.workMemoryIdle();
      expect(model.requests).toHaveLength(work.length + (ran ? 1 : 0));
      const last = w.store.listEvents({ type: "work_memory_step" }).at(-1)!.payload;
      if (ran) expect(last).toMatchObject({ outcome: "nothing" });
      else expect(last).toMatchObject({ outcome: "not_worth", detail: "The decider said 0.10 for work notes and 0.20 about the user" });
    }
  });

  it("is refused outside the step, keeps an entry once, and treats a project rule in General as everywhere", async () => {
    const w = await world();
    const { decider } = workDecider(() => 0.1, 0.9);
    const again = { kind: "about", scope: "user", text: "The user's name is Ayush." };
    w.store.saveMemory({ kind: "about", goalId: null, text: again.text, by: "user" });
    const { socrates } = w.socrates([continueTask()], [final(), { toolCalls: [call("user_memory", { save: [again] })] }, { text: "Nothing new." }], { gate: () => new MemoryGate({ decider }), memory: () => ({ save: true, use: true }) });
    await socrates.handle("hi, it's Ayush");
    await socrates.workMemoryIdle();
    const kept = w.store.listEvents({ type: "tool_completed" }).at(-1)!.payload as EventPayloads["tool_completed"];
    expect(kept.result).toMatchObject({ results: [{ handle: "m1", note: "Already remembered." }] });
    expect(w.store.listMemories()).toHaveLength(1);
    expect(w.store.listEvents({ type: "work_memory_step" }).at(-1)!.payload).toMatchObject({ outcome: "nothing" });

    const { socrates: plain } = w.socrates([continueTask()], [{ toolCalls: [call("user_memory", { save: [{ kind: "about", scope: "user", text: "x" }] })] }, final()]);
    await plain.handle("Remember x.");
    expect((w.store.listEvents({ type: "tool_completed" }).at(-1)!.payload as EventPayloads["tool_completed"]).error?.code).toBe("unknown_tool");
    expect(w.store.listMemories()).toHaveLength(1);

    const g = await world();
    const { decider: d2 } = workDecider(() => 0.1, 0.9);
    const { socrates: chat, model } = g.socrates([general()], [final(), { toolCalls: [call("user_memory", { save: [{ kind: "preference", scope: "goal", text: "The user wants short answers." }] })] }, { text: "Saved." }], { gate: () => new MemoryGate({ decider: d2 }), memory: () => ({ save: true, use: true }) });
    await chat.handle("keep answers short please");
    await chat.workMemoryIdle();
    expect(guideOf(model.requests.at(-2)!)).toContain("This is the General conversation, which is no project: use scope user.");
    expect(g.store.listMemories().map((m) => [m.text, m.goalId])).toEqual([["The user wants short answers.", null]]);
  });

  it("is told what the user removed, in the turn's request and in the step, until they say it again", async () => {
    const w = await world();
    const other = w.store.createGoal({ title: "Career profile" });
    const uv = w.store.saveMemory({ kind: "preference", goalId: null, text: "Uses uv, never pip.", by: "agent" }).memory;
    const mine = w.store.saveMemory({ kind: "preference", goalId: w.goalId, text: "Tabs in this repo.", by: "agent" }).memory;
    const theirs = w.store.saveMemory({ kind: "preference", goalId: other.id, text: "British spelling in the resume.", by: "agent" }).memory;
    const byAgent = w.store.saveMemory({ kind: "knowledge", goalId: null, text: "Ships on Fridays.", by: "agent" }).memory;
    for (const m of [uv, mine, theirs]) w.store.forgetMemory(m.id, "user");
    w.store.forgetMemory(byAgent.id, "agent");
    // Everywhere and this project, newest removal first; not another project's, nor what the agent forgot.
    expect(w.store.memoriesRemovedByUser(w.goalId).map((m) => m.text)).toEqual(["Tabs in this repo.", "Uses uv, never pip."]);
    expect(w.store.memoriesRemovedByUser(null).map((m) => m.text)).toEqual(["Uses uv, never pip."]);
    const { decider } = workDecider(() => 0.1, 0.9);
    const { socrates, model } = w.socrates([continueTask()], [final(), { text: "Nothing to remember." }], { gate: () => new MemoryGate({ decider }), memory: () => ({ save: true, use: true }) });
    await socrates.handle("How do I install requests?");
    await socrates.workMemoryIdle();
    const first = contextParts(model.requests[0]!)[0]!.text;
    expect(first).toContain("## REMOVED_BY_USER");
    expect(first).toContain('- "Uses uv, never pip."');
    expect(first).not.toContain("British spelling");
    expect(guideOf(model.requests.at(-1)!)).toContain('The user removed these; do not save them again, in any words:\n- "Tabs in this repo."\n- "Uses uv, never pip."');
    // Said again and saved: it is no longer listed as removed.
    w.store.saveMemory({ kind: "preference", goalId: null, text: "Uses uv, never pip.", by: "user" });
    expect(w.store.memoriesRemovedByUser(w.goalId).map((m) => m.text)).toEqual(["Tabs in this repo."]);
  });

  it("lists what is remembered and what the user undid this turn", () => {
    const guide = userMemorySkill([{ handle: "m2", kind: "preference", everywhere: false, text: "Tabs here." }], [{ handle: "m3", text: "Lives in Vienna.", undone: true }]);
    expect(guide).toContain('- m2 (preference, this project): "Tabs here."');
    expect(guide).toContain('do not save them again, in any words:\n- "Lives in Vienna."');
    expect(guide).toContain("Your answer is saved.");
    expect(userMemorySkill([], [], false)).not.toContain("Your answer is saved.");
    expect(userMemorySkill([])).toContain("(nothing yet)");
  });
});

describe("a lesson jotted mid-work", () => {
  const LESSON = "The button variants live in ui/button.tsx, not in the theme file.";
  const jot = (text = LESSON) => ({ toolCalls: [call("memory_note", { text })] });
  const file = [
    { toolCalls: [call("work_memory", { action: "write_topic", level: "task", topic: "buttons", text: "Buttons\nSteps\n1. Edit ui/button.tsx for a variant.\nEvidence: turns 2" })] },
    { toolCalls: [call("work_memory", { action: "write_index", level: "task", text: "- Change a button → topic buttons · turn 2" })] },
    { text: "Wrote buttons." },
  ];
  const guideOf = (request: { messages: { role: string; content: unknown }[] }) => {
    const last = request.messages.at(-1)!;
    return last.role === "user" ? userText(last.content as never) : "";
  };
  const resultOf = (store: LedgerStore, turnId: string) => store.evidenceForTurn(turnId).filter((e) => e.tool === "memory_note").map((e) => ({ status: e.status, result: e.result?.result, error: e.result?.error?.message ?? null }));

  it("is kept at once with the turn's refs, runs the step whatever the decider reads, is filed into a topic and then cleared", async () => {
    const w = await world();
    const dir = path.join(tempDir(), "memory");
    // The decider reads the turn as nothing worth keeping: the jot runs the step by itself.
    const { decider } = workDecider(() => 0.05, 0.05);
    const { socrates, model } = w.socrates([continueTask()], [jot(), final({ full_answer: "Changed the button." }), ...file], { gate: () => new MemoryGate({ decider }), memory: () => ({ save: true, use: true }), memoryDir: dir });
    const result = await socrates.handle("Make the primary button rounder.");
    if (result.kind !== "answered") throw new Error("expected an answer");
    const turn = result.parts[0]!.turn;
    // Kept the moment it was jotted: in the ledger with the turn's refs, and as a file, before any step ran.
    const written = w.store.listEvents({ turnId: turn.id, type: "work_memory_written" })[0]!;
    expect((written.payload as EventPayloads["work_memory_written"])).toMatchObject({ level: "task", target: "topic", name: MID_WORK_JOTS });
    expect((written.payload as EventPayloads["work_memory_written"]).text).toContain(`- (turn ${turn.projectTurn}) ${LESSON}`);
    expect(resultOf(w.store, turn.id)).toEqual([{ status: "ok", result: { noted: true, pending: 1 }, error: null }]);
    // It is a permanent tool of the working turn.
    expect(model.requests[0]!.tools?.map((t) => t.name)).toContain("memory_note");

    await socrates.workMemoryIdle();
    const step = model.requests[2]!;
    expect(step.tools?.map((t) => t.name)).toEqual(["work_memory", "user_memory", "context_retrieve"]);
    const guide = guideOf(step);
    expect(guide).toContain("You jotted lessons mid-work in this task (listed below): judge them and file the ones that hold.");
    expect(guide).toContain(`Jotted mid-work with memory_note, by you (topic ${MID_WORK_JOTS}):\n- (turn ${turn.projectTurn}) ${LESSON}`);
    expect(guide).toContain(`Never write or remove ${MID_WORK_JOTS} yourself`);
    // Filed into a topic of its own; the waiting list is gone, in the ledger and the files.
    expect(w.store.workTopic(w.goalId, w.taskId, "buttons")!.text).toContain("ui/button.tsx");
    expect(w.store.workTopic(w.goalId, w.taskId, MID_WORK_JOTS)).toBeNull();
    expect(pendingJots(w.store, scopeOf(w.store, w.goalId, w.taskId))).toEqual([]);
    const folder = path.join(dir, "goals", `g${w.store.requireGoal(w.goalId).number}-project-work`, "tasks", `t${w.store.requireTask(w.taskId).number}-fix-the-server`, "topics");
    expect(readdirSync(folder)).toEqual(["buttons.md"]);
    const last = w.store.listEvents({ turnId: turn.id, type: "work_memory_step" }).at(-1)!.payload as EventPayloads["work_memory_step"];
    expect(last).toMatchObject({ outcome: "written", jots: 1, readings: { work: 0.05, user: 0.05 } });
  });

  it("is filed without a decider too", async () => {
    const w = await world();
    const { socrates } = w.socrates([continueTask(), continueTask()], [jot(), final(), ...file, final()], { memory: () => ({ save: true, use: true }) });
    await socrates.handle("Make the primary button rounder.");
    await socrates.workMemoryIdle();
    expect(w.store.workTopic(w.goalId, w.taskId, "buttons")).not.toBeNull();
    expect(w.store.workTopic(w.goalId, w.taskId, MID_WORK_JOTS)).toBeNull();
    // Without a jot and without a decider, nothing runs after a turn, as before.
    const before = w.store.listEvents({ type: "work_memory_step" }).length;
    await socrates.handle("And the secondary one?");
    await socrates.workMemoryIdle();
    expect(w.store.listEvents({ type: "work_memory_step" })).toHaveLength(before);
  });

  it("survives a turn the user stopped: the next turn is shown it, and the next finished turn files it", async () => {
    const w = await world();
    const { decider } = workDecider(() => 0.05);
    const options = { gate: () => new MemoryGate({ decider }), memory: () => ({ save: true, use: true }) };
    // The user stops the turn right after the jot. No step runs after a stopped turn.
    const stop = new AbortController();
    const stopped = w.socrates([continueTask()], [jot(), () => { stop.abort(); return final({ full_answer: "Never shown." }); }], options);
    const first = await stopped.socrates.handle("Make the primary button rounder.", { signal: stop.signal });
    if (first.kind !== "answered") throw new Error("expected an answer");
    expect(first.parts[0]!.turn.status).toBe("interrupted");
    await stopped.socrates.workMemoryIdle();
    expect(steps(w.store, first.parts[0]!.turn.id)).toEqual([]);
    const scope = scopeOf(w.store, w.goalId, w.taskId);
    expect(pendingJots(w.store, scope)).toEqual([{ turn: first.parts[0]!.turn.projectTurn, text: LESSON }]);

    const next = w.socrates([continueTask()], [final({ full_answer: "Done." }), ...file], options);
    const second = await next.socrates.handle("Please continue from where you stopped.");
    if (second.kind !== "answered") throw new Error("expected an answer");
    // The stable first part of the next turn's request shows the lesson, whole.
    const shown = contextParts(next.model.requests[0]!)[0]!.text;
    expect(shown).toContain("# JOTTED_MID_WORK");
    expect(shown).toContain(LESSON);
    await next.socrates.workMemoryIdle();
    // That turn jotted nothing itself and the decider said no; the waiting jot still ran its step.
    expect(guideOf(next.model.requests[1]!)).toContain(`- (turn ${first.parts[0]!.turn.projectTurn}) ${LESSON}`);
    expect(steps(w.store, second.parts[0]!.turn.id)).toEqual(["pending", "written"]);
    expect(pendingJots(w.store, scope)).toEqual([]);
  });

  it("is filed after a turn its limit ended, by the step that turn now gets", async () => {
    const w = await world();
    const { decider } = workDecider(() => 0.05);
    // One step allowed: the jot, then the forced wrap-up; then the step after the cut turn files the jot.
    const { socrates, model } = w.socrates([continueTask()], [jot(), final({ full_answer: "Partial: found where the variants live." }), ...file], { gate: () => new MemoryGate({ decider }), memory: () => ({ save: true, use: true }), limits: { maxSteps: 1 } });
    const result = await socrates.handle("Make the primary button rounder.");
    if (result.kind !== "answered") throw new Error("expected an answer");
    const turn = result.parts[0]!.turn;
    expect(w.store.listEvents({ type: "turn_completed" }).at(-1)!.payload).toMatchObject({ stop: "steps" });
    await socrates.workMemoryIdle();
    const guide = guideOf(model.requests[2]!);
    expect(guide).toContain("This turn was cut short by its step limit, before the work was finished.");
    expect(guide).toContain(`- (turn ${turn.projectTurn}) ${LESSON}`);
    expect(steps(w.store, turn.id)).toEqual(["pending", "written"]);
    expect(w.store.listEvents({ turnId: turn.id, type: "work_memory_step" }).at(-1)!.payload).toMatchObject({ outcome: "written", jots: 1, cut: "steps" });
    expect(pendingJots(w.store, scopeOf(w.store, w.goalId, w.taskId))).toEqual([]);
  });

  it("stays when the step fails, and a jot made while a step runs is not cleared with the others", async () => {
    const w = await world();
    const scope = scopeOf(w.store, w.goalId, w.taskId);
    const { decider } = workDecider(() => 0.05);
    // The step's model request fails: nothing was filed, so the jot waits.
    const { socrates } = w.socrates([continueTask()], [jot(), final()], { gate: () => new MemoryGate({ decider }), memory: () => ({ save: true, use: true }) });
    const result = await socrates.handle("Make the primary button rounder.");
    if (result.kind !== "answered") throw new Error("expected an answer");
    await socrates.workMemoryIdle();
    expect(steps(w.store, result.parts[0]!.turn.id)).toEqual(["pending", "failed"]);
    expect(pendingJots(w.store, scope).map((j) => j.text)).toEqual([LESSON]);

    // A later step is given the jot and files it. One noted after that step read the list is not cleared with it.
    const given = pendingJots(w.store, scope);
    jotMidWork(w.store, scope, { goal_id: w.goalId, task_id: w.taskId }, 99, "A second lesson, noted while the step was writing.");
    clearJots(w.store, scope, { goal_id: w.goalId, task_id: w.taskId }, given);
    expect(pendingJots(w.store, scope).map((j) => j.text)).toEqual(["A second lesson, noted while the step was writing."]);
    clearJots(w.store, scope, { goal_id: w.goalId, task_id: w.taskId }, pendingJots(w.store, scope));
    expect(w.store.workTopic(w.goalId, w.taskId, MID_WORK_JOTS)).toBeNull();
  });

  it("is refused when it is too long, a secret, over the turn's count, or saving is off; the same words are kept once", async () => {
    const w = await world();
    const scope = scopeOf(w.store, w.goalId, w.taskId);
    const many = Array.from({ length: JOTS_PER_TURN + 1 }, (_, i) => jot(`Lesson number ${i} about the build.`));
    const { socrates } = w.socrates([continueTask()], [
      jot("x".repeat(JOT_MAX_CHARS + 1)),
      jot("The deploy token is sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA."),
      jot(), jot(`  ${LESSON.toUpperCase()}  `),
      ...many,
      final(),
    ], { memory: () => ({ save: true, use: true }) });
    const result = await socrates.handle("Make the primary button rounder.");
    if (result.kind !== "answered") throw new Error("expected an answer");
    const results = resultOf(w.store, result.parts[0]!.turn.id);
    expect(results[0]).toMatchObject({ status: "error", error: expect.stringContaining(`the limit is ${JOT_MAX_CHARS}`) });
    expect(results[1]).toMatchObject({ status: "error", error: expect.stringContaining("does not keep secrets") });
    expect(results[2]).toMatchObject({ status: "ok", result: { noted: true, pending: 1 } });
    expect(results[3]).toMatchObject({ status: "ok", result: { noted: false, note: "Already noted.", pending: 1 } });
    // The first jot and seven more make the turn's eight; the next two are refused.
    expect(results.slice(4).map((r) => r.status)).toEqual([...Array(JOTS_PER_TURN - 1).fill("ok"), "error", "error"]);
    expect(results.at(-1)!.error).toContain(`has jotted ${JOTS_PER_TURN} notes already`);
    expect(pendingJots(w.store, scope)).toHaveLength(JOTS_PER_TURN);

    const off = w.socrates([continueTask()], [jot("A lesson while saving is off."), final()], { memory: () => ({ save: false, use: true }) });
    const quiet = await off.socrates.handle("Again.");
    if (quiet.kind !== "answered") throw new Error("expected an answer");
    expect(resultOf(w.store, quiet.parts[0]!.turn.id)).toMatchObject([{ status: "error", error: "Saving memories is off, so nothing was noted." }]);
    expect(pendingJots(w.store, scope)).toHaveLength(JOTS_PER_TURN);
  });

  it("cannot be made in the step, and the step cannot write or remove the waiting list itself", async () => {
    const w = await world();
    const { socrates } = w.socrates([continueTask()], [jot(), final(),
      { toolCalls: [call("memory_note", { text: "A jot from inside the step." })] },
      { toolCalls: [call("work_memory", { action: "write_topic", level: "task", topic: MID_WORK_JOTS, text: "Mine now." })] },
      { toolCalls: [call("work_memory", { action: "remove_topic", level: "task", topic: MID_WORK_JOTS })] },
      { toolCalls: [call("work_memory", { action: "read", level: "task", topic: MID_WORK_JOTS })] },
      { text: "Nothing to record." },
    ], { memory: () => ({ save: true, use: true }) });
    const result = await socrates.handle("Make the primary button rounder.");
    if (result.kind !== "answered") throw new Error("expected an answer");
    await socrates.workMemoryIdle();
    const calls = w.store.evidenceForTurn(result.parts[0]!.turn.id).slice(1);
    expect(calls.map((e) => [e.tool, e.status, e.result?.error?.code ?? null])).toEqual([
      ["memory_note", "error", "unknown_tool"],
      ["work_memory", "error", "reserved_topic"],
      ["work_memory", "error", "reserved_topic"],
      ["work_memory", "ok", null],
    ]);
    // The step read the jot and judged it not worth a topic: it leaves the waiting list all the same.
    expect(steps(w.store, result.parts[0]!.turn.id)).toEqual(["pending", "nothing"]);
    expect(pendingJots(w.store, scopeOf(w.store, w.goalId, w.taskId))).toEqual([]);
  });

  it("belongs to its task, or to General as a whole, and a redo takes it back", async () => {
    const w = await world();
    const other = w.store.createTask(w.goalId, { title: "Port settings" });
    const scope = scopeOf(w.store, w.goalId, w.taskId);
    // No reply is scripted for the step, so it fails and the jot waits.
    const first = w.socrates([continueTask()], [jot(), final()], { memory: () => ({ save: true, use: true }) });
    const a = await first.socrates.handle("Make the primary button rounder.");
    if (a.kind !== "answered") throw new Error("expected an answer");
    await first.socrates.workMemoryIdle();
    expect(pendingJots(w.store, scope).map((j) => j.text)).toEqual([LESSON]);
    // Its own task is shown it; another task of the goal is not.
    expect(workMemoryBlock(w.store, scope, null)).toContain(LESSON);
    expect(workMemoryBlock(w.store, scopeOf(w.store, w.goalId, other.id), null)).toBeNull();
    // General keeps its jots at the goal, for every day.
    const general = w.store.createGoal({ title: "General conversation", general: true });
    const day = w.store.createTask(general.id, { title: "General · Tue 1 Sep", general: true });
    const g = scopeOf(w.store, general.id, day.id);
    jotMidWork(w.store, g, { goal_id: general.id, task_id: day.id }, 1, "The laptop needs the USB-C dock for the second screen.");
    expect(w.store.workTopic(general.id, null, MID_WORK_JOTS)!.text).toContain("USB-C dock");
    expect(workMemoryBlock(w.store, g, null)).toContain("# JOTTED_MID_WORK");

    // The turn is asked again in another task: what it jotted goes with it.
    const redo = w.socrates([continueTask()], [final({ full_answer: "Answered where it belongs." })], { memory: () => ({ save: true, use: true }) });
    await redo.socrates.handle("Make the primary button rounder.", { target: { taskId: other.id }, pinned: true, redoOf: a.parts[0]!.turn.id });
    await redo.socrates.workMemoryIdle();
    expect(pendingJots(w.store, scope)).toEqual([]);
    expect(pendingJots(w.store, scopeOf(w.store, w.goalId, other.id))).toEqual([]);
  });

  it("shows the newest within its share and names the topic for the rest; the guide tells the step what to do with them", () => {
    const store = LedgerStore.open({ path: ":memory:" });
    const goal = store.createGoal({ title: "g" });
    const task = store.createTask(goal.id, { title: "t" });
    const scope = scopeOf(store, goal.id, task.id);
    for (let i = 1; i <= 8; i++) jotMidWork(store, scope, { goal_id: goal.id, task_id: task.id }, i, `Lesson ${i}: ${"a detail that takes some tokens to say, ".repeat(5)}end.`);
    const block = workMemoryBlock(store, scope, null)!;
    expect(block).toContain("Lesson 8:");
    expect(block).not.toContain("Lesson 1:");
    expect(block).toMatch(new RegExp(`\\d older: context_retrieve inspect topic:t${task.number}/${MID_WORK_JOTS}\\.`));
    // Nothing else is needed for the block: a task with only jots has one.
    expect(block.startsWith("# WORK_MEMORY\n\n# JOTTED_MID_WORK")).toBe(true);
    const skill = memoryStepSkill({ turnNumber: 9, general: false, remembered: [], savedThisTurn: [], jots: pendingJots(store, scope) });
    expect(skill).toContain("leave out one that only restates what the files say plainly, that a topic already says, or that later work proved wrong");
    expect(skill).not.toContain('Most turns leave nothing to keep.');
    expect(memoryStepSkill({ turnNumber: 9, general: false, remembered: [], savedThisTurn: [] })).toContain("Most turns leave nothing to keep.");
    expect(workMemorySkill(9)).not.toContain("Jotted mid-work");
    store.close();
  });
});

describe("reading topics in a turn", () => {
  it("opens a topic by ref, and finds the goal's, this task's and its other tasks' topics, also those no longer in an index", async () => {
    const w = await world();
    const other = w.store.createTask(w.goalId, { title: "Release work" });
    seed(w.store, w.goalId, w.taskId, [{ name: "store-schema", text: "Store schema\nSteps\n1. Bump SCHEMA_VERSION.\n2. Add a migration." }]);
    seed(w.store, w.goalId, null, [{ name: "release", text: "Release\nSteps\n1. Tag and push." }, { name: null, text: "- Release → topic release · turn 3" }]);
    seed(w.store, w.goalId, other.id, [{ name: "schema-backfill", text: "Schema backfill\n1. Rebuild the migration index." }]);
    const t = w.store.requireTask(w.taskId).number;
    const { socrates } = w.socrates([continueTask()], [
      { toolCalls: [
        call("context_retrieve", { action: "inspect", ref: `topic:t${t}/store-schema` }),
        call("context_retrieve", { action: "memory", query: "migration schema version" }),
        call("context_retrieve", { action: "inspect", ref: "topic:nowhere" }),
        call("context_retrieve", { action: "inspect", ref: "topic:release" }),
      ] },
      final(),
    ]);
    await socrates.handle("Change the schema.");
    // In call order: the calls run in parallel, so they may finish in any order.
    const results = w.store.evidenceForTurn(w.store.turnsForTask(w.taskId).at(-1)!.id).map((e) => e.result!);
    expect(JSON.parse(results[0]!.content).topic).toMatchObject({ ref: `topic:t${t}/store-schema`, text: expect.stringContaining("Bump SCHEMA_VERSION") });
    const found = JSON.parse(results[1]!.content).work_topics.map((x: { ref: string }) => x.ref);
    expect(found).toEqual(expect.arrayContaining([`topic:t${t}/store-schema`, `topic:t${other.number}/schema-backfill`]));
    expect(results[2]!.error?.code).toBe("topic_not_found");
    // A bare name is looked for in this task, then the goal.
    expect(JSON.parse(results[3]!.content).topic.ref).toBe("topic:goal/release");
  });
});

describe("the files", () => {
  it("follow the ledger: named from titles and renamed with them, with a file for each level of the user's memory, and replaced at startup", () => {
    const store = LedgerStore.open({ path: ":memory:" });
    const dir = path.join(tempDir(), "memory");
    const files = new WorkMemoryFiles(dir);
    const stop = files.follow(store);
    const goal = store.createGoal({ title: "Socrates development" });
    const task = store.createTask(goal.id, { title: "Routing review" });
    seed(store, goal.id, task.id, [{ name: "router", text: "Router\n1. Check labels." }, { name: null, text: "- Router → topic router · turn 1" }]);
    seed(store, goal.id, null, [{ name: null, text: "- Nothing yet" }]);
    const g = path.join(dir, "goals", `g${goal.number}-socrates-development`);
    expect(readFileSync(path.join(g, "tasks", `t${task.number}-routing-review`, "topics", "router.md"), "utf8")).toBe("Router\n1. Check labels.\n");
    expect(readFileSync(path.join(g, "MEMORY.md"), "utf8")).toBe("- Nothing yet\n");

    store.renameGoal(goal.id, "Socrates v2");
    const renamed = path.join(dir, "goals", `g${goal.number}-socrates-v2`);
    expect(existsSync(g)).toBe(false);
    expect(existsSync(path.join(renamed, "tasks", `t${task.number}-routing-review`, "MEMORY.md"))).toBe(true);

    store.saveMemory({ kind: "preference", text: "Prefers short answers.", goalId: null, by: "user" }, {});
    // One file per level: who the user is, how they work everywhere, and each project's rules in its own folder.
    const rule = store.saveMemory({ kind: "preference", text: "Never touch main in this repo.", goalId: goal.id, by: "user" }, {}).memory;
    store.saveMemory({ kind: "about", text: "Builds Socrates.", goalId: null, by: "user" }, {});
    store.saveMemory({ kind: "knowledge", text: "Lives in Vienna.", goalId: null, by: "user" }, {});
    expect(readFileSync(path.join(dir, "preferences.md"), "utf8")).toContain("# How you like to work\n\nUsed in every project.");
    expect(readFileSync(path.join(dir, "preferences.md"), "utf8")).toMatch(/\n- m1 · Prefers short answers\.\n$/);
    const you = readFileSync(path.join(dir, "you.md"), "utf8");
    expect(you).toContain("- m3 · Builds Socrates.");
    expect(you).toContain("## Facts and decisions\n- m4 · Lives in Vienna.");
    expect(you).not.toContain("Never touch main");
    expect(you).not.toContain("short answers");
    expect(readFileSync(path.join(renamed, "RULES.md"), "utf8")).toContain("# Rules for Socrates v2");
    expect(readFileSync(path.join(renamed, "RULES.md"), "utf8")).toContain("Used in this project only.");
    expect(readFileSync(path.join(renamed, "RULES.md"), "utf8")).toMatch(/\n- m2 · Never touch main in this repo\.\n$/);
    const decided = store.saveMemory({ kind: "knowledge", text: "The guard is called loop guard.", goalId: goal.id, by: "agent" }, {}).memory;
    expect(readFileSync(path.join(renamed, "RULES.md"), "utf8")).toMatch(/Never touch main in this repo\.\n\n## Decisions and facts\nRecalled when a message bears on them\.\n- m\d+ · The guard is called loop guard\.\n$/);
    store.forgetMemory(decided.id, "user");
    // A project with rules and no notes has its folder too, renamed with it; a rule forgotten takes the file away.
    const other = store.createGoal({ title: "Career profile" });
    const only = store.saveMemory({ kind: "preference", text: "British spelling here.", goalId: other.id, by: "user" }, {}).memory;
    expect(existsSync(path.join(dir, "goals", `g${other.number}-career-profile`, "RULES.md"))).toBe(true);
    store.renameGoal(other.id, "Career");
    expect(existsSync(path.join(dir, "goals", `g${other.number}-career-profile`))).toBe(false);
    expect(readFileSync(path.join(dir, "goals", `g${other.number}-career`, "RULES.md"), "utf8")).toContain("# Rules for Career");
    store.forgetMemory(only.id, "user");
    expect(existsSync(path.join(dir, "goals", `g${other.number}-career`))).toBe(false);
    expect(rule.goalId).toBe(goal.id);
    stop();

    // An edit by hand is replaced at the next start; a note the ledger no longer holds goes.
    writeFileSync(path.join(renamed, "MEMORY.md"), "edited by hand\n");
    writeFileSync(path.join(renamed, "topics-stray.md"), "kept: not a note\n");
    mkdirSync(path.join(renamed, "topics"), { recursive: true });
    writeFileSync(path.join(renamed, "topics", "gone.md"), "old\n");
    expect(files.syncAll(store)).toBe(2);
    expect(readFileSync(path.join(renamed, "MEMORY.md"), "utf8")).toBe("- Nothing yet\n");
    expect(existsSync(path.join(renamed, "topics"))).toBe(false);
    expect(existsSync(path.join(renamed, "topics-stray.md"))).toBe(true);
    expect(files.syncAll(store)).toBe(0);
    store.close();
  });
});

describe("a redo", () => {
  it("takes back what the first attempt wrote, in the ledger and the files", async () => {
    const w = await world();
    const dir = path.join(tempDir(), "memory");
    seed(w.store, w.goalId, w.taskId, [{ name: "port", text: "Port\n1. Use 3000." }, { name: null, text: "- Ports → topic port · turn 1" }]);
    const other = w.store.createTask(w.goalId, { title: "Port settings" });
    const { decider } = workDecider(() => 0.9);
    const { socrates } = w.socrates([continueTask()], [...work,
      { toolCalls: [call("work_memory", { action: "write_topic", level: "task", topic: "port", text: "Port\n1. Use 30 (wrong)." })] },
      { toolCalls: [call("work_memory", { action: "write_topic", level: "goal", topic: "ports", text: "Ports\n1. Wrong task." })] },
      { toolCalls: [call("work_memory", { action: "write_index", level: "goal", text: "- Ports → topic ports · turn 2" })] },
      { text: "Wrote port." },
      final({ full_answer: "Answered where it belongs." }),
    ], { gate: () => new MemoryGate({ decider }), memory: () => ({ save: true, use: true }), access: () => policy(w.root), memoryDir: dir });
    const first = await socrates.handle("Fix the port.");
    if (first.kind !== "answered") throw new Error("expected an answer");
    await socrates.workMemoryIdle();
    expect(w.store.workTopic(w.goalId, w.taskId, "port")!.text).toContain("wrong");
    await socrates.handle("Fix the port.", { target: { taskId: other.id }, pinned: true, redoOf: first.parts[0]!.turn.id });
    await socrates.workMemoryIdle();
    // The task's topic is back to what it was; the goal's notes, written only by that turn, are gone.
    expect(w.store.workTopic(w.goalId, w.taskId, "port")!.text).toBe("Port\n1. Use 3000.");
    expect(w.store.workTopic(w.goalId, null, "ports")).toBeNull();
    expect(w.store.workMemoryIndex(w.goalId, null)).toBeNull();
    const g = path.join(dir, "goals", `g${w.store.requireGoal(w.goalId).number}-project-work`);
    expect(readFileSync(path.join(g, "tasks", `t${w.store.requireTask(w.taskId).number}-fix-the-server`, "topics", "port.md"), "utf8")).toBe("Port\n1. Use 3000.\n");
    expect(existsSync(path.join(g, "MEMORY.md"))).toBe(false);
    expect(existsSync(path.join(g, "topics"))).toBe(false);

    // Replaying the log gives the same: the redone turn's writes stay out.
    const copy = LedgerStore.open({ path: ":memory:" });
    copy.restoreEvents(w.store.listEvents());
    expect(copy.listWorkMemory(w.goalId).map((e) => [e.taskId, e.name, e.text])).toEqual(w.store.listWorkMemory(w.goalId).map((e) => [e.taskId, e.name, e.text]));
    copy.close();
  });
});

describe("a topic the user removes", () => {
  it("leaves with its index line, in the ledger and the files, and a later redo does not bring it back", async () => {
    const w = await world();
    const dir = path.join(tempDir(), "memory");
    const other = w.store.createTask(w.goalId, { title: "Port settings" });
    const { decider } = workDecider(() => 0.9);
    const { socrates } = w.socrates([continueTask()], [...work,
      { toolCalls: [call("work_memory", { action: "write_topic", level: "task", topic: "port", text: "Port\n1. Use 3000." })] },
      { toolCalls: [call("work_memory", { action: "write_topic", level: "task", topic: "host", text: "Host\n1. Use localhost." })] },
      { toolCalls: [call("work_memory", { action: "write_index", level: "task", text: "- Ports → topic port · turn 1\n- Hosts → topic host · turn 1" })] },
      { text: "Wrote port and host." },
      final({ full_answer: "Answered where it belongs." }),
    ], { gate: () => new MemoryGate({ decider }), memory: () => ({ save: true, use: true }), access: () => policy(w.root), memoryDir: dir });
    const first = await socrates.handle("Fix the port.");
    if (first.kind !== "answered") throw new Error("expected an answer");
    await socrates.workMemoryIdle();
    const t = path.join(dir, "goals", `g${w.store.requireGoal(w.goalId).number}-project-work`, "tasks", `t${w.store.requireTask(w.taskId).number}-fix-the-server`);
    expect(existsSync(path.join(t, "topics", "port.md"))).toBe(true);

    expect(w.store.removeWorkTopic({ goalId: w.goalId, taskId: w.taskId, name: "port" })).toBe(true);
    expect(w.store.workTopic(w.goalId, w.taskId, "port")).toBeNull();
    expect(w.store.workMemoryIndex(w.goalId, w.taskId)!.text).toBe("- Hosts → topic host · turn 1");
    expect(w.store.listEvents({ type: "work_memory_written" }).slice(-2).map((e) => (e.payload as EventPayloads["work_memory_written"]).by)).toEqual(["user", "user"]);
    expect(existsSync(path.join(t, "topics", "port.md"))).toBe(false);
    expect(readFileSync(path.join(t, "MEMORY.md"), "utf8")).not.toContain("port");
    expect(w.store.removeWorkTopic({ goalId: w.goalId, taskId: w.taskId, name: "port" })).toBe(false);

    // The last topic takes the index with it.
    w.store.removeWorkTopic({ goalId: w.goalId, taskId: w.taskId, name: "host" });
    expect(w.store.workMemoryIndex(w.goalId, w.taskId)).toBeNull();

    // Redoing the turn that wrote them takes back its own writes; the user's removals stay.
    await socrates.handle("Fix the port.", { target: { taskId: other.id }, pinned: true, redoOf: first.parts[0]!.turn.id });
    await socrates.workMemoryIdle();
    expect(w.store.listWorkMemory(w.goalId).filter((e) => e.taskId === w.taskId)).toEqual([]);
    const copy = LedgerStore.open({ path: ":memory:" });
    copy.restoreEvents(w.store.listEvents());
    expect(copy.listWorkMemory(w.goalId).filter((e) => e.taskId === w.taskId)).toEqual([]);
    copy.close();
  });
});

describe("a folder's memory, from before", () => {
  it("is kept in the log and not projected", () => {
    const store = LedgerStore.open({ path: ":memory:" });
    store.appendEvent("work_memory_written", { project_id: "work-5607f12456", root: "/Users/x/Work", target: "topic", name: "old", text: "Old" }, {});
    const copy = LedgerStore.open({ path: ":memory:" });
    copy.restoreEvents(store.listEvents());
    expect(copy.listWorkTopics()).toEqual([]);
    expect(copy.listEvents({ type: "work_memory_written" })).toHaveLength(1);
    store.close(); copy.close();
  });
});

describe("after a restart", () => {
  it("skips steps left unfinished and writes the files from the ledger", () => {
    const store = LedgerStore.open({ path: ":memory:" });
    const goal = store.createGoal({ title: "g", objective: "g" });
    const task = store.createTask(goal.id, { title: "t", objective: "t" });
    seed(store, goal.id, task.id, [{ name: "a", text: "A" }, { name: null, text: "- A → topic a · turn 1" }]);
    store.recordWorkMemoryStep({ goal_id: goal.id, task_id: task.id, turn_id: null }, { outcome: "pending", detail: null, writes: 0 });
    expect(store.skipUnfinishedWorkMemorySteps()).toBe(0); // a step needs its turn
    const dir = path.join(tempDir(), "memory");
    const files = new WorkMemoryFiles(dir);
    expect(files.syncAll(store)).toBe(2);
    expect(readdirSync(path.join(dir, "goals", `g${goal.number}-g`, "tasks", `t${task.number}-t`)).sort()).toEqual(["MEMORY.md", "topics"]);
    expect(files.syncAll(store)).toBe(0);
    store.close();
  });
});


it("scopes semantic topic retrieval to the goal before the top-20 limit, with competing goals", async () => {
  const w = await world();
  seed(w.store, w.goalId, w.taskId, [{ name: "transport", text: "automobile repair procedure" }]);
  for (let i = 0; i < 30; i++) {
    const other = w.store.createGoal({ title: `Other ${i}` });
    seed(w.store, other.id, null, [{ name: "transport", text: "car maintenance" }]);
  }
  const retrieval = await Retrieval.open({ store: w.store, embedder: new HashEmbedder({ concepts: [["automobile", "car"], ["repair", "maintenance"]] }), uri: tempDir(), workspaceFiles: false });
  try {
    await retrieval.idle();
    const { socrates } = w.socrates([continueTask()], [{ toolCalls: [call("context_retrieve", { action: "memory", query: "car maintenance" })] }, final()], { semantic: retrieval });
    await socrates.handle("Find the procedure");
    const result = JSON.parse(w.store.evidenceForTurn(w.store.turnsForTask(w.taskId).at(-1)!.id)[0]!.result!.content);
    expect(result.work_topics).toEqual([expect.objectContaining({ ref: `topic:t${w.store.requireTask(w.taskId).number}/transport`, title: "automobile repair procedure" })]);
  } finally { await retrieval.close(); }
});
