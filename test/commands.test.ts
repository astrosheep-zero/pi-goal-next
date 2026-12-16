import test from "node:test";
import assert from "node:assert/strict";
import { parseGoalCommand, registerGoalCommands } from "../src/commands.ts";
import { createGoalCommit, type GoalSnapshot } from "../src/goal-commit.ts";
import { createContinuation } from "../src/continuation.ts";
import { transition, type Entry } from "../src/goal.ts";

const goal = { id: "g", objective: "ship", status: "active" as const, tokenBudget: null, maxContinuations: 25, continuationSeq: 0, createdAt: 0, updatedAt: 0, timeUsedSeconds: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unknownMessages: 0 } };
function setup(snapshot: GoalSnapshot | null = { goal, revision: 4 }) {
  const calls: any[] = []; const sent: any[] = []; let kicks = 0; let command: any;
  registerGoalCommands({ registerCommand: (_name, c) => { command = c; } }, {
    goalCommit: { current: () => snapshot, getRevision: () => snapshot?.revision ?? 0, commit: async (intent, revision) => { calls.push({ intent, revision }); const next = transition(snapshot?.goal ?? null, intent); snapshot = next ? { goal: next, revision: revision + 1 } : null; return { kind: "ok", snapshot }; } },
    send: (message, options) => sent.push({ message, options }),
    kick: async () => { kicks++; }
  });
  return { command, calls, sent, kicks: () => kicks, snapshot: () => snapshot };
}

test("parses bare query, token suffixes, and limits; rejects all --flag options", () => {
  assert.deepEqual(parseGoalCommand(""), { kind: "show" });
  assert.deepEqual(parseGoalCommand("budget none"), { kind: "budget", tokenBudget: null });
  assert.deepEqual(parseGoalCommand("budget 200k"), { kind: "budget", tokenBudget: 200000 });
  assert.deepEqual(parseGoalCommand("budget 3m"), { kind: "budget", tokenBudget: 3000000 });
  assert.deepEqual(parseGoalCommand("budget -3k"), { kind: "budget", tokenBudget: null });
  assert.deepEqual(parseGoalCommand("turns 12"), { kind: "turns", value: 12 });
  for (const input of ["help", "HELP", " help "]) assert.deepEqual(parseGoalCommand(input), { kind: "help" }, input);
  for (const input of ["-h", "--help", "?", "usage"]) assert.notEqual(parseGoalCommand(input).kind, "help", input);
  for (const input of ["-h", "--help", "--tokens 200k ship it"]) {
    const parsed = parseGoalCommand(input);
    assert.equal(parsed.kind, "invalid", input);
    assert.match((parsed as { message: string }).message, /^-\S+ is not a \/goal option\. Run \/goal help\.$/, input);
  }
});

test("malformed command arguments warn without creating, editing, or starting a goal", async () => {
  for (const input of ["budget nope", "turns -1", "resume?", "edit"]) {
    const h = setup();
    const notifications: any[] = [];
    const before = h.snapshot();
    const message = await h.command.handler(input, { ui: { notify: (...args: any[]) => notifications.push(args) } });
    assert.match(message, /Invalid.*Usage: \/goal/);
    assert.match(message, /Run \/goal help\.$/, input);
    assert.equal(notifications[0][1], "warning");
    assert.equal(h.calls.length, 0);
    assert.equal(h.sent.length, 0);
    assert.equal(h.kicks(), 0);
    assert.deepEqual(h.snapshot(), before);
  }
  const empty = setup(null);
  assert.match(await empty.command.handler("--tokens 200k work"), /--tokens is not a \/goal option\. Run \/goal help\./);
  assert.equal(empty.snapshot(), null);
  assert.equal(empty.kicks(), 0);
});

test("help lists the whole command surface without mutating or creating a goal", async () => {
  for (const input of ["help", "HELP"]) {
    const h = setup();
    const notifications: any[] = [];
    const before = h.snapshot();
    const message = await h.command.handler(input, { ui: { notify: (...args: any[]) => notifications.push(args) } });
    for (const usage of ["/goal <objective>", "/goal edit <objective>", "/goal budget <N|none>",
      "/goal turns <N>", "/goal pause | resume", "/goal clear", "/goal help", "cumulative"]) {
      assert.ok(message.includes(usage), `${input}: ${usage}`);
    }
    assert.ok(!message.includes("--tokens"), input);
    assert.equal(notifications[0][1], "info", input);
    assert.equal(h.calls.length, 0, input);
    assert.equal(h.sent.length, 0, input);
    assert.equal(h.kicks(), 0, input);
    assert.deepEqual(h.snapshot(), before, input);
  }
  const empty = setup(null);
  assert.match(await empty.command.handler("help"), /\/goal help/);
  assert.equal(empty.snapshot(), null, "help never creates a goal");
  assert.equal(empty.kicks(), 0);
  assert.deepEqual(parseGoalCommand("help me fix the build"), { kind: "create", objective: "help me fix the build" });
});

test("limit-change receipts report totals, retained usage and counter, and unchanged goal status", async () => {
  const h = setup({ goal: { ...goal, status: "budget_limited", tokenBudget: 100, continuationSeq: 25, usage: { ...goal.usage, input: 125 } }, revision: 4 });
  const message = await h.command.handler("budget 200k");
  assert.match(message, /Token budget: 200,000 total/);
  assert.match(message, /125 used · 199,875 left/);
  assert.match(message, /Run \/goal resume\./);
  assert.equal(h.snapshot()!.goal.tokenBudget, 200000);
  assert.equal(h.snapshot()!.goal.usage.input, 125);
  assert.equal(h.kicks(), 0);
  assert.match(await h.command.handler("turns 40"), /Continuation limit: 40 · 25 used · 15 left/);
  assert.equal(h.snapshot()!.goal.continuationSeq, 25);
  assert.equal(h.snapshot()!.goal.status, "budget_limited");
  const resumed = await h.command.handler("resume");
  assert.match(resumed, /Goal resumed\. Continuations 0\/40/);
  assert.match(resumed, /tokens 125 used \/ 200,000/);
  assert.equal(h.snapshot()!.goal.continuationSeq, 0);
});

test("details explain adjusted limits and format hours; commands without a goal warn", async () => {
  const h = setup({ goal: { ...goal, status: "budget_limited", timeUsedSeconds: 3665 }, revision: 4 });
  const details = await h.command.handler("");
  assert.match(details, /Limits cleared\.\nNext: \/goal resume/);
  assert.match(details, /Active time: 1h 1m 5s/);
  const disabled = setup({ goal: { ...goal, status: "budget_limited", maxContinuations: 0 }, revision: 4 });
  assert.match(await disabled.command.handler(""), /Next: \/goal turns <N> above zero/);
  const empty = setup(null);
  const notifications: any[] = [];
  assert.match(await empty.command.handler("budget 100", { ui: { notify: (...args: any[]) => notifications.push(args) } }), /No goal to change.*\/goal <objective>/);
  assert.equal(notifications[0][1], "warning");
  assert.equal(empty.calls.length, 0);
});

test("bare /goal shows budget, usage, continuations, and active time through notify without mutations", async () => {
  const snapshot: GoalSnapshot = { goal: { ...goal, objective: "32k input within 90 seconds", status: "budget_limited", tokenBudget: 1000, continuationSeq: 2, timeUsedSeconds: 90, usage: { input: 700, output: 200, cacheRead: 300, cacheWrite: 50, unknownMessages: 1 } }, revision: 4 };
  const h = setup(snapshot);
  const notifications: any[] = [];
  const message = await h.command.handler("", { ui: { notify: (...args: any[]) => notifications.push(args) } });
  assert.match(message, /Status: budget_limited/);
  assert.match(message, /Objective: 32k input within 90 seconds/);
  assert.match(message, /Limit: token budget/);
  assert.match(message, /Next: \/goal budget <N\|none>, then \/goal resume\./);
  assert.match(message, /Tokens: 1,250 used \/ 1,000 budget · 0 left/);
  assert.match(message, /Input: 700 · Output: 200/);
  assert.match(message, /Cache read: 300 · Cache write: 50/);
    assert.match(message, /Continuations: 2\/25/);
  assert.match(message, /Active time: 1m 30s/);
  assert.match(message, /Unknown usage: 1 message.*incomplete/);
  assert.deepEqual(notifications, [[message, "info"]]);
  assert.equal(h.calls.length, 0);
  assert.equal(h.sent.length, 0);
  assert.equal(h.kicks(), 0);
});

test("bare /goal distinguishes unbounded tokens from exhausted continuations, and shows remaining bounded tokens", async () => {
  const h = setup({ goal: { ...goal, status: "budget_limited", continuationSeq: 25 }, revision: 4 });
  const message = await h.command.handler(" ");
  assert.match(message, /Tokens: 0 used · unlimited budget/);
  assert.match(message, /Limit: continuations/);
  assert.match(message, /Next: \/goal resume/);
    assert.match(message, /Continuations: 25\/25/);
  assert.doesNotMatch(message, /Unknown usage/);
  const bounded = setup({ goal: { ...goal, tokenBudget: 2000, usage: { ...goal.usage, input: 100 } }, revision: 4 });
  assert.match(await bounded.command.handler(""), /1,900 left/);
  assert.match(await setup(null).command.handler(""), /^No active goal\. .*\/goal help/);
  assert.match(await setup({ goal: { ...goal, status: "complete" }, revision: 4 }).command.handler(""), /Status: complete/);
});

test("clear, pause, and resume commit user flows", async () => {
  const { command, calls, kicks } = setup();
  assert.equal(await command.handler("pause"), "Goal paused.");
  assert.deepEqual(calls[0], { intent: { type: "transition", to: "paused", by: "user", userRequest: '"/goal pause"' }, revision: 4 });
  const resumed = await command.handler("resume");
  assert.match(resumed, /Goal resumed\. Continuations 0\/25/);
  assert.match(resumed, /tokens 0 used \/ unlimited/);
  assert.deepEqual(calls[1].intent, { type: "transition", to: "active", by: "user", resetContinuations: true });
  assert.equal(kicks(), 1);
  assert.equal(await command.handler("clear"), "Goal cleared.");
  assert.deepEqual(calls[2].intent, { type: "clear" });
});

for (const status of ["paused", "budget_limited", "blocked", "active"] as const) {
  test(`resume from ${status} renews allowance, sends immediately, and survives replay`, async () => {
    const original = { ...goal, status, continuationSeq: 25, tokenBudget: 100, usage: { ...goal.usage, input: 10, output: 5 } };
    const entries: Entry[] = [{ type: "goal.created", version: 1, seq: 1, goal: original }];
    const store = { readBranch: () => entries, append: (e: Entry) => { entries.push(e); } };
    const goalCommit = createGoalCommit(store);
    const sent: any[] = [];
    const continuation = createContinuation({ getSnapshot: goalCommit.current, commit: goalCommit.commit, send: (m) => sent.push(m), isIdle: () => true, hasPendingMessages: () => false, buildPrompt: () => "continue" });
    let command: any;
    registerGoalCommands({ registerCommand: (_name, c) => { command = c; } }, { goalCommit, send: () => {}, kick: continuation.onSettled });
    const resumed = await command.handler("resume");
    assert.match(resumed, /Continuations 0\/25/);
    assert.match(resumed, /tokens 15 used \/ 100/);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].details.seq, 1);
    const restored = createGoalCommit(store).current()!.goal;
    assert.deepEqual(restored, { ...original, status: "active", continuationSeq: 1 });
    assert.equal(entries.length, 3);
  });
}

test("exhausted token budget prevents resume until the cap is removed", async () => {
  const h = setup({ goal: { ...goal, status: "budget_limited", tokenBudget: 10, usage: { ...goal.usage, input: 10 } }, revision: 4 });
  assert.match(await h.command.handler("resume"), /budget exhausted \(10\/10\)/);
  assert.equal(h.calls.length, 0);
  assert.equal(h.kicks(), 0);
  await h.command.handler("budget -7");
  assert.equal(h.snapshot()!.goal.tokenBudget, null);
  assert.equal(h.snapshot()!.goal.usage.input, 10);
  assert.equal(h.snapshot()!.goal.status, "budget_limited");
  await h.command.handler("resume");
  assert.equal(h.snapshot()!.goal.status, "active");
  assert.equal(h.kicks(), 1);
});

test("zero continuation allowance refuses resume explicitly", async () => {
  const h = setup({ goal: { ...goal, maxContinuations: 0 }, revision: 4 });
  assert.match(await h.command.handler("resume"), /continuation limit is 0/);
  assert.equal(h.calls.length, 0);
  assert.equal(h.kicks(), 0);
});

test("objective updates echo the stored objective as a bounded one-line preview", async () => {
  const h = setup({ goal: { ...goal, status: "paused" }, revision: 4 });
  assert.equal(await h.command.handler("line one\n  line two"), "Goal updated.\nline one line two");
  const long = "word ".repeat(80).trim();
  const receipt = await h.command.handler(long);
  const [headline, preview] = receipt.split("\n");
  assert.equal(headline, "Goal updated.");
  assert.equal(preview.length, 161, "the preview is bounded");
  assert.ok(preview.endsWith("…"));
  assert.equal(h.snapshot()!.goal.objective, long, "the stored objective keeps the full text");
  assert.equal(await h.command.handler("edit short new"), "Goal updated.\nshort new");
});

test("create kicks; bare create with an unfinished active goal updates the objective in place and steers", async () => {
  const created = setup(null);
  assert.equal(await created.command.handler("brand new"), "Goal created.\nbrand new");
  assert.equal(created.kicks(), 1);
  assert.equal(created.sent.length, 0);
  const initial = { ...goal, tokenBudget: 5000, maxContinuations: 7, status: "active" as const, usage: { ...goal.usage, input: 12, output: 3 } };
  const updated = setup({ goal: initial, revision: 4 });
  assert.equal(await updated.command.handler("revised"), "Goal updated.\nrevised");
  assert.deepEqual(updated.calls[0].intent, { type: "update_objective", objective: "revised" });
  assert.equal(updated.calls.length, 1);
  assert.equal(updated.kicks(), 0);
  assert.equal(updated.sent.length, 1);
  assert.equal(updated.sent[0].message.customType, "pi-goal-next/objective_updated");
  assert.deepEqual(updated.sent[0].message.details, { goalId: "g" });
  assert.deepEqual(updated.sent[0].options, { triggerTurn: true });
});

for (const status of ["paused", "blocked", "budget_limited"] as const) {
  test(`objective update on ${status} goal preserves status and does not wake the model`, async () => {
    for (const raw of ["revised", "edit revised"]) {
      const h = setup({ goal: { ...goal, status, tokenBudget: 5000 }, revision: 4 });
      assert.equal(await h.command.handler(raw), "Goal updated.\nrevised");
      assert.equal(h.snapshot()!.goal.objective, "revised");
      assert.equal(h.snapshot()!.goal.status, status);
      assert.equal(h.snapshot()!.goal.tokenBudget, 5000);
      assert.equal(h.sent.length, 0, raw);
      assert.equal(h.kicks(), 0, raw);
    }
  });
}

test("edit refuses a completed goal without mutating or waking the model", async () => {
  const h = setup({ goal: { ...goal, status: "complete" as const }, revision: 4 });
  const notifications: any[] = [];
  const message = await h.command.handler("edit revised", { ui: { notify: (...args: any[]) => notifications.push(args) } });
  assert.match(message, /Cannot edit: goal is complete/);
  assert.equal(notifications[0][1], "warning");
  assert.equal(h.calls.length, 0);
  assert.equal(h.sent.length, 0);
  assert.equal(h.kicks(), 0);
  assert.equal(h.snapshot()!.goal.objective, "ship");
});

test("create with a complete goal starts a fresh goal", async () => {
  const h = setup({ goal: { ...goal, status: "complete" as const }, revision: 4 });
  assert.equal(await h.command.handler("next mission"), "Goal created.\nnext mission");
  assert.equal(h.calls[0].intent.type, "create");
  assert.equal(h.kicks(), 1);
});

test("clear then recreate uses the accumulated revision", async () => {
  const entries: Entry[] = [{ type: "goal.created", version: 1, seq: 1, goal }];
  const goalCommit = createGoalCommit({ readBranch: () => entries, append: entry => { entries.push(entry); } });
  let command: any;
  registerGoalCommands({ registerCommand: (_name, c) => { command = c; } }, { goalCommit, send: () => {}, kick: async () => {} });
  assert.equal(await command.handler("clear"), "Goal cleared.");
  assert.equal(await command.handler("new objective"), "Goal created.\nnew objective");
  assert.equal(goalCommit.current()?.goal.objective, "new objective");
  assert.deepEqual(entries.map(entry => entry.type), ["goal.created", "goal.cleared", "goal.created"]);
});

test("edit command updates the objective in place and replays through the store", async () => {
  const initial = { ...goal, tokenBudget: 80, maxContinuations: 6, status: "paused" as const, usage: { ...goal.usage, input: 30, output: 7 } };
  const entries: Entry[] = [{ type: "goal.created", version: 1, seq: 1, goal: initial }];
  const store = { readBranch: () => entries, append: (entry: Entry) => { entries.push(entry); } };
  const goalCommit = createGoalCommit(store);
  let command: any;
  registerGoalCommands({ registerCommand: (_name, c) => { command = c; } }, { goalCommit, send: () => {}, kick: async () => {} });
  assert.equal(await command.handler("edit revised"), "Goal updated.\nrevised");
  assert.deepEqual(entries.map(entry => entry.type), ["goal.created", "goal.objective_updated"]);
  const replayed = createGoalCommit(store).current()!.goal;
  assert.equal(replayed.objective, "revised");
  assert.equal(replayed.id, initial.id);
  assert.equal(replayed.status, "paused");
  assert.equal(replayed.tokenBudget, 80);
  assert.equal(replayed.maxContinuations, 6);
  assert.equal(replayed.usage.input, 30);
  assert.equal(replayed.usage.output, 7);
});

test("in-place update append failure leaves the old goal and objective", async () => {
  const initial = { ...goal, tokenBudget: 80, maxContinuations: 6 };
  const entries: Entry[] = [{ type: "goal.created", version: 1, seq: 1, goal: initial }];
  const goalCommit = createGoalCommit({ readBranch: () => entries, append: async () => { throw new Error("disk full"); } });
  let command: any;
  registerGoalCommands({ registerCommand: (_name, c) => { command = c; } }, { goalCommit, send: () => {}, kick: async () => {} });
  const notifications: any[] = [];
  assert.match(await command.handler("edit revised", { ui: { notify: (...args: any[]) => notifications.push(args) } }), /Goal update failed: disk full/);
  assert.equal(notifications[0][1], "error");
  assert.equal(goalCommit.current()!.goal.objective, "ship");
  assert.equal(entries.length, 1);
});
