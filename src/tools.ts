import { Type } from "typebox";
import { newGoalId, tokensUsed } from "./goal.ts";
import type { Intent, Status } from "./goal.ts";
import type { CommitResult, GoalCommitLike } from "./goal-commit.ts";

export const GOALS_NAMESPACE = {
  name: "goals",
  description: "Persistent cross-turn thread goals."
} as const;
export const GOAL_TOOL_NAMES = ["get_goal", "create_goal", "update_goal"] as const;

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
function result(message: string): any { return { content: [{ type: "text", text: message }] }; }
function commitMessage(r: CommitResult): string {
  if (r.kind === "conflict") return "Goal update conflict: goal changed; retry with the current goal.";
  if (r.kind === "error") return `Goal update failed: ${r.error instanceof Error ? r.error.message : text(r.error)}`;
  return "Goal updated.";
}

export function registerGoalTools(piLike: PiLike, deps: GoalToolDeps): void {
  const { goalCommit } = deps;
  piLike.registerTool({
    name: "get_goal", label: "Get goal",
    exposure: "deferred",
    namespace: GOALS_NAMESPACE,
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    description: "Get the current goal for this thread, including status, budgets, token and elapsed-time usage, and remaining token budget.",
    parameters: Type.Object({}),
    execute: async () => {
      const snapshot = goalCommit.current();
      if (!snapshot) return result("No active goal.");
      const goal = snapshot.goal;
      return result(JSON.stringify({ ...snapshot, remainingBudget: goal.tokenBudget === null ? null : Math.max(0, goal.tokenBudget - tokensUsed(goal)), timeUsedSeconds: goal.timeUsedSeconds ?? 0 }));
    }
  });
  piLike.registerTool({
    name: "create_goal", label: "Create goal",
    exposure: "deferred",
    namespace: GOALS_NAMESPACE,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: "Create a persistent Pi Goal that can continue across turns. Call this only when explicitly instructed to start a Pi Goal, not merely when given a task to do. Creates a new active goal if none exists or replaces a completed goal; fails if the current goal is unfinished.",
    parameters: Type.Object({
      objective: Type.String({ description: "The concrete outcome the Pi Goal should achieve." }),
      token_budget: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Integer({ maximum: -1 })], {
        description: "Total token allowance. A positive integer sets a cap; any negative integer means unlimited. Omit unless explicitly requested; the default is unlimited."
      }))
    }),
    execute: async (_id: string, params: any) => {
      if (!params || typeof params.objective !== "string" || !params.objective.trim()) return result("Invalid objective: a non-empty objective is required.");
      const current = goalCommit.current();
      if (current && current.goal.status !== "complete") return result("Cannot create goal: an unfinished goal already exists.");
      const revision = current?.revision ?? goalCommit.getRevision();
      const budget = params.token_budget ?? -1;
      const intent: Intent = { type: "create", id: newGoalId(), objective: params.objective, tokenBudget: budget < 0 ? null : budget };
      const r = await goalCommit.commit(intent, revision);
      return result(r.kind === "ok" ? `Goal created.\n${params.objective.replace(/\s+/g, " ").trim()}` : commitMessage(r));
    }
  });
  piLike.registerTool({
    name: "update_goal", label: "Update goal",
    exposure: "deferred",
    namespace: GOALS_NAMESPACE,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: "Update the existing goal.\nSet status to `paused` only at the user's explicit request to pause this goal, never on your own initiative. Ask if unclear; a later resume cancels the pause. Report the returned status and stop goal work. Budget limits take precedence over pausing.\nSet status to `complete` only when the objective has actually been achieved and no required work remains.\nSet status to `blocked` only when the same blocking condition has repeated for at least three consecutive goal turns, counting the original/user-triggered turn and any automatic continuations, and the agent cannot make meaningful progress without user input or an external-state change.\nIf the user resumes a goal that was previously marked `blocked`, treat the resumed run as a fresh blocked audit. If the same blocking condition then repeats for at least three consecutive resumed goal turns, set status to `blocked` again.\nOnce the blocked threshold is satisfied, do not keep reporting that you are still blocked while leaving the goal active; set status to `blocked`.\nDo not use `blocked` merely because the work is hard, slow, uncertain, incomplete, or would benefit from clarification.\nDo not mark a goal complete merely because its budget is nearly exhausted or because you are stopping work.\nYou cannot use this tool to resume or budget-limit a goal; those status changes are controlled by the user or system.\nWhen marking a budgeted goal achieved with status `complete`, report the final token usage from the tool result to the user.",
    parameters: Type.Object({ status: Type.Union([Type.Literal("complete"), Type.Literal("blocked"), Type.Literal("paused")], { description: "Required. `paused` requires an explicit user request. Set to `complete` only when the objective is achieved and no required work remains. Set to `blocked` only after the same blocking condition has recurred for at least three consecutive goal turns and the agent is at an impasse. After a previously blocked goal is resumed, the resumed run starts a fresh blocked audit." }) }),
    execute: async (_id: string, params: any) => {
      const status = params?.status as Status;
      const expected = status === "complete" || status === "blocked" || status === "paused";
      const current = goalCommit.current();
      if (!current) return result("Goal update failed: no goal exists.");
      if (!expected) return result(`Invalid status: ${text(params?.status)} is not complete, blocked, or paused.`);
      const r = await goalCommit.commit({ type: "transition", to: status, by: "agent" }, current.revision);
      if (r.kind !== "ok") return result(commitMessage(r));
      if (status === "blocked") return result("Goal blocked.");
      if (status === "paused") return result("Goal paused.");
      const u = (r.snapshot?.goal ?? current.goal).usage;
      const total = u.input + u.output + u.cacheRead + u.cacheWrite;
      const secs = (r.snapshot?.goal ?? current.goal).timeUsedSeconds ?? 0;
      return result(`Goal complete. Tokens ${total} total (input ${u.input} · output ${u.output} · cache read ${u.cacheRead} · cache write ${u.cacheWrite}); active time ${secs}s.`);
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
