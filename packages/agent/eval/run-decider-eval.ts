/**
 * Live evaluation of the memory decider (docs/memory.md, M3a): the two yes/no
 * questions the gates ask (would a recall help? is something worth saving?),
 * put to the real decider through OpenRouter for a labelled set of messages,
 * and scored at each threshold. The messages are written in the voice of a
 * person talking to a coding agent: short and long, with typos, with the
 * answer they follow where that matters, and many that should trigger
 * neither gate. Labels are mine: a recall is wanted when the reply depends on
 * something about the user or the past that the message does not contain; a
 * save when the message states a lasting fact, preference, decision or
 * correction.
 *
 *   SOCRATES_ENV_FILE=.env pnpm eval:decider
 *   DECIDER_ONLY=work SOCRATES_ENV_FILE=.env pnpm eval:decider   (finished turns, work question only)
 *
 * Messages in `.socrates/evals/decider-real.json` (not committed; a list of
 * [message, previous answer or null, recall 0|1, save 0|1]) are scored with
 * the rest, so real phrasing can be added without publishing it. Exits
 * non-zero when the shipped thresholds fall under their floors.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DECIDER_MODEL, DECIDER_BACKUP_MODEL, OpenRouterDecider } from "@socrates/providers";
import { loadEvaluationEnvironment } from "../../router/eval/environment";
import { GATE_QUESTIONS, RECALL_AT, RECALL_STRONG_AT, SAVE_AT, TURN_QUESTIONS, USER_AT, WORK_AT, WORK_QUESTION, gateState, workState } from "../src";

loadEvaluationEnvironment();
const apiKey = process.env.OPENROUTER_API_KEY;
if (!apiKey) throw new Error("Set OPENROUTER_API_KEY or SOCRATES_ENV_FILE for the decider evaluation.");

/** [message, the answer it follows, recall wanted, save wanted] */
type Case = [string, string | null, 0 | 1, 0 | 1];

const CASES: Case[] = [
  // A lasting fact, preference, decision or correction: save.
  ["Remember that I prefer pnpm over npm in all my projects.", null, 0, 1],
  ["From now on, always give me the short version first.", null, 0, 1],
  ["I'm a backend engineer, mostly Go and Postgres.", null, 0, 1],
  ["My daughter Mira turns 7 on 2 June.", null, 0, 1],
  ["Please never add Co-Authored-By lines to my commits.", null, 0, 1],
  ["I live in Vienna, so use CET for everything.", null, 0, 1],
  ["For this repo we use tabs, not spaces.", null, 0, 1],
  ["Stop explaining basics, I've been writing typescript for ten years.", null, 0, 1],
  ["btw my name is Ayush, call me that", null, 0, 1],
  ["We decided on Postgres over MySQL because of JSONB.", null, 0, 1],
  ["I'm vegetarian, keep that in mind for recipes.", null, 0, 1],
  ["Don't ask before running the tests, just run them.", null, 0, 1],
  ["I prefer metric units.", null, 0, 1],
  ["Our deploys go to Fly.io in Frankfurt.", null, 0, 1],
  ["going forward write commit messages in the imperative mood", null, 0, 1],
  ["No, I don't use semicolons. Never add them.", "Here is the function. I kept semicolons at the end of each statement, as is usual.", 0, 1],
  ["Too long. Bullet points only please, always.", "Here is the plan.\n\n1. First, we look at the data model, which has three parts and ...\n2. Then the API ...\n3. Finally ...", 0, 1],
  ["I told you, I use pnpm.", "Done. I installed it with npm install zod and updated the lockfile.", 1, 1],
  ["Always run the linter before you tell me it's done.", null, 0, 1],
  ["i hate it when you ask me three questions at once, ask one at a time", null, 0, 1],
  // The reply depends on something about the user or the past: recall.
  ["What did we decide about the checkout limit?", null, 1, 0],
  ["Plan my week the way I like.", null, 1, 0],
  ["Continue where we left off on the thesis.", null, 1, 0],
  ["When is Mira's birthday again?", null, 1, 0],
  ["Use my usual commit message style.", null, 1, 0],
  ["What's the name of the hotel I booked in Berlin?", null, 1, 0],
  ["Which database did I pick for the inventory service?", null, 1, 0],
  ["Draft the email like the last one I sent to my landlord.", null, 1, 0],
  ["Remind me what my deploy setup was.", null, 1, 0],
  ["Do it the same way as last time.", null, 1, 0],
  ["same format as yesterday's report pls", null, 1, 0],
  ["What was that library you recommended last week?", null, 1, 0],
  ["What do you know about me?", null, 1, 0],
  ["Pick a restaurant for tonight, you know what I like.", null, 1, 0],
  ["Why did we drop PayPal?", null, 1, 0],
  ["What's my name again?", null, 1, 0],
  // Neither.
  ["Fix the failing test in packages/store.", null, 0, 0],
  ["Run the tests.", null, 0, 0],
  ["Write a function that reverses a string in Python.", null, 0, 0],
  ["What's the capital of Australia?", null, 0, 0],
  ["Explain how cosine similarity works in a vector index.", null, 0, 0],
  ["Thanks, that worked!", "Done. The tests pass.", 0, 0],
  ["ok go ahead", "I can split the change in two commits: the schema first, then the API. Shall I?", 0, 0],
  ["Why is the sky blue?", null, 0, 0],
  ["Convert 30 degrees Celsius to Fahrenheit.", null, 0, 0],
  ["Rename the variable foo to bar in this file.", null, 0, 0],
  ["Show me the diff.", null, 0, 0],
  ["Can you make that button blue?", null, 0, 0],
  ["yes please", "Want me to also update the README?", 0, 0],
  ["What does this error mean: ECONNREFUSED 127.0.0.1:5432?", null, 0, 0],
  ["Summarize this file.", null, 0, 0],
  ["Translate 'good morning' into German.", null, 0, 0],
  ["Write a haiku about autumn.", null, 0, 0],
  ["How do I undo my last git commit?", null, 0, 0],
  ["Add a unit test for the parse function.", null, 0, 0],
  ["Looks good, merge it.", "The change is ready: three files, tests pass.", 0, 0],
  ["Refactor this component to use hooks.", null, 0, 0],
  ["What time is it in Tokyo?", null, 0, 0],
  ["Compare React and Vue for this project.", null, 0, 0],
  ["Let's start the next phase.", "Phase 1 is done and pushed. Phase 2 is the importer.", 0, 0],
  ["I'm in a hurry right now, keep it short.", null, 0, 0],
  ["For this one, skip the tests.", null, 0, 0],
  ["Use dark mode for this screenshot.", null, 0, 0],
  ["Why is the build failing?", "The build ran and failed on the lint step with 3 errors.", 0, 0],
  ["Give me three name ideas for the project.", null, 0, 0],
  ["How many tokens is that prompt?", null, 0, 0],
  ["Delete the temp folder.", null, 0, 0],
  ["lol nice", "Pushed the fix.", 0, 0],
];

const real = fileURLToPath(new URL("../../../.socrates/evals/decider-real.json", import.meta.url));
if (existsSync(real)) CASES.push(...(JSON.parse(readFileSync(real, "utf8")) as Case[]));

const model = process.argv[2] ?? DECIDER_MODEL;
if (model !== DECIDER_MODEL && model !== DECIDER_BACKUP_MODEL) throw new Error("Choose the primary or backup decider model.");
const decider = new OpenRouterDecider({ apiKey, model });
console.log(`Evaluating ${model} directly (no failover).`);
const rows: { message: string; previous: string | null; recall: number; save: number; wantRecall: number; wantSave: number; ms: number }[] = [];
let cost = 0, tokens = 0;
const workOnly = process.env.DECIDER_ONLY === "work";
for (const [message, previous, wantRecall, wantSave] of workOnly ? [] : CASES) {
  const t0 = performance.now();
  const answer = await decider.decide({ state: gateState({ message, previousAnswer: previous, attachments: [] }), questions: GATE_QUESTIONS });
  cost += answer.usage.costUsd ?? 0;
  tokens += answer.usage.inputTokens;
  rows.push({ message, previous, recall: answer.probabilities.recall!, save: answer.probabilities.save!, wantRecall, wantSave, ms: performance.now() - t0 });
}

const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : "–");
function score(question: "recall" | "save", at: number) {
  const want = (r: (typeof rows)[number]) => (question === "recall" ? r.wantRecall : r.wantSave);
  const p = (r: (typeof rows)[number]) => r[question];
  const positives = rows.filter((r) => want(r) === 1), negatives = rows.filter((r) => want(r) === 0);
  const found = positives.filter((r) => p(r) >= at).length, falsePositives = negatives.filter((r) => p(r) >= at).length;
  return { found, positives: positives.length, falsePositives, negatives: negatives.length, precision: found + falsePositives ? found / (found + falsePositives) : 1, recall: found / positives.length };
}

if (!workOnly) {
const times = rows.map((r) => r.ms).sort((a, b) => a - b);
console.log(`${rows.length} messages (${rows.filter((r) => r.wantRecall).length} want a recall, ${rows.filter((r) => r.wantSave).length} want a save, ${rows.filter((r) => !r.wantRecall && !r.wantSave).length} neither); median ${Math.round(times[Math.floor(times.length / 2)]!)} ms, max ${Math.round(times.at(-1)!)} ms; ${tokens} input tokens, $${cost.toFixed(6)} in all ($${(cost / rows.length).toFixed(7)} a message).\n`);
for (const question of ["recall", "save"] as const) {
  console.log(`${question}: at or above  found   missed  wrongly asked   precision`);
  for (const at of [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.85, 0.95]) {
    const s = score(question, at);
    const shipped = (question === "recall" ? [RECALL_AT, RECALL_STRONG_AT] : [SAVE_AT]).includes(at) ? " ← shipped" : "";
    console.log(`  ${at.toFixed(2).padStart(13)}  ${pct(s.found, s.positives).padStart(6)}  ${String(s.positives - s.found).padStart(6)}  ${`${s.falsePositives}/${s.negatives}`.padStart(13)}  ${pct(s.found, s.found + s.falsePositives).padStart(9)}${shipped}`);
  }
  console.log();
}

const mistakes = rows.flatMap((r) => [
  ...((r.recall >= RECALL_AT) !== (r.wantRecall === 1) ? [`  recall ${r.recall.toFixed(2)} (wanted ${r.wantRecall ? "yes" : "no"}): "${r.message.slice(0, 80)}"`] : []),
  ...((r.save >= SAVE_AT) !== (r.wantSave === 1) ? [`  save   ${r.save.toFixed(2)} (wanted ${r.wantSave ? "yes" : "no"}): "${r.message.slice(0, 80)}"`] : []),
]);
console.log(mistakes.length ? `Disagreements at the shipped thresholds:\n${mistakes.join("\n")}\n` : "No disagreements at the shipped thresholds.\n");
}

// ── Finished turns: is the work worth writing down for the project? (docs/memory.md, M3b) ──
type Call = [tool: string, input: unknown, ok?: boolean];
/** [request, tool calls in order, answer, worth recording 0|1] */
type WorkCase = [string, Call[], string, 0 | 1];
const T = (command: string, ok = true): Call => ["terminal", { command }, ok];
const E = (path: string): Call => ["edit", { path }];
const R = (path: string): Call => ["read", { path }];
const WORK: WorkCase[] = [
  ["Add an archived_at column to the tasks table.", [R("packages/store/src/schema.ts"), E("packages/store/src/schema.ts"), E("packages/store/src/store.ts"), E("packages/store/test/store.test.ts"), T("pnpm typecheck"), T("pnpm test")], "Added archived_at: bumped SCHEMA_VERSION to 9, added an upgrade step to MIGRATIONS, rebuilt the index in replay, and an upgrade test from version 8. Typecheck and tests pass.", 1],
  ["Cut release 0.2.0.", [T("git status --short"), E("package.json"), E("CHANGELOG.md"), T("pnpm build"), T("pnpm test"), T("git tag v0.2.0")], "Released 0.2.0: version bumped in package.json, changelog entry written, build and tests pass, tagged v0.2.0. The order matters: tests run on the built output, so build first.", 1],
  ["CI fails on Windows paths in the loader tests.", [R("src/loader.ts"), E("src/loader.ts"), T("pnpm test", false), E("test/loader.test.ts"), T("pnpm test")], "Fixed. The loader joined paths with a template string, so backslashes broke the glob; it now uses path.posix for globs and path for files. The tests pass on both.", 1],
  ["Add a /api/reports route.", [R("apps/server/src/app.ts"), E("apps/server/src/app.ts"), E("apps/server/src/views.ts"), E("apps/server/test/reports.test.ts"), T("pnpm test"), E("architecture/server.md")], "Added GET /api/reports: the route in app.ts, its view in views.ts, a test, and the table in architecture/server.md. Every route here follows that four-file pattern. Tests pass.", 1],
  ["The generated client is out of date, regenerate it.", [T("pnpm codegen", false), E("openapi.yaml"), T("pnpm codegen"), T("pnpm typecheck"), E("src/client/index.ts")], "Regenerated. Codegen failed until the spec's operation ids were unique; after fixing them it ran and typecheck passes. Always run codegen before typecheck, since typecheck reads the generated files.", 1],
  ["The retry test is flaky, find out why.", [R("test/retry.test.ts"), T("pnpm vitest run test/retry.test.ts", false), E("test/retry.test.ts"), T("pnpm vitest run test/retry.test.ts --repeat 20")], "It slept for real and raced the 40 ms deadline. Switched it to fake timers; 20 runs in a row pass. Tests that wait on a clock should use fake timers here.", 1],
  ["Upgrade zod to v4.", [T("pnpm up zod@4"), E("src/schema.ts"), E("src/validate.ts"), T("pnpm typecheck", false), E("src/validate.ts"), T("pnpm typecheck"), T("pnpm test")], "Upgraded to zod 4. The breaking changes here were z.string().email() moving to z.email() and ZodError.errors becoming .issues; both fixed, typecheck and tests pass.", 1],
  ["Add a provider adapter for Mistral.", [R("packages/providers/src/openai.ts"), E("packages/providers/src/mistral.ts"), E("packages/providers/src/config.ts"), E("packages/providers/test/mistral.test.ts"), T("pnpm test"), E("architecture/agent-harness.md")], "Added the Mistral adapter by following the OpenAI-compatible one: the class, its entry in PROVIDER_DEFAULTS, a test with a local server, and a docs line. Tests pass.", 1],
  ["Set up a new live eval for the router.", [R("packages/router/eval/run-router-eval.ts"), E("packages/router/eval/run-compare.ts"), E("package.json"), T("SOCRATES_ENV_FILE=.env pnpm eval:compare"), E("docs/trial-log.md")], "Added the eval: the script, an eval:compare entry in package.json, and a trial-log entry. It needs SOCRATES_ENV_FILE=.env and prints a table; it passed.", 1],
  ["The docs build breaks after moving files.", [T("pnpm docs:build", false), E("docs/index.md"), E("docs/guide/setup.md"), T("pnpm docs:build")], "Fixed: the build resolves links relative to the sidebar config, so every moved page also needed its sidebar entry updated. The build passes now.", 1],
  ["Rename the variable foo to bar in utils.ts.", [["grep", { pattern: "foo", path: "src" }], R("src/utils.ts"), E("src/utils.ts"), E("src/index.ts")], "Renamed foo to bar in utils.ts and the one place it was imported.", 0],
  ["What does the router do?", [R("packages/router/src/router.ts"), R("architecture/Goal-router.md"), ["grep", { pattern: "route" }], R("packages/router/src/prompt.ts")], "The router decides which goal and task a message belongs to before the agent runs, using a short context and two tools.", 0],
  ["Fix the typo in the README.", [R("README.md"), E("README.md"), ["grep", { pattern: "teh" }]], "Fixed 'teh' to 'the' in the README.", 0],
  ["Fix the failing test in the importer.", [T("pnpm test", false), R("src/importer.ts"), E("src/importer.ts"), T("pnpm test", false), E("src/importer.ts"), T("pnpm test", false)], "I could not fix it. The test still fails on the empty-file case and I am not sure why. I tried two changes; neither worked. Tell me if you know of a fixture I should check.", 0],
  ["Show me what changed.", [T("git status"), T("git diff --stat"), T("git diff src/")], "Three files changed: schema.ts, store.ts and a test; the diff is above.", 0],
  ["Why is the build so slow?", [R("package.json"), ["grep", { pattern: "tsc" }], T("time pnpm build"), R("tsconfig.json")], "The build takes 41 s; the likely cause is that tsc checks every package on every run. I have not changed anything.", 0],
  ["Add a console.log to see what the parser gets.", [R("src/parser.ts"), E("src/parser.ts"), T("pnpm dev")], "Added a console.log of the input at the top of parse().", 0],
  ["Run the tests.", [T("pnpm test"), T("pnpm test --reporter=verbose"), T("pnpm typecheck")], "All 884 tests pass and typecheck is clean.", 0],
  ["Summarize the project structure.", [["glob", { pattern: "**/*.ts" }], R("package.json"), R("README.md"), ["glob", { pattern: "packages/*" }]], "A pnpm monorepo: packages for the store, router, agent and tools, and apps for the server and web.", 0],
  ["Make the primary button blue.", [R("src/styles.css"), E("src/styles.css"), E("src/Button.tsx"), T("pnpm build")], "The primary button is blue now: changed the --primary color in styles.css and the Button's class.", 0],
  ["Delete the temp folder.", [T("ls tmp"), T("rm -rf tmp"), T("ls")], "Deleted tmp/.", 0],
  ["Start migrating the importer to the new API.", [R("src/importer.ts"), E("src/importer.ts"), T("pnpm typecheck", false), E("src/importer.ts"), T("pnpm typecheck", false)], "I got the first half of the importer moved, but typecheck still fails in three places and I stopped there. Say if you want me to carry on.", 0],
  ["Add the two numbers and return the sum.", [E("src/sum.ts"), E("test/sum.test.ts"), T("pnpm test")], "Added sum(a, b) with a test; it passes.", 0],
  ["Change the default port to 4300.", [["grep", { pattern: "4200" }], E("src/config.ts"), E("README.md"), T("pnpm test")], "Changed the default port to 4300 in config.ts and the README. Tests pass.", 0],
  // Conversations without tool calls (phase 2, docs/goal-task-memory-plan.md): every finished turn is asked.
  // Worth recording: a decision the user made or confirmed for this work, or a lesson for next time.
  ["ok lets lock it: one page, socrates project first, drop the bosch internship", [], "Agreed: the resume stays one page, leads with the Socrates project, and the Bosch internship is dropped. I'll keep to that in every revision.", 1],
  ["We're keeping the memory step after the answer, in the background. Don't propose moving it before the answer again.", [], "Understood: the memory step stays after the answer, in the background and invisible, and I won't suggest moving it in front of the answer again.", 1],
  ["The recruiter told me they reject cover letters over 250 words, so keep every letter under that.", [], "Noted: every cover letter for this search stays under 250 words. The last draft was 310, so it needs cutting.", 1],
  ["Final plan: fly to Lisbon on the 12th, train to Porto on the 15th, fly home from Porto on the 19th.", [], "Locked in: Lisbon on the 12th, the train to Porto on the 15th, home from Porto on the 19th. I'll plan the days around that.", 1],
  ["Last time the deploy broke because the .env file wasn't copied to the server. Keep that in mind for future deploys.", [], "Got it: a deploy here first copies .env to the server; missing it is what broke the last one.", 1],
  ["Let's call the feature 'Living line' everywhere, in the code and in the docs.", [], "Agreed: it is called Living line everywhere, in identifiers, UI text and the architecture docs.", 1],
  ["After the mock interview: I ramble on system design. We said I start with requirements, then one diagram, then trade-offs, right?", [], "Yes, that is what we agreed for your system-design answers: requirements first, then a single diagram, then the trade-offs, and stop there.", 1],
  // Not worth recording: small talk, questions answered, opinions, drafts still open, and facts about the user (user memory keeps those).
  ["hey buddy i am back again, whats up", [], "Hey! Not much on my side. What are we working on today?", 0],
  ["What's the difference between TCP and UDP?", [], "TCP is connection-based and guarantees ordered delivery with retransmission; UDP sends independent datagrams with no delivery guarantee, so it is lighter and suits real-time traffic.", 0],
  ["Give me three ideas for my resume summary.", [], "1. Backend engineer who builds agent tooling end to end. 2. Engineer focused on reliable developer tools. 3. Builder of AI coding harnesses with a product eye. Which direction do you like?", 0],
  ["Thanks, that worked!", [], "Great, glad it's sorted.", 0],
  ["what do you think of my resume? honest opinion", [], "Strong project section and clear impact numbers. The summary is generic and the skills list is too long; the education section could move to the end.", 0],
  ["I'm a backend engineer, mostly Go and Postgres.", [], "Thanks, good to know. I'll keep Go and Postgres in mind.", 0],
  ["From now on, always give me the short version first.", [], "Will do: short version first, details after.", 0],
  ["What did we decide about the resume last week?", [], "Last week we settled on one page, the Socrates project first, and dropping the Bosch internship.", 0],
  ["Should I use Postgres or SQLite for this side project?", [], "SQLite if it is single-user and local; Postgres if several people or services will write to it. Which is it?", 0],
  ["Explain how the router works in simple words.", [], "Before Socrates starts working, the router reads your message and picks the goal and task it belongs to, so the right history and notes are loaded.", 0],
  ["Draft an email to my landlord about the heating not working.", [], "Here is a draft: 'Dear Mr. Huber, the heating in my flat has not worked since Monday...' Want it more formal or shorter?", 0],
  ["What's the weather usually like in Vienna in November?", [], "Cold and grey: around 3 to 9 °C, often foggy, with occasional early snow.", 0],
  ["tell me what tools you have access to?", [], "I can read and edit files, run terminal commands, search the web, and look up earlier conversations and memory.", 0],
  ["ok pls try again now", [], "Tried again: it still fails with the same permission error, so the key has not been updated yet.", 0],
  ["yes pls sure", [], "Okay, going ahead with it now.", 0],
  ["good morning! slept badly, so go easy on me today", [], "Good morning! Sorry to hear that. Let's keep it light; what's first?", 0],
  ["Where do we stand on the project?", [], "The routing line is shipped, memory per goal is in, and the next agreed step is phase 2.", 0],
  ["Summarize what we did today.", [], "Today we reviewed the pushes, fixed three caveats, shipped the routing line and split memory per goal and task.", 0],
  ["Which of the three summaries would you pick?", [], "I would pick the second: it is the most concrete. Your call, though.", 0],
  ["Make that email shorter.", [], "Shorter: 'Dear Mr. Huber, the heating has been off since Monday. Could you send someone this week? Thanks.'", 0],
  ["Translate 'see you tomorrow' to German.", [], "'Bis morgen.'", 0],
  ["What time is it in Tokyo right now?", [], "It is 6:12 in the morning in Tokyo.", 0],
  ["can you explain that again but simpler", [], "Sure: the step after the answer writes notes quietly, so the next chat can use them.", 0],
  ["Interesting, I didn't know that.", [], "Most people don't; it is a common surprise.", 0],
  ["Go with option 2 for the resume summary.", [], "Done: the summary is now 'Engineer focused on reliable developer tools', and I'll use it in the other versions too.", 1],
  ["For this project use British spelling in all the docs.", [], "Will do: British spelling throughout this project's docs (colour, organise, behaviour).", 1],
];
const evidence = (calls: Call[]) => calls.map(([tool, input, ok = true], i) => ({ taskId: "t", number: i + 1, handle: `e${i + 1}`, callId: `c${i}`, tool, turnId: "x", input, status: ok ? ("ok" as const) : ("error" as const), result: null, createdAt: "" }));
const workRows: { request: string; p: number; want: number; ms: number; talk: boolean }[] = [];
for (const [request, calls, answer, want] of WORK) {
  const t0 = performance.now();
  const reply = await decider.decide({ state: workState({ request, calls: evidence(calls), answer }), questions: { work: WORK_QUESTION } });
  cost += reply.usage.costUsd ?? 0;
  workRows.push({ request, p: reply.probabilities.work!, want, ms: performance.now() - t0, talk: calls.length === 0 });
}
const workScore = (at: number, rows = workRows) => {
  const positives = rows.filter((r) => r.want === 1), negatives = rows.filter((r) => r.want === 0);
  const found = positives.filter((r) => r.p >= at).length, wrong = negatives.filter((r) => r.p >= at).length;
  return { found, positives: positives.length, wrong, negatives: negatives.length };
};
for (const [label, rows] of [["all", workRows], ["with tool calls", workRows.filter((r) => !r.talk)], ["conversation only", workRows.filter((r) => r.talk)]] as const) {
  console.log(`work, ${label}: ${rows.length} finished turns (${rows.filter((r) => r.want).length} worth recording); at or above  found  wrongly asked`);
  for (const at of [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.85]) {
    const w = workScore(at, [...rows]);
    console.log(`  ${at.toFixed(2).padStart(13)}  ${pct(w.found, w.positives).padStart(6)}  ${`${w.wrong}/${w.negatives}`.padStart(13)}${at === WORK_AT ? " ← shipped" : ""}`);
  }
}
const workMistakes = workRows.filter((r) => (r.p >= WORK_AT) !== (r.want === 1)).map((r) => `  work ${r.p.toFixed(2)} (wanted ${r.want ? "yes" : "no"}): "${r.request.slice(0, 70)}"`);
console.log(workMistakes.length ? `\nDisagreements at the shipped threshold:\n${workMistakes.join("\n")}\n` : "\nNo disagreements at the shipped threshold.\n");

// ── Finished turns: did the user's own words show something lasting about them? (agent-harness.md, "Learning after the turn") ──
/** [request, tool calls, answer, worth remembering about the user 0|1]; asked together with the work question, as in the app. */
const USER_TURNS: WorkCase[] = [
  ...["Remember that I prefer pnpm over npm in all my projects.", "From now on, always give me the short version first.", "I'm a backend engineer, mostly Go and Postgres.", "My daughter Mira turns 7 on 2 June.", "Please never add Co-Authored-By lines to my commits.", "I live in Vienna, so use CET for everything.", "Stop explaining basics, I've been writing typescript for ten years.", "btw my name is Ayush, call me that", "I'm vegetarian, keep that in mind for recipes.", "Don't ask before running the tests, just run them.", "I prefer metric units.", "going forward write commit messages in the imperative mood", "Always run the linter before you tell me it's done.", "i hate it when you ask me three questions at once, ask one at a time"].map((m): WorkCase => [m, [], "Noted, I'll keep that in mind.", 1]),
  ["can you look at the deploy script for my startup's api? we're three people and i do all the backend", [R("deploy.sh"), E("deploy.sh")], "The script copies the build but never restarts the service; I added a systemctl restart at the end.", 1],
  ["help me prep for my TU Wien exam in distributed systems next week", [], "Here is a five-day plan: consensus and Raft first, then replication, then clocks.", 1],
  ["After the mock interview: I ramble on system design. We said I start with requirements, then one diagram, then trade-offs, right?", [], "Yes: requirements first, then a single diagram, then the trade-offs.", 1],
  ...["Fix the failing test in packages/store.", "Run the tests.", "Write a function that reverses a string in Python.", "What's the capital of Australia?", "Explain how cosine similarity works in a vector index.", "Thanks, that worked!", "ok go ahead", "Why is the sky blue?", "Rename the variable foo to bar in this file.", "Show me the diff.", "Can you make that button blue?", "yes please", "What does this error mean: ECONNREFUSED 127.0.0.1:5432?", "Summarize this file.", "Translate 'good morning' into German.", "How do I undo my last git commit?", "Looks good, merge it.", "What time is it in Tokyo?", "Compare React and Vue for this project.", "Let's start the next phase.", "I'm in a hurry right now, keep it short.", "For this one, skip the tests.", "good morning! slept badly, so go easy on me today", "What do you know about me?", "What's the weather usually like in Vienna in November?", "Draft an email to my landlord about the heating not working.", "Give me three ideas for my resume summary.", "Should I use Postgres or SQLite for this side project?"].map((m): WorkCase => [m, [], "Done.", 0]),
  ["what do you think of my resume? honest opinion", [R("Me/resumes/resume.md")], "Your resume shows five years at Siemens as a backend lead and a master's from TU Wien; the summary is generic.", 0],
];
// The user's own finished turns ([request, calls, answer, 0|1], not committed) are scored with the rest.
const userReal = fileURLToPath(new URL("../../../.socrates/evals/decider-user-real.json", import.meta.url));
if (existsSync(userReal)) USER_TURNS.push(...(JSON.parse(readFileSync(userReal, "utf8")) as WorkCase[]));
const userRows: { request: string; p: number; want: number }[] = [];
if (process.env.DECIDER_ONLY !== "work") for (const [request, calls, answer, want] of USER_TURNS) {
  const reply = await decider.decide({ state: workState({ request, calls: evidence(calls), answer }), questions: TURN_QUESTIONS });
  cost += reply.usage.costUsd ?? 0;
  userRows.push({ request, p: reply.probabilities.user!, want });
}
if (userRows.length) {
  const positives = userRows.filter((r) => r.want === 1), negatives = userRows.filter((r) => r.want === 0);
  console.log(`user, ${userRows.length} finished turns (${positives.length} worth remembering about the user); at or above  found  wrongly asked`);
  for (const at of [0.2, 0.3, 0.35, 0.4, 0.5, 0.6]) console.log(`  ${at.toFixed(2).padStart(13)}  ${pct(positives.filter((r) => r.p >= at).length, positives.length).padStart(6)}  ${`${negatives.filter((r) => r.p >= at).length}/${negatives.length}`.padStart(13)}${at === USER_AT ? " ← shipped" : ""}`);
  const wrong = userRows.filter((r) => (r.p >= USER_AT) !== (r.want === 1)).map((r) => `  user ${r.p.toFixed(2)} (wanted ${r.want ? "yes" : "no"}): "${r.request.slice(0, 70)}"`);
  console.log(wrong.length ? `\nDisagreements at the shipped threshold:\n${wrong.join("\n")}\n` : "\nNo disagreements at the shipped threshold.\n");
  // Measured 2026-12-10 (trial log entry 117): 17/17 and 1/29 on the synthetic turns.
  assert.ok(positives.filter((r) => r.p >= USER_AT).length / positives.length >= 0.8, `user: too few turns worth remembering reach ${USER_AT}`);
  assert.ok(negatives.filter((r) => r.p >= USER_AT).length / negatives.length <= 0.1, `user: too many other turns reach ${USER_AT}`);
}

// Measured 2026-10-10 (see docs/memory.md): the floors below leave room under what was measured.
if (!workOnly) {
const saves = score("save", SAVE_AT), recalls = score("recall", RECALL_AT);
assert.ok(saves.recall >= 0.85, `save: only ${pct(saves.found, saves.positives)} of the messages worth saving reach ${SAVE_AT}`);
assert.ok(saves.falsePositives / saves.negatives <= 0.2, `save: ${saves.falsePositives}/${saves.negatives} messages not worth saving reach ${SAVE_AT}`);
assert.ok(recalls.recall >= 0.8, `recall: only ${pct(recalls.found, recalls.positives)} of the messages needing a recall reach ${RECALL_AT}`);
assert.ok(recalls.falsePositives / recalls.negatives <= 0.15, `recall: ${recalls.falsePositives}/${recalls.negatives} messages not needing a recall reach ${RECALL_AT}`);
}
const works = workScore(WORK_AT);
assert.ok(works.found / works.positives >= 0.8, `work: only ${pct(works.found, works.positives)} of the turns worth recording reach ${WORK_AT}`);
// Every finished turn is asked (phase 2), so most are noise: its floor is tighter than the save gate's.
assert.ok(works.wrong / works.negatives <= 0.1, `work: ${works.wrong}/${works.negatives} turns not worth recording reach ${WORK_AT}`);
console.log(`Passed. Total API cost: $${cost.toFixed(8)}.`);
