# pi-goal

`pi-goal` (published by this manifest as `pi-goal-next`) is a Pi 1.1.0+ extension that adds a long-running `/goal`. It follows the Codex Goal semantics: the same model that performs the work audits its own progress and declares `complete`, `blocked`, or — at the user's explicit request — `paused` with `update_goal`. There is no independent auditor or human approval step.

## Installation

Install a local checkout:

```text
pi install /path/to/pi-goal
```

For a project-local extension, add the package path to the project's Pi extension configuration (the package manifest exposes `./src/index.ts`), or run Pi with the checkout available to that project. The package requires Pi 1.1.0 or newer, including `agent_settled.aborted`, and its declared peer packages. Older Pi versions are not supported.

## Commands

`/goal` shows the current goal's status, objective, token budget, total usage (including input, output, and cache breakdown), remaining tokens, used/remaining continuation allowance, and recorded active time. Unset token budgets are shown as `unlimited`; missing usage is flagged when token totals may be incomplete. Limited goals show the specific limit and recovery command; token breakdowns are on separate lines and active time uses hours/minutes/seconds. All extension-provided messages and prompts are in English; user-provided objectives are preserved as written.

```text
/goal help
/goal Implement the migration and verify it with tests
/goal
/goal edit Replace the migration objective with this one
/goal pause
/goal resume
/goal budget 100000
/goal budget none
/goal turns 10
/goal clear
```

With no goal, or when the current goal is complete, `/goal <objective>` creates a fresh goal. With an unfinished goal it instead updates the objective in place (Codex `thread/goal/set` semantics): same goal id, status, token budget, and cumulative usage are preserved, and an `objective_updated` steering message is sent when the goal is `active` (paused, blocked, and budget-limited goals update quietly without waking the model). `/goal edit <objective>` performs the same in-place update on an unfinished goal and refuses a completed goal. The model-facing `create_goal` tool still refuses while an unfinished goal exists. `pause` and `resume` are user commands; `clear` removes the goal semantically from the journal. `/goal budget` accepts `k` and `M` suffixes (for example, `200k` and `2M`). A budget is a total allowance, not additional tokens. `/goal` takes no `--flag` options; recognized subcommands validate their arguments, and malformed commands warn without creating/updating a goal or starting model work. `/goal help` prints the whole command surface. Only the bare word is the command and it has no flag aliases, so an objective that merely starts with it (`/goal help me fix the build`) still creates a goal.

`pause` and `clear` disable automatic goal continuation; neither interrupts already-running model/tool work. Use Pi's stop control to interrupt the current run. Receipts stay to one or two lines: objective changes echo the stored objective as a one-line preview (bounded at 160 characters, full text in `/goal`), and limit changes report the new total, what is used, and what is left. Resume receipts report the reset continuation allowance and preserved token usage; changing limits does not reset usage, counters, or goal status. Warnings and command failures use warning/error notifications rather than info.

## Model tools

The three goal tools are registered with `exposure: "deferred"` under the `goals` namespace so they load on demand when `codemode` or `tool_search` is active, and fall back to direct activation on `session_start` when neither discovery tool is active.

- `get_goal` declares an `outputSchema` and returns clean structured `{ goal }` JSON (`{ goal: null }` when none exists) with `tokensUsed`, `tokenBudget`, `remainingBudget`, `continuationsUsed`, `maxContinuations`, `remainingContinuations`, `timeUsedSeconds`, and `usage` — omitting internal `revision` and stale `updatedAt`.
- `create_goal` starts a persistent Pi Goal only when explicitly requested, not for an ordinary task. It accepts `objective` and optional `token_budget` (cumulative input + output + cache): a positive integer sets a cap, a negative integer or omission leaves it unlimited, and `0` is invalid.
- `update_goal` accepts `complete`, `blocked`, or `paused` after the model's self-audit. `complete` requires non-empty `evidence` items (`{ requirement, evidence, verdict: "proven" }`); `blocked` requires a non-empty `blocker` description; `paused` is honored only at the user's explicit request. `complete` is permitted from `active` and `budget_limited`, not `paused` or `blocked`, and reports final token usage (including the budget cap when set) and active time. All validation, state, and commit failures return `isError: true`.

The steering templates start from Codex Goal (`continuation.md`, `budget_limit.md`, `objective_updated.md`), keeping `<untrusted_objective>` and dropping Codex's `update_plan` paragraph. `continuationPrompt` adds Pi's continuation progress (`Continuations used: X/Y`), unifies `unlimited` budget wording, and ties the completion/blocked audits directly to `update_goal`'s structured `evidence` and `blocker` arguments while keeping Codex's core rule: *"The audit must prove completion, not merely fail to find obvious remaining work."* Pi's separate continuation limit uses a local closure prompt that identifies the continuation allowance, not token exhaustion.

## State machine

```text
                         /goal resume (user)
                    +---------------------------+
                    |                           v
                  paused <-------------------- active --------------------> complete
                                      /goal pause       update_goal complete
                                              |
                                              v
                                           blocked
                                             ^
                         update_goal blocked|

 active --accounting limit--> budget_limited --update_goal complete--> complete
 any unfinished --/goal clear--> no goal
```

`complete` is terminal. It may be declared from `active` or `budget_limited`, never from `paused` or `blocked`. A goal is one journal-folded goal per session branch; a new goal cannot be created until the prior one is complete (or cleared). `blocked` is either a model declaration (prompt-guided by Codex's three-consecutive-turn blocker guard) or a runtime safeguard when three consecutive automatic continuation turns finish empty or interrupted with no activity (matching Codex `#44320` / `#52640`). Any tool result, non-empty assistant output, user turn, or goal state change resets the empty-turn streak.

## Limits and accounting

- The default maximum is 32 continuation turns (`maxContinuations`) per run. Change it with `/goal turns N`. `/goal resume` resets the run's continuation count and immediately schedules work when idle. It preserves the objective, journal history, cumulative usage, and token budget. If the token budget is exhausted or the continuation allowance is zero, resume reports the limit instead of claiming success.
- Tokens are unlimited by default. Set a cap with `/goal budget N[k|M]`. Negative budgets remove the cap for unlimited tokens (e.g. `/goal budget -1`); `/goal budget none` also removes the cap.
- Usage comes directly from each completed assistant/tool-result event. Repeated delivery of the same live message object is deduplicated. Pi has not assigned a session entry id at this event boundary; historical messages are not re-accounted on reload.
- In usage journal intents, omitted usage fields serialize as zero; an explicit `null` preserves existing unknown semantics. An absent entire Pi usage object remains unknown.
- Nested or subagent usage is counted only when Pi exposes it as `toolResult.usage` data; see [limits](docs/limits.md).
- Usage is attributed to the goal that owns the run. The final completing turn remains charged; runs begun after a goal is complete, paused, or blocked are unrelated and are not charged to it.

## Completion and blocking contract

The model calls `update_goal` after auditing the current goal against the Codex completion audit carried in every continuation prompt. The host accepts `complete` and `blocked` at face value and performs no independent verification; the prompt is the only guard. `paused` via the tool requires the user's explicit request and is otherwise indistinguishable from a user `/goal pause`. `complete` may transition an `active` or `budget_limited` goal and reports final token usage; it is prohibited from `paused` and `blocked`. `blocked` is meant to follow three consecutive turns with the same blocker. Runtime accounting may instead move an active goal to `budget_limited`; the model cannot declare that state. For token exhaustion, the next non-`update_goal` tool result triggers Codex's `budget_limit.md` as a steering message inside the running agent loop, after usage is durably recorded and before the next model request. It is sent at most once per `budget_limited` stretch (re-armed when the goal returns to `active` via `/goal resume`); token exhaustion never starts a separate closure run, including when a final response crosses the budget without a tool result. Pi's separate continuation-limit closure still runs after settlement when tokens are available. Limits relaxed without resume do not trigger a false exhaustion message.

Automatic continuation waits for a fresh normal assistant completion and for the entire Pi run to settle, including tools, retries, compaction, and queued input. Errors, cancellation (`agent_settled.aborted`, including cancellation after text finishes), and runs ending at a tool boundary do not trigger automatic continuation or a settled-run closure. Current-run token-budget steering is suppressed if cancellation or new input is already observable at the tool-result boundary, and cannot be retracted once queued. Cancelled runs still record consumed tokens and active time; cancellation itself does not pause the goal. Ordinary user input has no continuation attached; once the response to that input finishes normally, an active goal may continue.

Continuation messages are sent only after a successful journal commit. The plugin checks cancellation, goal state, and pending input again after that commit, immediately before sending. A continuation carries the goal id, generation, and sequence number. Input received during scheduling invalidates the automatic send. Explicit `/goal` create/resume can start work immediately when idle. Each delivered continuation displays an informational notification, `Goal continuing (turn N/32).`, using the configured continuation limit. Attempts cancelled or fenced before delivery do not notify.
