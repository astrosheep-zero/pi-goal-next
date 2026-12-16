import { budgetLimitPrompt, continuationLimitPrompt } from "./prompts.ts";
import { limitReason, type Goal } from "./goal.ts";
import type { Message } from "./accounting.ts";
import type { GoalSnapshot, CommitResult } from "./goal-commit.ts";
import type { Intent } from "./goal.ts";
import { createAccounting } from "./accounting.ts";
import type { createGoalClock } from "./clock.ts";
import type { Continuation } from "./continuation.ts";
import type { MessageEndEvent, MessageStartEvent, InputEvent, AgentSettledEvent, SessionStartEvent } from "@earendil-works/pi-coding-agent";

export type LifecycleDeps = {
  goalCommit: { current(): GoalSnapshot | null; commit(intent: Intent, expectedRevision: number): Promise<CommitResult>; subscribe?(fn: (snapshot: GoalSnapshot | null) => void): void };
  accounting: ReturnType<typeof createAccounting>;
  clock: ReturnType<typeof createGoalClock>;
  continuation: Continuation;
  send(message: { customType: string; content: string; display: false; details?: unknown }, options: { triggerTurn: true; deliverAs?: "steer" }): void;
  rebuild(): void;
};

export const MAX_EMPTY_CONTINUATION_TURNS = 3;

function assistantHasActivity(message: { content?: unknown }): boolean {
  if (!Array.isArray(message.content)) return true;
  return message.content.some((block: any) => {
    if (!block || typeof block !== "object") return false;
    if (block.type === "text") return typeof block.text === "string" && block.text.trim().length > 0;
    if (block.type === "thinking") return typeof block.thinking === "string" && block.thinking.trim().length > 0;
    return true;
  });
}

export type PiEvents = { on(name: string, handler: (event: any, ctx: any) => unknown): void };
export function registerLifecycle(pi: PiEvents, deps: LifecycleDeps): void {
  async function commitWithRetry(intent: Intent, attempts = 3, expectedGoalId?: string): Promise<boolean> {
    for (let i = 0; i < attempts; i++) {
      const snapshot = deps.goalCommit.current();
      if (!snapshot || (expectedGoalId !== undefined && snapshot.goal.id !== expectedGoalId)) return false;
      const result = await deps.goalCommit.commit(intent, snapshot.revision);
      if (result.kind === "ok") return true;
      if (result.kind === "error") return false;
    }
    return false;
  }
  let pendingRebuild = false;
  const bootstrap = () => deps.rebuild();
  // Limit steering is sent once per budget_limited stretch; reset on null branch,
  // a new goal id, or when the goal returns to active (e.g. /goal resume).
  let steeredGoalId: string | null = null;
  let steered = false;
  // Codex #44320 / #52640: auto-block after three consecutive automatic
  // continuation turns that produce no activity (empty final reply or interrupt).
  let emptyTurnGoalId: string | null = null;
  let consecutiveEmptyTurns = 0;
  let automaticTurnGoalId: string | null = null;
  let turnHasActivity = false;
  let turnEmptyFinal = false;
  let turnInterrupted = false;
  const resetEmptyTracking = () => {
    emptyTurnGoalId = null;
    consecutiveEmptyTurns = 0;
    automaticTurnGoalId = null;
    turnHasActivity = false;
    turnEmptyFinal = false;
    turnInterrupted = false;
  };
  const syncGoal = (goal: Goal | null) => {
    deps.clock.sync(goal);
    if (!goal || goal.id !== steeredGoalId || goal.status === "active") {
      steeredGoalId = goal?.id ?? null;
      steered = false;
    }
    if (!goal || goal.id !== emptyTurnGoalId || goal.status !== "active") {
      emptyTurnGoalId = goal?.id ?? null;
      consecutiveEmptyTurns = 0;
    }
  };
  // The wall clock and steer latch follow every committed goal change immediately,
  // including command/tool transitions that fire no lifecycle events (pause/resume
  // gaps must never accrue, and resume re-arms limit steering).
  deps.goalCommit.subscribe?.(snapshot => syncGoal(snapshot?.goal ?? null));
  const syncClock = () => syncGoal(deps.goalCommit.current()?.goal ?? null);
  // Stop reason of the most recent assistant turn; gates continuation on normal completion.
  let lastAssistantStop: string | undefined;
  let epoch = 0;
  let inputPending = false;
  let runSignal: AbortSignal | undefined;
  // Keep ownership through completion so its remaining tool results/final reply
  // count, but never transfer an old run's usage to a replacement goal.
  let accountingGoalId: string | null = null;
  let startGoalId: string | null = null;
  const pendingUsage = new Map<string, { goalId: string; message: Message }>();
  let usageFlush: Promise<boolean> | undefined;
  async function flushUsage(): Promise<boolean> {
    if (usageFlush) return usageFlush;
    usageFlush = (async () => {
      let timeAccounted = false;
      for (const [id, item] of pendingUsage) {
        if (deps.goalCommit.current()?.goal.id !== item.goalId) { pendingUsage.delete(id); continue; }
        const delta = deps.accounting.previewMessage(item.message);
        // Attach the accrued active-wall-clock delta to the first commit of
        // this flush; advance the baseline only after it is durably journaled.
        const seconds = timeAccounted ? 0 : deps.clock.peek(item.goalId);
        if (!await commitWithRetry({ type: "usage", ...delta, ...(seconds > 0 ? { seconds } : {}) }, 3, item.goalId)) return false;
        if (seconds > 0) { deps.clock.markAccounted(item.goalId); timeAccounted = true; }
        deps.accounting.recordMessage(item.message);
        pendingUsage.delete(id);
      }
      if (!timeAccounted) {
        // Journal idle active time even when no message usage is pending
        // (e.g. the user speaks after the goal sat active between runs).
        const goal = deps.goalCommit.current()?.goal;
        const seconds = goal && goal.status === "active" ? deps.clock.peek(goal.id) : 0;
        if (goal && seconds > 0) {
          if (!await commitWithRetry({ type: "usage", seconds }, 3, goal.id)) return false;
          deps.clock.markAccounted(goal.id);
        }
      }
      return true;
    })();
    try { return await usageFlush; } finally { usageFlush = undefined; }
  }
  const eligibleGoalId = () => {
    const goal = deps.goalCommit.current()?.goal;
    return goal && (goal.status === "active" || goal.status === "budget_limited") ? goal.id : null;
  };
  // message_end precedes SessionManager.appendMessage. Its object is authoritative;
  // no persisted entry ID exists yet. Deduplicate live events by object identity.
  const messageIds = new WeakMap<object, string>();
  let messageSeq = 0;
  const invalidate = () => {
    epoch += 1;
    lastAssistantStop = undefined;
    deps.continuation.invalidate();
  };
  pi.on("agent_start", (_event: unknown, ctx: any) => {
    epoch += 1;
    lastAssistantStop = undefined;
    automaticTurnGoalId = null;
    turnHasActivity = false;
    turnEmptyFinal = false;
    turnInterrupted = false;
    // Retain the signal: ctx.signal becomes undefined once the run is idle.
    runSignal = ctx.signal;
    syncClock();
    startGoalId = deps.goalCommit.current()?.goal.id ?? null;
    accountingGoalId = eligibleGoalId();
  });

  pi.on("session_start", async (_event: SessionStartEvent, ctx: any) => {
    invalidate();
    resetEmptyTracking();
    inputPending = false;
    accountingGoalId = null;
    startGoalId = null;
    pendingUsage.clear();
    await bootstrap();
    syncClock();
  });

  pi.on("session_before_tree", async (_event: any, ctx: any) => {
    invalidate();
    resetEmptyTracking();
    inputPending = false;
    accountingGoalId = null;
    startGoalId = null;
    pendingUsage.clear();
    pendingRebuild = true;
    // Pi's tree hook does not expose the post-navigation branch; rebuild on the next event.
    void ctx;
  });

  const before = async (_ctx: any) => { if (pendingRebuild) { pendingRebuild = false; await bootstrap(); } };
  pi.on("message_end", async (event: MessageEndEvent, ctx: any) => {
    const messageEpoch = epoch;
    await before(ctx);
    syncClock();
    const m = event.message;
    if (m.role !== "assistant" && m.role !== "toolResult") return;
    if (m.role === "toolResult") {
      turnHasActivity = true;
      consecutiveEmptyTurns = 0;
    } else {
      lastAssistantStop = m.stopReason;
      if (m.stopReason === "aborted") turnInterrupted = true;
      if (assistantHasActivity(m)) {
        turnHasActivity = true;
        consecutiveEmptyTurns = 0;
      } else if (m.stopReason === "stop" || m.stopReason === "length") {
        turnEmptyFinal = true;
      }
    }
    // A create_goal tool can establish ownership after agent_start.
    const eligible = eligibleGoalId();
    if (!accountingGoalId && (!startGoalId || startGoalId === eligible)) accountingGoalId = eligible;
    if (!accountingGoalId || deps.goalCommit.current()?.goal.id !== accountingGoalId) return;
    let entryId = messageIds.get(m);
    if (!entryId) { entryId = `live-message:${++messageSeq}`; messageIds.set(m, entryId); }
    // Re-spread usage: pi-ai's Usage is an interface without an implicit index
    // signature; a fresh object literal is assignable to accounting's Usage.
    const message: Message = { ...m, entryId, usage: m.usage == null ? m.usage : { ...m.usage } };
    if (!deps.accounting.hasMessage(entryId)) pendingUsage.set(entryId, { goalId: accountingGoalId, message });
    if (!await flushUsage()) return;
    // Tool-result message_end includes nested usage and precedes the next model
    // request. Steer the live run, never wake an idle run just to report a limit.
    if (m.role !== "toolResult" || m.toolName === "update_goal"
      || epoch !== messageEpoch || runSignal?.aborted || inputPending
      || ctx.isIdle() || ctx.hasPendingMessages()) return;
    const goal = deps.goalCommit.current()?.goal;
    if (!goal || goal.id !== accountingGoalId || goal.status !== "budget_limited"
      || limitReason(goal) !== "token_budget") return;
    if (goal.id !== steeredGoalId) { steeredGoalId = goal.id; steered = false; }
    if (steered) return;
    steered = true;
    deps.send({ customType: "pi-goal-next/budget_limit", content: budgetLimitPrompt(goal), display: false, details: { goalId: goal.id } }, { triggerTurn: true, deliverAs: "steer" });
  });
  pi.on("agent_settled", async (event: AgentSettledEvent, ctx: any) => {
    await before(ctx);
    syncClock();
    if (!await flushUsage()) return; // No automatic work while usage persistence is unresolved.
    accountingGoalId = null;
    const snapshot = deps.goalCommit.current();
    const autoGoalId = automaticTurnGoalId;
    const hasActivity = turnHasActivity;
    const emptyFinal = turnEmptyFinal;
    const interrupted = Boolean(event?.aborted) || turnInterrupted;
    automaticTurnGoalId = null;
    turnHasActivity = false;
    turnEmptyFinal = false;
    turnInterrupted = false;
    if (!snapshot) { steeredGoalId = null; steered = false; return; }
    if (autoGoalId && autoGoalId === snapshot.goal.id && snapshot.goal.status === "active") {
      if (!hasActivity && (emptyFinal || interrupted)) {
        if (emptyTurnGoalId !== snapshot.goal.id) { emptyTurnGoalId = snapshot.goal.id; consecutiveEmptyTurns = 0; }
        consecutiveEmptyTurns += 1;
        if (consecutiveEmptyTurns >= MAX_EMPTY_CONTINUATION_TURNS) {
          consecutiveEmptyTurns = 0;
          const blocked = await commitWithRetry({ type: "transition", to: "blocked", by: "system" }, 3, snapshot.goal.id);
          if (blocked) ctx.ui?.notify?.(`Goal blocked after ${MAX_EMPTY_CONTINUATION_TURNS} empty automatic continuation turns.`, "warning");
          lastAssistantStop = undefined;
          return;
        }
      } else {
        consecutiveEmptyTurns = 0;
      }
    }
    const settledEpoch = epoch;
    const settledSignal = runSignal;
    // The event owns the settled outcome; the retained signal also catches
    // cancellation during the async commits below.
    const canSend = () => !event.aborted && epoch === settledEpoch && !settledSignal?.aborted && !inputPending && ctx.isIdle() && !ctx.hasPendingMessages();
    // Only a fresh normal completion can authorize automatic work. Consume it
    // once: duplicate settled events and tool-boundary aborts cannot restart us.
    const stop = lastAssistantStop;
    lastAssistantStop = undefined;
    if ((stop !== "stop" && stop !== "length") || !canSend()) return;
    if (snapshot.goal.status !== "active" && snapshot.goal.status !== "budget_limited") return;
    const verdict = deps.accounting.settleTurn(snapshot.goal);
    if (verdict.kind !== "ok") {
      const latest = deps.goalCommit.current();
      if (latest && latest.goal.status !== verdict.kind) await commitWithRetry({ type: "transition", to: verdict.kind, by: "system" });
    }
    if (!canSend()) return;
    const latest = deps.goalCommit.current();
    if (!latest) { steeredGoalId = null; steered = false; return; }
    const goal = latest.goal;
    if (goal.id !== steeredGoalId) { steeredGoalId = goal.id; steered = false; }
    const reason = limitReason(goal);
    // Pi-only continuation exhaustion still gets its own settled-run closure.
    // Token exhaustion is handled at tool completion, as in Codex.
    if (goal.status === "budget_limited" && !steered && reason === "continuation_limit") {
      steered = true;
      deps.send({ customType: "pi-goal-next/budget_limit", content: continuationLimitPrompt(goal), display: false, details: { goalId: goal.id } }, { triggerTurn: true });
    }
    await deps.continuation.onSettled(canSend);
  });
  pi.on("message_start", async (event: MessageStartEvent, ctx: any) => {
    const m = event.message as { role?: unknown; customType?: unknown; details?: unknown };
    if (m.role === "user") {
      automaticTurnGoalId = null;
      consecutiveEmptyTurns = 0;
      inputPending = false;
      invalidate();
      syncClock();
      startGoalId = deps.goalCommit.current()?.goal.id ?? null;
      accountingGoalId = eligibleGoalId();
      await flushUsage(); // Journal active idle time accrued between runs.
    } else if (m.role === "custom" && m.customType === "pi-goal-next/continuation") {
      const goalId = (m.details as { goalId?: unknown } | undefined)?.goalId;
      if (typeof goalId === "string") automaticTurnGoalId = goalId;
    }
    await before(ctx);
    await deps.continuation.onMessageStart(event.message);
  });
  pi.on("input", async (_event: InputEvent, ctx: any) => {
    // Runs before Pi queues the input, so hasPendingMessages alone is too late.
    inputPending = true;
    invalidate();
    await before(ctx);
  });
}
