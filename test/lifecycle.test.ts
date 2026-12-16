import assert from "node:assert/strict";
import test from "node:test";
import { createGoalCommit } from "../src/goal-commit.ts";
import { createAccounting } from "../src/accounting.ts";
import { createContinuation } from "../src/continuation.ts";
import { registerLifecycle } from "../src/lifecycle.ts";
import { createGoalClock } from "../src/clock.ts";
import { createFakePi } from "./support/fake-pi.ts";

for (const status of ["complete", "paused", "blocked"] as const) {
  test(`usage retains the completing run but excludes later ${status} conversations`, async () => {
    const h = setup();
    await h.goalCommit.commit({ type: "create", id: "g", objective: "work" }, 0);
    await h.fake.emit("agent_start");
    await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "toolUse", usage: { input: 10 } } });
    await h.goalCommit.commit({ type: "transition", to: status, by: "user", userRequest: "stop" }, h.goalCommit.current().revision);
    await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { input: 5 } } });
    await h.fake.emit("agent_settled");
    assert.equal(h.goalCommit.current().goal.usage.input, 15);
    await h.fake.emit("agent_start");
    await h.fake.emit("message_start", { message: { role: "user" } });
    await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { input: 100 } } });
    await h.fake.emit("agent_settled");
    assert.equal(h.goalCommit.current().goal.usage.input, 15);
  });
}

test("goal created by a tool owns subsequent messages in the same run", async () => {
  const h = setup();
  await h.fake.emit("agent_start");
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "toolUse", usage: { input: 100 } } });
  await h.goalCommit.commit({ type: "create", id: "g", objective: "work" }, 0);
  await h.fake.emit("message_end", { message: { role: "toolResult", usage: { input: 2 } } });
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { input: 3 } } });
  assert.equal(h.goalCommit.current().goal.usage.input, 5);
});

test("replacement goal does not inherit usage from the old running goal", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "old", objective: "work" }, 0);
  await h.fake.emit("agent_start");
  await h.goalCommit.commit({ type: "replace", id: "new", objective: "new work" }, h.goalCommit.current().revision);
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { input: 100 } } });
  assert.equal(h.goalCommit.current().goal.usage.input, 0);
  await h.fake.emit("agent_start");
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { input: 7 } } });
  assert.equal(h.goalCommit.current().goal.usage.input, 7);
});

for (const status of ["active", "paused", "complete"] as const) {
  test(`compaction retains Pi's default summary for ${status} goals`, async () => {
    const h = setup();
    await h.goalCommit.commit({ type: "create", id: "g", objective: "work" }, 0);
    if (status !== "active") await h.goalCommit.commit({ type: "transition", to: status, by: "user", userRequest: "stop" }, h.goalCommit.current().revision);
    const result = await h.fake.emit("session_before_compact", { preparation: { firstKeptEntryId: "tail", tokensBefore: 100000 } });
    assert.equal(result, undefined);
  });
}

test("usage retry cannot migrate to a concurrently replaced goal", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "old", objective: "work" }, 0);
  await h.fake.emit("agent_start");
  const original = h.goalCommit.commit;
  let replaced = false;
  h.goalCommit.commit = async (intent: any, revision: number) => {
    if (intent.type === "usage" && !replaced) {
      replaced = true;
      await original({ type: "replace", id: "new", objective: "new work" }, revision);
      return { kind: "conflict", snapshot: h.goalCommit.current() };
    }
    return original(intent, revision);
  };
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { input: 100 } } });
  assert.equal(h.goalCommit.current().goal.id, "new");
  assert.equal(h.goalCommit.current().goal.usage.input, 0);
});

test("explicit resume during an unrelated run starts accounting subsequent output", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "g", objective: "work" }, 0);
  await h.goalCommit.commit({ type: "transition", to: "paused", by: "user", userRequest: "pause" }, h.goalCommit.current().revision);
  await h.fake.emit("agent_start");
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "toolUse", usage: { input: 100 } } });
  await h.goalCommit.commit({ type: "transition", to: "active", by: "user", resetContinuations: true }, h.goalCommit.current().revision);
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { input: 5 } } });
  assert.equal(h.goalCommit.current().goal.usage.input, 5);
});

test("paused-start run cannot claim a replacement goal", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "old", objective: "work" }, 0);
  await h.goalCommit.commit({ type: "transition", to: "paused", by: "user", userRequest: "pause" }, h.goalCommit.current().revision);
  await h.fake.emit("agent_start");
  await h.goalCommit.commit({ type: "replace", id: "new", objective: "new work" }, h.goalCommit.current().revision);
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { input: 100 } } });
  assert.equal(h.goalCommit.current().goal.usage.input, 0);
});

test("failed usage persistence retries at settlement and records once", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "g", objective: "work" }, 0);
  await h.fake.emit("agent_start");
  const original = h.goalCommit.commit;
  let fail = true;
  h.goalCommit.commit = async (intent: any, revision: number) => intent.type === "usage" && fail ? { kind: "error", error: new Error("disk") } : original(intent, revision);
  const message = { role: "assistant", stopReason: "stop", usage: { input: 7 } };
  await h.fake.emit("message_end", { message });
  await h.fake.emit("agent_settled");
  assert.equal(h.fake.sentMessages.length, 0);
  assert.equal(h.goalCommit.current().goal.usage.input, 0);
  fail = false;
  await h.fake.emit("agent_settled");
  assert.equal(h.goalCommit.current().goal.usage.input, 7);
  await h.fake.emit("message_end", { message });
  assert.equal(h.goalCommit.current().goal.usage.input, 7);
});

function setup(entries: any[] = [], now: () => number = Date.now) {
  const fake = createFakePi(entries);
  const store = { readBranch: () => fake.ctx.sessionManager.getBranch().filter((e: any) => e.type === "custom").map((e: any) => e.data), append: (entry: any) => fake.pi.appendEntry("pi-goal-next", entry) };
  let committed = createGoalCommit(store);
  const goalCommit: any = { current: () => committed.current(), commit: (i: any, r: number) => committed.commit(i, r), subscribe: (fn: any) => committed.subscribe(fn) };
  const accounting = createAccounting();
  const clock = createGoalClock(now);
  const continuation = createContinuation({
    getSnapshot: goalCommit.current, commit: (i, r) => goalCommit.commit(i, r),
    send: (m, o) => fake.pi.sendMessage(m, o), isIdle: fake.pi.isIdle, hasPendingMessages: fake.pi.hasPendingMessages, buildPrompt: () => "continue"
  });
  registerLifecycle(fake.pi, { goalCommit, accounting, clock, continuation, send: (m: any, o: any) => fake.pi.sendMessage(m, o), rebuild: () => { committed = createGoalCommit(store); } });
  return { fake, goalCommit, accounting, clock };
}

for (const stopReason of ["error", "aborted", "toolUse", undefined]) {
  test(`current ${stopReason} after prior stop cannot trigger automatic work`, async () => {
    const h = setup();
    await h.goalCommit.commit({ type: "create", id: "g", objective: "work", maxContinuations: 0 }, 0);
    h.fake.state.branch.push({ type: "message", id: "previous", message: { role: "assistant", stopReason: "stop", usage: { input: 99 } } });
    await h.fake.emit("message_end", { message: { role: "assistant", stopReason, usage: { input: 3 } } });
    await h.fake.emit("agent_settled");
    assert.equal(h.fake.sentMessages.length, 0);
    assert.equal(h.goalCommit.current().goal.usage.input, 3);
  });
}

test("settlement requires a fresh completion and is consumed once", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "g", objective: "work" }, 0);
  await h.fake.emit("agent_settled");
  assert.equal(h.fake.sentMessages.length, 0);
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop" } });
  await h.fake.emit("agent_settled");
  await h.fake.emit("agent_settled");
  assert.equal(h.fake.sentMessages.length, 1);
  await h.fake.emit("agent_start");
  await h.fake.emit("agent_settled");
  assert.equal(h.fake.sentMessages.length, 1);
});

for (const maxContinuations of [0, 25]) {
  test(`input during commit prevents automatic send (limit ${maxContinuations})`, async () => {
    const h = setup();
    await h.goalCommit.commit({ type: "create", id: "g", objective: "work" }, 0);
    await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop" } });
    await h.goalCommit.commit({ type: "limit_config", tokenBudget: null, maxContinuations }, h.goalCommit.current().revision);
    const original = h.goalCommit.commit;
    let intercepted = false;
    h.goalCommit.commit = async (intent: any, revision: number) => {
      const result = await original(intent, revision);
      if (!intercepted) {
        intercepted = true;
        // Pi has delivered input, but hasn't queued it or started its run yet.
        await h.fake.emit("input", { source: "rpc" });
      }
      return result;
    };
    await h.fake.emit("agent_settled");
    assert.ok(intercepted);
    assert.equal(h.fake.sentMessages.length, 0);
  });
}

test("input preflight prevents old completion from sending before user message starts", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "g", objective: "work" }, 0);
  await h.fake.emit("input", { source: "rpc" });
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop" } });
  await h.fake.emit("agent_settled");
  assert.equal(h.fake.sentMessages.length, 0);
  await h.fake.emit("message_start", { message: { role: "user" } });
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop" } });
  await h.fake.emit("agent_settled");
  assert.equal(h.fake.sentMessages.length, 1);
});

test("replays goal lifecycle: usage is journaled and completion remains final", async () => {
  const h = setup();
  await h.fake.emit("session_start");
  let s = h.goalCommit.current();
  await h.goalCommit.commit({ type: "create", id: "g", objective: "ship" }, s?.revision ?? 0);
  h.fake.state.branch.push({ id: "m1", role: "assistant", usage: { input: 3, output: 5 } });
  await h.fake.emit("message_end", { message: { id: "m1", role: "assistant", usage: { input: 3, output: 5 } } });
  s = h.goalCommit.current();
  assert.equal(s?.goal.usage.output, 5);
  await h.goalCommit.commit({ type: "transition", to: "complete", by: "agent" }, s!.revision);
  await h.fake.emit("agent_settled");
  assert.equal(h.goalCommit.current()?.goal.status, "complete");
});

test("message_end uses current event before persistence, never previous branch usage", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "g", objective: "ship" }, 0);
  h.fake.state.branch.push({ id: "m1", role: "assistant", usage: { input: 7, output: 2 } });
  await h.fake.emit("message_end", { message: { role: "assistant", usage: { input: 11, output: 9 } } });
  assert.equal(h.goalCommit.current()?.goal.usage.input, 11);
  assert.equal(h.goalCommit.current()?.goal.usage.output, 9);
});

test("usage commit retries a conflict", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "g", objective: "ship" }, 0);
  h.fake.state.branch.push({ id: "m1", role: "assistant", usage: { input: 3, output: 4 } });
  const original = h.goalCommit.commit;
  let conflicted = false;
  h.goalCommit.commit = async (intent: any, revision: number) => { if (!conflicted && intent.type === "usage") { conflicted = true; return { kind: "conflict", snapshot: h.goalCommit.current() }; } return original(intent, revision); };
  await h.fake.emit("message_end", { message: { id: "m1", role: "assistant", usage: { input: 3, output: 4 } } });
  assert.equal(h.goalCommit.current()?.goal.usage.output, 4);
});

test("session_start keeps a restored active goal active (Codex auto-reactivation)", async () => {
  const h = setup();
  const seed = createGoalCommit({ readBranch: () => [], append: () => undefined });
  await seed.commit({ type: "create", id: "restored", objective: "resume me" }, 0);
  const entry = (seed as any).current().goal;
  h.fake.state.branch.push({ type: "custom", customType: "pi-goal-next", data: { type: "goal.created", version: 1, seq: 1, goal: entry } });
  await h.fake.emit("session_start");
  assert.equal(h.goalCommit.current()?.goal.status, "active");
});

test("tree invalidates and rebuilds against the selected branch", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "a", objective: "branch a" }, 0);
  await h.fake.emit("session_before_tree");
  h.fake.createBranchedState([]);
  await h.fake.emit("input", { source: "extension" });
  assert.equal(h.goalCommit.current(), null);
});

test("user input blocks continuation and stale generation is accepted without another send", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "g", objective: "work" }, 0);
  h.fake.setPendingMessages(true);
  await h.fake.emit("input", { source: "user" });
  await h.fake.emit("agent_settled");
  assert.equal(h.fake.sentMessages.length, 0);
  h.fake.setPendingMessages(false);
  await h.fake.emit("session_before_tree");
  await h.fake.emit("message_start", { message: { role: "custom", customType: "pi-goal-next/continuation", details: { goalId: "g", generation: 0 } } });
  assert.equal(h.fake.sentMessages.length, 0);
});

test("error turn skips continuation; a later normal turn recovers", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "g", objective: "work" }, 0);
  h.fake.state.branch.push({ id: "m1", role: "assistant", usage: { input: 1 }, stopReason: "error" });
  await h.fake.emit("message_end", { message: { id: "m1", role: "assistant", usage: { input: 1 }, stopReason: "error" } });
  await h.fake.emit("agent_settled");
  assert.equal(h.fake.sentMessages.length, 0);
  h.fake.state.branch.push({ id: "m2", role: "assistant", usage: { input: 2, output: 3 }, stopReason: "stop" });
  await h.fake.emit("message_end", { message: { id: "m2", role: "assistant", usage: { input: 2, output: 3 }, stopReason: "stop" } });
  await h.fake.emit("agent_settled");
  assert.equal(h.fake.sentMessages.length, 1);
  assert.equal(h.fake.sentMessages[0].message.customType, "pi-goal-next/continuation");
});

test("aborted turn skips continuation", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "g", objective: "work" }, 0);
  h.fake.state.branch.push({ id: "m1", role: "assistant", usage: { input: 1 }, stopReason: "aborted" });
  await h.fake.emit("message_end", { message: { id: "m1", role: "assistant", usage: { input: 1 }, stopReason: "aborted" } });
  await h.fake.emit("agent_settled");
  assert.equal(h.fake.sentMessages.length, 0);
});

test("settled abort after normal output retries accounting but consumes continuation authorization", async () => {
  let now = 0;
  const h = setup([], () => now);
  await h.goalCommit.commit({ type: "create", id: "g", objective: "work" }, 0);
  await h.fake.emit("agent_start"); // No captured signal: the event must be sufficient.
  const original = h.goalCommit.commit;
  let fail = true;
  h.goalCommit.commit = async (intent: any, revision: number) => intent.type === "usage" && fail ? { kind: "error", error: new Error("disk") } : original(intent, revision);
  now = 3000;
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { input: 7 } } });
  fail = false;
  await h.fake.emit("agent_settled", { aborted: true });
  assert.equal(h.goalCommit.current().goal.usage.input, 7);
  assert.equal(h.goalCommit.current().goal.timeUsedSeconds, 3);
  assert.equal(h.goalCommit.current().goal.status, "active");
  assert.equal(h.fake.sentMessages.length, 0);
  await h.fake.emit("agent_settled"); // A duplicate cannot reuse the old completion.
  assert.equal(h.fake.sentMessages.length, 0);
  await h.fake.emit("agent_start");
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { input: 2 } } });
  await h.fake.emit("agent_settled");
  assert.equal(h.fake.sentMessages.length, 1);
});

test("settled abort after normal output suppresses budget steering without losing usage", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "g", objective: "work", tokenBudget: 5 }, 0);
  await h.fake.emit("agent_start");
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { input: 7 } } });
  await h.fake.emit("agent_settled", { aborted: true });
  assert.equal(h.goalCommit.current().goal.usage.input, 7);
  assert.equal(h.goalCommit.current().goal.status, "budget_limited");
  assert.equal(h.fake.sentMessages.length, 0);
  await h.fake.emit("agent_settled");
  assert.equal(h.fake.sentMessages.length, 0);
  await h.fake.emit("agent_start");
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { input: 1 } } });
  await h.fake.emit("agent_settled");
  assert.equal(h.fake.sentMessages.length, 0); // A later plain reply must not start a closure run either.
});

test("signal abort during continuation commit still prevents send", async () => {
  const h = setup();
  const controller = new AbortController();
  h.fake.ctx.signal = controller.signal;
  await h.goalCommit.commit({ type: "create", id: "g", objective: "work" }, 0);
  await h.fake.emit("agent_start");
  h.fake.ctx.signal = undefined; // Pi clears the current signal at idle.
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { input: 1 } } });
  const original = h.goalCommit.commit;
  h.goalCommit.commit = async (intent: any, revision: number) => {
    const result = await original(intent, revision);
    if (intent.type === "continuation_sent") controller.abort();
    return result;
  };
  await h.fake.emit("agent_settled", { aborted: false });
  assert.equal(controller.signal.aborted, true);
  assert.equal(h.fake.sentMessages.length, 0);
});

test("wrapped session entries preserve identity, usage, and cancellation", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "g", objective: "ship", tokenBudget: 5 }, 0);
  const message = { role: "assistant", usage: { input: 5, output: 2 }, stopReason: "aborted" };
  h.fake.state.branch.push({ type: "message", id: "outer-id", message });
  await h.fake.emit("message_end", { message });
  await h.fake.emit("message_end", { message });
  assert.equal(h.goalCommit.current()?.goal.usage.input, 5);
  assert.equal(h.goalCommit.current()?.goal.usage.output, 2);
  await h.fake.emit("agent_settled");
  assert.equal(h.fake.sentMessages.length, 0);
});

for (const status of ["paused", "blocked", "complete"] as const) {
  test(`${status} goal remains unchanged at continuation limit`, async () => {
    const h = setup();
    await h.goalCommit.commit({ type: "create", id: "g", objective: "ship", maxContinuations: 0 }, 0);
    await h.goalCommit.commit({ type: "transition", to: status, by: "user", userRequest: "stop" }, h.goalCommit.current().revision);
    await h.fake.emit("agent_settled");
    assert.equal(h.goalCommit.current()?.goal.status, status);
    assert.equal(h.fake.sentMessages.length, 0);
  });
}

for (const stopReason of ["aborted", "error"]) {
  test(`${stopReason} at continuation limit sends no budget prompt`, async () => {
    const h = setup();
    await h.goalCommit.commit({ type: "create", id: "g", objective: "ship", maxContinuations: 0 }, 0);
    const message = { role: "assistant", usage: { input: 0, output: 0 }, stopReason };
    h.fake.state.branch.push({ type: "message", id: "outer", message });
    await h.fake.emit("message_end", { message });
    await h.fake.emit("agent_settled");
    assert.equal(h.fake.sentMessages.length, 0);
  });
}

test("token budget flip steers once at tool completion, accounts nested usage and never starts a closure run", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "g", objective: "ship", tokenBudget: 5 }, 0);
  h.fake.setIdle(false);
  await h.fake.emit("agent_start");
  await h.fake.emit("message_end", { message: { role: "assistant", usage: { input: 3 }, stopReason: "toolUse" } });
  assert.equal(h.fake.sentMessages.length, 0);
  await h.fake.emit("message_end", { message: { role: "toolResult", toolName: "bash", usage: { input: 2 } } });
  assert.equal(h.goalCommit.current()?.goal.status, "budget_limited");
  assert.equal(h.fake.sentMessages.length, 1);
  assert.match(h.fake.sentMessages[0].message.content, /has reached its token budget/);
  assert.match(h.fake.sentMessages[0].message.content, /Tokens used: 5/);
  assert.deepEqual(h.fake.sentMessages[0].options, { triggerTurn: true, deliverAs: "steer" });
  await h.fake.emit("message_end", { message: { role: "toolResult", toolName: "read", usage: { input: 1 } } });
  await h.fake.emit("message_end", { message: { role: "assistant", usage: { input: 7 }, stopReason: "stop" } });
  h.fake.setIdle(true);
  await h.fake.emit("agent_settled");
  await h.fake.emit("agent_settled");
  assert.equal(h.fake.sentMessages.length, 1);
  assert.equal(h.goalCommit.current()?.goal.usage.input, 13);
});

test("input during a tool usage commit fences the current-run budget steer", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "g", objective: "work", tokenBudget: 5 }, 0);
  h.fake.setIdle(false);
  await h.fake.emit("agent_start");
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "toolUse", usage: { input: 3 } } });
  const original = h.goalCommit.commit;
  h.goalCommit.commit = async (intent: any, revision: number) => {
    const result = await original(intent, revision);
    if (intent.type === "usage") await h.fake.emit("input", { source: "rpc" });
    return result;
  };
  await h.fake.emit("message_end", { message: { role: "toolResult", toolName: "bash", usage: { input: 2 } } });
  assert.equal(h.goalCommit.current()?.goal.usage.input, 5);
  assert.equal(h.fake.sentMessages.length, 0);
});

test("failed tool usage persistence suppresses steering until a later tool result retries successfully", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "g", objective: "work", tokenBudget: 5 }, 0);
  h.fake.setIdle(false);
  await h.fake.emit("agent_start");
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "toolUse", usage: { input: 3 } } });
  const original = h.goalCommit.commit;
  let fail = true;
  h.goalCommit.commit = async (intent: any, revision: number) => intent.type === "usage" && fail
    ? { kind: "error", error: new Error("disk") } : original(intent, revision);
  await h.fake.emit("message_end", { message: { role: "toolResult", toolName: "bash", usage: { input: 2 } } });
  assert.equal(h.goalCommit.current()?.goal.status, "active");
  assert.equal(h.fake.sentMessages.length, 0);
  fail = false;
  await h.fake.emit("message_end", { message: { role: "toolResult", toolName: "read", usage: {} } });
  assert.equal(h.goalCommit.current()?.goal.usage.input, 5);
  assert.equal(h.fake.sentMessages.length, 1);
  assert.deepEqual(h.fake.sentMessages[0].options, { triggerTurn: true, deliverAs: "steer" });
});

test("replaced goal cannot receive a stale tool result budget steer", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "old", objective: "work", tokenBudget: 5 }, 0);
  h.fake.setIdle(false);
  await h.fake.emit("agent_start");
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "toolUse", usage: { input: 5 } } });
  await h.goalCommit.commit({ type: "replace", id: "new", objective: "new work" }, h.goalCommit.current().revision);
  await h.fake.emit("message_end", { message: { role: "toolResult", toolName: "bash", usage: { input: 100 } } });
  assert.equal(h.fake.sentMessages.length, 0);
  assert.equal(h.goalCommit.current()?.goal.usage.input, 0);
});

test("verdict-commit budget flip steers exactly once", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "g", objective: "ship", maxContinuations: 0 }, 0);
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { input: 1 } } });
  await h.fake.emit("agent_settled");
  assert.equal(h.goalCommit.current()?.goal.status, "budget_limited");
  const steers = () => h.fake.sentMessages.filter((m: any) => m.message.customType === "pi-goal-next/budget_limit");
  assert.equal(steers().length, 1);
  assert.match(steers()[0].message.content, /automatic continuation limit, not its token budget/);
  assert.match(steers()[0].message.content, /Automatic continuations used: 0\/0/);
  assert.doesNotMatch(steers()[0].message.content, /has reached its token budget/);
  await h.fake.emit("agent_settled");
  assert.equal(steers().length, 1);
});

test("adjusted limits awaiting resume do not send a false token-exhaustion closure", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "g", objective: "ship", tokenBudget: 5 }, 0);
  await h.goalCommit.commit({ type: "usage", input: 5 }, h.goalCommit.current()!.revision);
  await h.goalCommit.commit({ type: "limit_config", tokenBudget: 100, maxContinuations: 32 }, h.goalCommit.current()!.revision);
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { input: 1 } } });
  await h.fake.emit("agent_settled");
  assert.equal(h.goalCommit.current()!.goal.status, "budget_limited");
  assert.equal(h.fake.sentMessages.length, 0);
});

test("active run journals accrued wall-clock time on its first usage commit", async () => {
  let now = 0;
  const h = setup([], () => now);
  await h.goalCommit.commit({ type: "create", id: "g", objective: "work" }, 0);
  await h.fake.emit("agent_start");
  now = 3000;
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { input: 1 } } });
  const usage = () => h.fake.state.branch.filter((e: any) => e.type === "custom" && e.data.type === "goal.usage").map((e: any) => e.data);
  assert.equal(usage().at(-1).seconds, 3);
  assert.equal(h.goalCommit.current().goal.timeUsedSeconds, 3);

  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { input: 2 } } });
  assert.equal(usage().at(-1).seconds, 0);
  assert.equal(h.goalCommit.current().goal.timeUsedSeconds, 3);
});

test("paused gaps are excluded after subscribed pause and resume commits", async () => {
  let now = 0;
  const h = setup([], () => now);
  await h.goalCommit.commit({ type: "create", id: "g", objective: "work" }, 0);
  await h.goalCommit.commit({ type: "transition", to: "paused", by: "user", userRequest: "pause" }, h.goalCommit.current().revision);
  now = 10000;
  await h.goalCommit.commit({ type: "transition", to: "active", by: "user", resetContinuations: true }, h.goalCommit.current().revision);
  now = 12800;
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { input: 1 } } });
  assert.equal(h.goalCommit.current().goal.timeUsedSeconds, 2);
});

test("user message_start journals idle active time without token usage", async () => {
  let now = 0;
  const h = setup([], () => now);
  await h.goalCommit.commit({ type: "create", id: "g", objective: "work" }, 0);
  now = 2200;
  await h.fake.emit("message_start", { message: { role: "user" } });
  const entry = h.fake.state.branch.findLast((e: any) => e.type === "custom" && e.data.type === "goal.usage")?.data;
  assert.equal(entry.seconds, 2);
  assert.deepEqual({ input: entry.input, output: entry.output, cacheRead: entry.cacheRead, cacheWrite: entry.cacheWrite, unknownMessages: entry.unknownMessages }, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unknownMessages: 0 });
  assert.equal(h.goalCommit.current().goal.timeUsedSeconds, 2);
});

test("failed usage persistence keeps the full clock delta for retry", async () => {
  let now = 0;
  const h = setup([], () => now);
  await h.goalCommit.commit({ type: "create", id: "g", objective: "work" }, 0);
  await h.fake.emit("agent_start");
  now = 4100;
  const original = h.goalCommit.commit;
  let fail = true;
  h.goalCommit.commit = async (intent: any, revision: number) => intent.type === "usage" && fail ? { kind: "error", error: new Error("disk") } : original(intent, revision);
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { input: 1 } } });
  assert.equal(h.goalCommit.current().goal.timeUsedSeconds, 0);
  fail = false;
  await h.fake.emit("agent_settled");
  assert.equal(h.goalCommit.current().goal.timeUsedSeconds, 4);
  const usage = h.fake.state.branch.filter((e: any) => e.type === "custom" && e.data.type === "goal.usage").map((e: any) => e.data);
  assert.equal(usage.at(-1).seconds, 4);
});

test("budget-limit steering prompt reports accumulated wall-clock time", async () => {
  let now = 0;
  const h = setup([], () => now);
  await h.goalCommit.commit({ type: "create", id: "g", objective: "work", tokenBudget: 5 }, 0);
  await h.fake.emit("agent_start");
  now = 2500;
  h.fake.setIdle(false);
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "toolUse", usage: { input: 5 } } });
  await h.fake.emit("message_end", { message: { role: "toolResult", toolName: "bash", usage: {} } });
  const prompt = h.fake.sentMessages.find((m: any) => m.message.customType === "pi-goal-next/budget_limit");
  assert.match(prompt.message.content, /Time spent pursuing goal: 2 seconds/);
});

test("limit steering re-arms after /goal resume for subsequent continuation or token limits", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "g", objective: "ship", maxContinuations: 1, tokenBudget: 100 }, 0);
  // First stretch: exhaust continuation limit (1/1).
  await h.goalCommit.commit({ type: "continuation_sent", generation: 0 }, h.goalCommit.current().revision);
  await h.fake.emit("agent_start");
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", usage: { input: 10 } } });
  await h.fake.emit("agent_settled");
  const steers = () => h.fake.sentMessages.filter((m: any) => m.message.customType === "pi-goal-next/budget_limit");
  assert.equal(h.goalCommit.current().goal.status, "budget_limited");
  assert.equal(steers().length, 1);
  assert.match(steers()[0].message.content, /automatic continuation limit/);

  // User resumes -> goal is active again -> limit steering must re-arm.
  await h.goalCommit.commit({ type: "transition", to: "active", by: "user", resetContinuations: true }, h.goalCommit.current().revision);

  // Second stretch: exhaust token budget during tool completion.
  h.fake.setIdle(false);
  await h.fake.emit("agent_start");
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "toolUse", usage: { input: 90 } } });
  await h.fake.emit("message_end", { message: { role: "toolResult", toolName: "bash", usage: {} } });
  assert.equal(h.goalCommit.current().goal.status, "budget_limited");
  assert.equal(steers().length, 2);
  assert.match(steers()[1].message.content, /has reached its token budget/);
  assert.deepEqual(steers()[1].options, { triggerTurn: true, deliverAs: "steer" });

  // Second tool result in the same budget_limited stretch still does not double-steer.
  await h.fake.emit("message_end", { message: { role: "toolResult", toolName: "read", usage: { input: 1 } } });
  assert.equal(steers().length, 2);
});

test("three consecutive empty automatic continuations block the goal; activity or user turns reset the streak", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "g", objective: "ship" }, 0);
  const autoTurn = async (message: any, settledEvent: any = {}) => {
    await h.fake.emit("agent_start");
    await h.fake.emit("message_start", { message: { role: "custom", customType: "pi-goal-next/continuation", details: { goalId: "g", generation: 0, seq: 1 } } });
    if (message) await h.fake.emit("message_end", { message });
    await h.fake.emit("agent_settled", settledEvent);
  };

  // Two empty turns do not block yet.
  await autoTurn({ role: "assistant", stopReason: "stop", content: [] });
  await autoTurn({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "   " }, { type: "thinking", thinking: "" }] });
  assert.equal(h.goalCommit.current().goal.status, "active");

  // Non-empty activity resets the streak.
  await autoTurn({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "making progress" }] });
  assert.equal(h.goalCommit.current().goal.status, "active");

  // Two empty turns + user turn resets the streak.
  await autoTurn({ role: "assistant", stopReason: "stop", content: [] });
  await autoTurn({ role: "assistant", stopReason: "stop", content: [] });
  await h.fake.emit("agent_start");
  await h.fake.emit("message_start", { message: { role: "user" } });
  await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "stop", content: [] } });
  await h.fake.emit("agent_settled");
  assert.equal(h.goalCommit.current().goal.status, "active");

  // Three consecutive empty/no-activity automatic turns (including an interrupted turn) block the goal.
  const sentBefore = h.fake.sentMessages.length;
  await autoTurn({ role: "assistant", stopReason: "stop", content: [] });
  await autoTurn(null, { aborted: true });
  assert.equal(h.goalCommit.current().goal.status, "active");
  await autoTurn({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "\n" }] });
  assert.equal(h.goalCommit.current().goal.status, "blocked");
  // Turn 1 sent a continuation; turn 2 was aborted (0); turn 3 blocked (0).
  assert.equal(h.fake.sentMessages.length, sentBefore + 1);

  // Resuming starts a fresh empty-turn streak.
  await h.goalCommit.commit({ type: "transition", to: "active", by: "user", resetContinuations: true }, h.goalCommit.current().revision);
  await autoTurn({ role: "assistant", stopReason: "stop", content: [] });
  assert.equal(h.goalCommit.current().goal.status, "active");
});

test("error automatic continuations do not count toward the empty-turn block limit", async () => {
  const h = setup();
  await h.goalCommit.commit({ type: "create", id: "g", objective: "ship" }, 0);
  for (let i = 0; i < 4; i++) {
    await h.fake.emit("agent_start");
    await h.fake.emit("message_start", { message: { role: "custom", customType: "pi-goal-next/continuation", details: { goalId: "g", generation: 0, seq: i + 1 } } });
    await h.fake.emit("message_end", { message: { role: "assistant", stopReason: "error", content: [] } });
    await h.fake.emit("agent_settled");
  }
  assert.equal(h.goalCommit.current().goal.status, "active");
});
