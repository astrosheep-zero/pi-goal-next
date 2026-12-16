import { Type } from "typebox";
import { newGoalId, tokensUsed, type Goal } from "./goal.ts";
import type { Intent, Status } from "./goal.ts";
import type { CommitResult, GoalCommitLike } from "./goal-commit.ts";

export const GOALS_NAMESPACE = {
  name: "goals",
  description: "Persistent cross-turn Pi Goals. Load only when explicitly asked to start a Pi Goal or when a goal is already active."
} as const;
export const GOAL_TOOL_NAMES = ["get_goal", "create_goal", "update_goal"] as const;

const GOAL_STATE_SCHEMA = Type.Object({
  id: Type.String(),
  objective: Type.String(),
  status: Type.Union([
    Type.Literal("active"),
    Type.Literal("paused"),
    Type.Literal("blocked"),
    Type.Literal("budget_limited"),
    Type.Literal("complete")
  ]),
  tokensUsed: Type.Integer(),
  tokenBudget: Type.Union([Type.Integer(), Type.Null()]),
  remainingBudget: Type.Union([Type.Integer(), Type.Null()]),
  continuationsUsed: Type.Integer(),
  maxContinuations: Type.Integer(),
  remainingContinuations: Type.Integer(),
  timeUsedSeconds: Type.Integer(),
  usage: Type.Object({
    input: Type.Integer(),
    output: Type.Integer(),
    cacheRead: Type.Integer(),
    cacheWrite: Type.Integer(),
    unknownMessages: Type.Integer()
  })
});

export const GET_GOAL_OUTPUT_SCHEMA = Type.Object({
  goal: Type.Union([GOAL_STATE_SCHEMA, Type.Null()])
});

export type GoalToolDeps = { goalCommit: GoalCommitLike };
export type PiTool = { name: string; label?: string; description: string; parameters: unknown; execute: (...args: any[]) => Promise<any> };
export type PiLike = {
  registerTool(tool: any): void;
  on?(name: string, handler: (...args: any[]) => unknown): void;
  getActiveTools?(): string[];
  getAllTools?(): Array<{ name: string }>;
  setActiveTools?(toolNames: string[]): void;
};

const text = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value);
function result(message: string, structuredContent?: unknown): any {
  return structuredContent === undefined
    ? { content: [{ type: "text", text: message }] }
    : { content: [{ type: "text", text: message }], structuredContent };
}
function errorResult(message: string): any {
  return { isError: true, content: [{ type: "text", text: message }] };
}
function commitError(r: CommitResult): any {
  if (r.kind === "conflict") return errorResult("Goal update conflict: goal changed; retry with the current goal.");
  if (r.kind === "error") return errorResult(`Goal update failed: ${r.error instanceof Error ? r.error.message : text(r.error)}`);
  return result("Goal updated.");
}
function serializeGoal(goal: Goal) {
  const used = tokensUsed(goal);
  return {
    id: goal.id,
    objective: goal.objective,
    status: goal.status,
    tokensUsed: used,
    tokenBudget: goal.tokenBudget,
    remainingBudget: goal.tokenBudget === null ? null : Math.max(0, goal.tokenBudget - used),
    continuationsUsed: goal.continuationSeq,
    maxContinuations: goal.maxContinuations,
    remainingContinuations: Math.max(0, goal.maxContinuations - goal.continuationSeq),
    timeUsedSeconds: goal.timeUsedSeconds ?? 0,
    usage: { ...goal.usage }
  };
}
function hasValidEvidence(evidence: unknown): boolean {
  return Array.isArray(evidence) && evidence.length > 0 && evidence.every(item =>
    !!item && typeof item === "object"
    && typeof (item as { requirement?: unknown }).requirement === "string"
    && (item as { requirement: string }).requirement.trim().length > 0
    && typeof (item as { evidence?: unknown }).evidence === "string"
    && (item as { evidence: string }).evidence.trim().length > 0
    && (item as { verdict?: unknown }).verdict === "proven"
  );
}

export function registerGoalTools(piLike: PiLike, deps: GoalToolDeps): void {
  const { goalCommit } = deps;
  piLike.registerTool({
    name: "get_goal", label: "Get goal",
    exposure: "deferred",
    namespace: GOALS_NAMESPACE,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    description: "Get the current Pi Goal for this thread, including status, objective, token usage/budget, continuation allowance, and active time. Returns `{ goal: null }` when no goal exists.",
    parameters: Type.Object({}),
    outputSchema: GET_GOAL_OUTPUT_SCHEMA,
    execute: async () => {
      const snapshot = goalCommit.current();
      const payload = { goal: snapshot ? serializeGoal(snapshot.goal) : null };
      return result(JSON.stringify(payload), payload);
    }
  });
  piLike.registerTool({
    name: "create_goal", label: "Create goal",
    exposure: "deferred",
    namespace: GOALS_NAMESPACE,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: "Create a persistent Pi Goal that continues across turns. Call this only when explicitly instructed to start a Pi Goal, not merely when given a task to do. Creates a new active goal if none exists or replaces a completed goal; fails if an unfinished goal exists (to edit an existing goal's objective, the user must run /goal edit).",
    parameters: Type.Object({
      objective: Type.String({ description: "The concrete outcome the Pi Goal should achieve." }),
      token_budget: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Integer({ maximum: -1 })], {
        description: "Total cumulative token allowance (input + output + cache). Positive integer sets a cap; negative integer or omission means unlimited; 0 is invalid."
      }))
    }),
    execute: async (_id: string, params: any) => {
      if (!params || typeof params.objective !== "string" || !params.objective.trim()) return errorResult("Invalid objective: a non-empty objective is required.");
      const current = goalCommit.current();
      if (current && current.goal.status !== "complete") return errorResult("Cannot create goal: an unfinished goal already exists.");
      const revision = current?.revision ?? goalCommit.getRevision();
      const budget = params.token_budget ?? -1;
      const intent: Intent = { type: "create", id: newGoalId(), objective: params.objective, tokenBudget: budget < 0 ? null : budget };
      const r = await goalCommit.commit(intent, revision);
      if (r.kind !== "ok") return commitError(r);
      const created = r.snapshot!.goal;
      const budgetText = created.tokenBudget === null ? "unlimited" : String(created.tokenBudget);
      return result(
        `Goal created (${created.id}, status ${created.status}, token budget ${budgetText}, continuations ${created.continuationSeq}/${created.maxContinuations}).\n`
        + `${params.objective.replace(/\s+/g, " ").trim()}\n`
        + "Continue working toward the objective; call update_goal only after verifying every requirement with current-turn evidence, repeating the same genuine blocker for 3 consecutive turns, or receiving an explicit user pause request."
      );
    }
  });
  piLike.registerTool({
    name: "update_goal", label: "Update goal",
    exposure: "deferred",
    namespace: GOALS_NAMESPACE,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: "Update the existing Pi Goal status.\n"
      + "- `complete`: call only when every requirement is achieved and verified with current-turn authoritative evidence; must pass `evidence` listing each requirement, observed evidence, and `verdict: \"proven\"`. Never mark complete merely because budget is nearly exhausted or work is stopping. When a budgeted goal completes, report the final token usage from the tool result to the user.\n"
      + "- `blocked`: call only when the same blocking condition has repeated for at least three consecutive goal turns (reset after a resume) and no meaningful progress is possible without user input or an external-state change; must pass `blocker`. Do not use `blocked` merely because work is hard, slow, or uncertain.\n"
      + "- `paused`: call only at the user's explicit request to pause this goal, never on your own initiative. Report the returned status and stop goal work. Budget limits take precedence over pausing.\n"
      + "Cannot resume or budget-limit a goal; those transitions are controlled by the user or runtime.",
    parameters: Type.Object({
      status: Type.Union([Type.Literal("complete"), Type.Literal("blocked"), Type.Literal("paused")], {
        description: "Target status: complete, blocked, or paused."
      }),
      evidence: Type.Optional(Type.Array(Type.Object({
        requirement: Type.String({ description: "Concrete requirement derived from the objective." }),
        evidence: Type.String({ description: "Authoritative current-turn evidence observed from files, commands, tests, or runtime state." }),
        verdict: Type.Literal("proven", { description: "Must be \"proven\"; do not mark complete if any requirement is unproven." })
      }), {
        minItems: 1,
        description: "Required when status is `complete`: requirement-by-requirement verification proving every part of the objective is satisfied."
      })),
      blocker: Type.Optional(Type.String({
        description: "Required when status is `blocked`: the specific recurring blocking condition and the user or external action needed."
      }))
    }),
    execute: async (_id: string, params: any) => {
      const status = params?.status as Status;
      const expected = status === "complete" || status === "blocked" || status === "paused";
      const current = goalCommit.current();
      if (!current) return errorResult("Goal update failed: no goal exists.");
      if (!expected) return errorResult(`Invalid status: ${text(params?.status)} is not complete, blocked, or paused.`);
      if (status === "complete" && !hasValidEvidence(params?.evidence)) {
        return errorResult("Cannot mark goal complete without `evidence`: provide at least one item with non-empty `requirement`, current-turn `evidence`, and `verdict: \"proven\"`.");
      }
      if (status === "blocked" && (typeof params?.blocker !== "string" || !params.blocker.trim())) {
        return errorResult("Cannot mark goal blocked without `blocker`: describe the recurring blocking condition and what user or external action is needed.");
      }
      const r = await goalCommit.commit({ type: "transition", to: status, by: "agent" }, current.revision);
      if (r.kind !== "ok") return commitError(r);
      if (status === "blocked") return result("Goal blocked. Wait for user input or an external-state change before resuming.");
      if (status === "paused") return result("Goal paused. Stop goal work and wait for the user to resume.");
      const g = r.snapshot?.goal ?? current.goal;
      const u = g.usage;
      const total = u.input + u.output + u.cacheRead + u.cacheWrite;
      const secs = g.timeUsedSeconds ?? 0;
      const budgetPart = g.tokenBudget === null ? `${total} total` : `${total} / ${g.tokenBudget} budget`;
      return result(`Goal complete. Tokens ${budgetPart} (input ${u.input} · output ${u.output} · cache read ${u.cacheRead} · cache write ${u.cacheWrite}); active time ${secs}s.`);
    }
  });
  // Codex #65757 equivalent: keep goal tools deferred on demand when codemode or
  // tool_search can discover them, and fall back to direct activation otherwise.
  piLike.on?.("session_start", () => {
    const active = piLike.getActiveTools?.() ?? [];
    const all = piLike.getAllTools?.() ?? [];
    if (active.some(name => name === "codemode" || name === "tool_search")) return;
    const registered = GOAL_TOOL_NAMES.filter(name => all.some(tool => tool.name === name));
    const missing = registered.filter(name => !active.includes(name));
    if (missing.length > 0) piLike.setActiveTools?.([...active, ...missing]);
  });
}
