import test from "node:test";
import assert from "node:assert/strict";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { registerGoalTools } from "../src/tools.ts";
import { createGoalCommit, type GoalSnapshot } from "../src/goal-commit.ts";
import type { Entry } from "../src/goal.ts";

const goal = { id: "g", objective: "ship", status: "active" as const, tokenBudget: null, maxContinuations: 25, continuationSeq: 0, createdAt: 0, updatedAt: 0, timeUsedSeconds: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unknownMessages: 0 } };
function setup(snapshot: GoalSnapshot | null = { goal, revision: 3 }, response: any = { kind: "ok", snapshot: { goal, revision: 4 } }) {
  const tools: any[] = []; const calls: any[] = [];
  registerGoalTools({ registerTool: tool => tools.push(tool) }, { goalCommit: { current: () => snapshot, getRevision: () => snapshot?.revision ?? 0, commit: async (intent, revision) => { calls.push({ intent, revision }); return response; } } });
  return { tools, calls };
}
const invoke = (tool: any, params: any) => tool.execute("call", params);
const body = async (tool: any, params: any) => (await invoke(tool, params)).content[0].text;

test("registers the goal tool schemas", () => {
  const { tools } = setup();
  assert.deepEqual(tools.map(t => t.name), ["get_goal", "create_goal", "update_goal"]);
  assert.equal((tools[0].parameters as any).type, "object");
  assert.deepEqual(Object.keys((tools[1].parameters as any).properties), ["objective", "token_budget"]);
  assert.deepEqual(Object.keys((tools[2].parameters as any).properties), ["status"]);
  assert.deepEqual(((tools[2].parameters as any).properties.status.anyOf ?? []).map((s: any) => s.const), ["complete", "blocked", "paused"]);
  assert.match((tools[2].parameters as any).properties.status.description, /at least three consecutive goal turns/);
});

test("get_goal reports remaining budget and time used", async () => {
  const { tools } = setup({ goal: { ...goal, tokenBudget: 100, usage: { ...goal.usage, input: 30 } }, revision: 3 });
  const out = JSON.parse(await body(tools[0], {}));
  assert.equal(out.revision, 3);
  assert.equal(out.remainingBudget, 70);
  assert.equal(out.timeUsedSeconds, 0);
  assert.equal(JSON.parse(await body(setup().tools[0], {})).remainingBudget, null);
  assert.equal(await body(setup(null).tools[0], {}), "No active goal.");
});

test("create_goal stores negative token budgets as unlimited", async () => {
  const validate = (tool: any, args: Record<string, unknown>) =>
    validateToolArguments(tool, { type: "toolCall", id: "call", name: tool.name, arguments: { objective: "ship", ...args } });
  for (const [args, expected] of [[{}, null], [{ token_budget: -7 }, null], [{ token_budget: 100 }, 100]] as const) {
    const { tools, calls } = setup(null);
    assert.equal(await body(tools[1], validate(tools[1], args)), "Goal created.\nship");
    assert.equal(calls[0].intent.tokenBudget, expected);
  }
  assert.throws(() => validate(setup().tools[1], { token_budget: 0 }));
});

test("create_goal refuses a second unfinished goal", async () => {
  const { tools } = setup();
  assert.match(await body(tools[1], { objective: "another" }), /unfinished/);
});

test("update_goal uses the current revision and never terminates the turn", async () => {
  const conflict = setup({ goal, revision: 7 }, { kind: "conflict", snapshot: { goal, revision: 8 } });
  assert.match(await body(conflict.tools[2], { status: "blocked" }), /conflict/);
  assert.equal(conflict.calls[0].revision, 7);
  const complete = setup();
  const result = await invoke(complete.tools[2], { status: "complete" });
  assert.match(result.content[0].text, /Tokens \d+ total/);
  assert.equal("terminate" in result, false);
  assert.equal(complete.calls[0].intent.to, "complete");
  const blocked = await invoke(setup().tools[2], { status: "blocked" });
  assert.equal(blocked.content[0].text, "Goal blocked.");
  assert.equal("terminate" in blocked, false);
});

test("update_goal pauses an unfinished goal at the user's explicit request (Codex latest)", async () => {
  const { tools, calls } = setup();
  const out = await invoke(tools[2], { status: "paused" });
  assert.equal(out.content[0].text, "Goal paused.");
  assert.deepEqual(calls[0].intent, { type: "transition", to: "paused", by: "agent" });
  const entries: Entry[] = [{ type: "goal.created", version: 1, seq: 1, goal: { ...goal, status: "complete" as const } }];
  const goalCommit = createGoalCommit({ readBranch: () => entries, append: entry => { entries.push(entry); } });
  const completed: any[] = [];
  registerGoalTools({ registerTool: tool => completed.push(tool) }, { goalCommit });
  const refused = await invoke(completed[2], { status: "paused" });
  assert.doesNotMatch(refused.content[0].text, /Goal marked/);
  assert.equal(entries.length, 1);
});

test("create_goal recreates after clear using the current revision", async () => {
  const entries: Entry[] = [{ type: "goal.created", version: 1, seq: 1, goal }];
  const goalCommit = createGoalCommit({ readBranch: () => entries, append: entry => { entries.push(entry); } });
  await goalCommit.commit({ type: "clear" }, goalCommit.getRevision());
  const tools: any[] = [];
  registerGoalTools({ registerTool: tool => tools.push(tool) }, { goalCommit });
  assert.equal(await body(tools[1], { objective: "again" }), "Goal created.\nagain");
  assert.equal(goalCommit.current()?.goal.objective, "again");
});

test("update_goal completes budget-limited goals but refuses paused and blocked goals", async () => {
  for (const status of ["budget_limited", "paused", "blocked"] as const) {
    const entries: Entry[] = [{ type: "goal.created", version: 1, seq: 1, goal: { ...goal, status } }];
    const goalCommit = createGoalCommit({ readBranch: () => entries, append: entry => { entries.push(entry); } });
    const tools: any[] = [];
    registerGoalTools({ registerTool: tool => tools.push(tool) }, { goalCommit });
    const response = await invoke(tools[2], { status: "complete" });
    if (status === "budget_limited") assert.match(response.content[0].text, /Tokens \d+ total/);
    else assert.match(response.content[0].text, /only an active or budget-limited goal/);
    assert.equal(goalCommit.current()?.goal.status, status === "budget_limited" ? "complete" : status);
  }
});

test("update_goal invalid status error lists all allowed statuses", async () => {
  const { tools } = setup();
  assert.match(await body(tools[2], { status: "active" }), /complete, blocked, or paused/);
});

test("goal tools register deferred under the goals namespace and only direct-activate without discovery", async () => {
  const { tools } = setup();
  for (const tool of tools) {
    assert.equal(tool.exposure, "deferred", tool.name);
    assert.equal(tool.namespace?.name, "goals", tool.name);
    assert.ok(tool.namespace?.description, tool.name);
  }
  assert.equal(tools[0].annotations?.readOnlyHint, true);

  for (const discovery of ["codemode", "tool_search"] as const) {
    const handlers = new Map<string, () => void>();
    let active = ["read", discovery];
    let setCalls = 0;
    registerGoalTools({
      registerTool: () => {},
      on: (name, fn) => { handlers.set(name, fn); },
      getActiveTools: () => active,
      getAllTools: () => [{ name: "read" }, { name: discovery }, { name: "get_goal" }, { name: "create_goal" }, { name: "update_goal" }],
      setActiveTools: (names) => { setCalls++; active = names; },
    }, { goalCommit: { current: () => null, getRevision: () => 0, commit: async () => ({ kind: "ok", snapshot: null }) } });
    handlers.get("session_start")?.();
    assert.equal(setCalls, 0, discovery);
    assert.deepEqual(active, ["read", discovery], discovery);
  }

  // Without codemode or tool_search, session_start activates registered goal tools directly.
  const handlers = new Map<string, () => void>();
  let active = ["read", "bash"];
  registerGoalTools({
    registerTool: () => {},
    on: (name, fn) => { handlers.set(name, fn); },
    getActiveTools: () => active,
    getAllTools: () => [{ name: "read" }, { name: "bash" }, { name: "get_goal" }, { name: "update_goal" }],
    setActiveTools: (names) => { active = names; },
  }, { goalCommit: { current: () => null, getRevision: () => 0, commit: async () => ({ kind: "ok", snapshot: null }) } });
  handlers.get("session_start")?.();
  assert.deepEqual(active, ["read", "bash", "get_goal", "update_goal"]);
});
