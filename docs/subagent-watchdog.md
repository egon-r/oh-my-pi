# Subagent watchdog: design proposal

> **Status: design only.** Nothing marked "proposed" exists in the code. Written against fork `19.4.11-egon.3` (`b7e40ba638`, upstream merge base `v19.4.11`). **[verified]** = read in source or docs at that commit. **[inference]** = reasoning not observed at runtime. The only program run against the code was a token counter ([Appendix A](#appendix-a-measurement-method)); no omp session, provider call, or test was run.
>
> **Naming.** `WATCHDOG.md`, `WATCHDOG.yml` and `src/advisor/watchdog.ts` already belong to the model-based advisor ([advisor-watchdog.md](./advisor-watchdog.md)). "Watchdog" here is a separate, model-free harness feature. Proposed settings use `task.watchdog.*` / `task.agentWatchdog` to stay clear of `advisor.*`; renaming to `guard` is cheap ([question 10](#11-open-questions)).

## 1. Summary

**Problem.** Cheap subagents (e.g. `zhipu-coding-plan/glm-5.3-flash`) fail in ways found late: they ignore a hard prohibition, write wrong code, run 22 minutes, and leave half-finished edits. Nothing decides "this task is too hard for this model" while the run is still going.

**What the study found.**

1. Most raw machinery exists: a soft request budget with a wrap-up steer and a forced final report, a hard wall clock, a cache-reusing side turn that already estimates completion, a tool-call loop guard, pre-exec approval denial, a per-agent advisor, and a result envelope with an abort reason.
2. The biggest gap is **what happens at a stop**. A budget-stopped run that delivers its forced report finishes as a normal completion (`status="completed"`); the parent cannot tell partial from done ([F1](#f1-a-budget-stop-that-delivers-a-report-reads-as-completed)).
3. Hard prohibitions should be **prevented, not detected**. `bash.patterns` deny rules already do that pre-exec and AST-aware ([F3](#f3-forbidden-commands-are-preventable-today-with-caveats)). In the observed case a prompt line did not.
4. A weak model's self-report is weak evidence. Trips should fire on **harness-measured facts**; the status note is a claim to cross-check, not a trigger.
5. Tripwires catch behavioural failure (looping, rule-breaking, over-running). They do **not** catch quiet wrongness such as the lifetime bug. Join-time verification stays the control for that.

**Recommendation.**

- *Today, no code:* deny rules for hard prohibitions, a per-agent request budget, and `task.maxRuntimeMs` ([§10, Option 0](#10-alternatives-and-recommendation)).
- *Build:* a pure, model-free **engine** plus a thin **adapter** attached to the existing run monitor. Reuse the budget-stop machinery for trips so a stop returns a **flagged partial result** with harness-measured facts. Escalation is **parent-mediated** (advice, not automation). Ship in six small steps, the first two behaviour-neutral ([§7](#7-rollout)).
- *Later, opt-in, after data:* status-note checkpoints, auto-escalation, spawn-time triage ([§4](#4-evaluation-of-the-proposed-ideas)).

**Cost.** Default: zero extra model tokens and zero prompt bloat for parent or child. Per tripped run: about 110 to 390 tokens delivered once to the parent. Opt-in checkpoints: about 115 tokens in plus 44 to 321 out each, plus one cached prefix read ([§6](#6-cost-of-the-feature-itself)).

**Decisions needed from you:** questions 1, 2, 5 and 6 in [§11](#11-open-questions).

## 2. Problem and goals

### Observed failures and what would catch each

| Failure | Cheap detector | Prevention | Residual risk |
| --- | --- | --- | --- |
| Ran a forbidden command | Refusal counter (needs a marker, step 3) | `bash.patterns` deny rule, works today | `eval` and wrapper bypass; rule also hits the main agent |
| Obviously wrong code (lifetime bug) | None that is cheap and general | None | Needs compiler/tests or a stronger reviewer; parent's join check remains the control |
| 22-minute run | Active-time meter with wrap-up then stop | `task.agentSoftRequestBudget`, `task.maxRuntimeMs` today | Wait time versus think time is unmeasured |
| Half-finished edits | Flagged partial result with touched-file facts | `task.isolation` (aborted runs are captured, never applied) | Non-isolated tree keeps partial edits |

### Goals

- **G1** Detect "cheap model out of its depth" early from behaviour, at zero model cost by default.
- **G2** Make hard rules hold by construction, not by prompt.
- **G3** On a stop, return control to the parent with a flagged partial result: done, remaining, blockers, files touched, resumable.
- **G4** Make escalation to a stronger model cheap and explicit; automation only as an opt-in.
- **G5** No per-turn prompt bloat for parent or child by default, and measurable.
- **G6** Smallest possible fork delta; stay mergeable with upstream.

### Non-goals

Judging code quality; replacing the advisor; the harness running builds or tests mid-flight; changing routing for unwatched agents; implementing anything in this change.

## 3. What the runtime already offers

### 3.1 Existing mechanisms that overlap

| Mechanism | What it does | Where | Gap versus this design |
| --- | --- | --- | --- |
| Soft request budget | Steer at N requests, stop the free-running turn at 1.5N, one forced final report, hard abort 5 requests later | `task/executor.ts` (`SOFT_REQUEST_BUDGET`, `evaluateSoftRequestBudget`); `task.softRequestBudget`, `task.agentSoftRequestBudget` | Requests only; keyed by agent name; a delivered report reads as completed (F1) |
| Hard wall clock | Abort at `task.maxRuntimeMs` | executor; default `0` (off) | Global, no per-agent entry, no wrap-up, no report |
| Completion probe | Cache-reusing side turn after 2, then 5, 10 and 30 more minutes, then hourly (each delay counts from the end of the previous probe), returning percent, stage, watch | `task/completion-probe.ts`, `prompts/system/subagent-completion-probe.md` | Interactive, depth-0 runs only; display only; no decision uses it |
| Tool-call loop guard | Corrective steer after N consecutive identical call turns (default 5) | `packages/ai/src/utils/tool-call-loop-guard.ts`, `session/stream-guards.ts` | Consecutive only; steer only; no escalation |
| Approval denial | Pre-exec refusal by tool, `bash.patterns`, `tools.restrictedFolders` | `tools/bash.ts`, `tools/approval.ts`, [approval-mode.md](./approval-mode.md) | Global; `eval` bypass; plain `Error`, no marker; per-spawn needs composition |
| Advisor | A second model reviews transcript deltas and steers with notes; opt-in per subagent | `advisor/*`, `task.agentAdvisor`, `WATCHDOG.yml` `scope: subagent` | One model call per review; advice only; cannot flag a partial result or escalate |
| Prewalk | One-shot mid-run hand-off to another model at the first edit | `session/prewalk.ts` | Moves to a cheaper model; disabled for per-call-model workers |
| Retry fallback chains | Error-driven model switch | `retry.fallbackChains` | Quality-blind; disabled for per-call-model workers |
| Cost gate | Refuses requests past `session.maxCost` | `session/cost-gate.ts` | Tree-wide, no per-agent cap |
| Result envelope | `status`, `<abort-reason>`, resumable hint, `agent://<id>` pointer | `task/result-summary.ts`, `prompts/tools/task-summary.md` | No stopped or partial marker |
| Child to parent notes | IRC `progress` notes (step reports) | `task/steps.ts` (`sendStepReport`) | Unused for status |
| Spawn routing | Extension may replace the model or block a spawn | `before_subagent_spawn` | Carries no assignment text and no outcome |

### 3.2 Hook points

| Hook | Fires | Can do | Limits |
| --- | --- | --- | --- |
| Session events (`AgentSession.subscribe`) | `agent_*`, `turn_*`, `message_*`, `tool_execution_*`, `auto_compaction_*`, `auto_retry_*`, `retry_fallback_applied`, `model_changed`, `todo_reminder` | Observe | Thread-local to the run |
| Run monitor (`createSubagentRunMonitor`) | Every monitored event, on the run's home thread | Progress, usage, `requestAbort`, soft-budget steer and stop | Closure-private; one touch point needed |
| `AgentSession.setOnTurnEnd` chain | After each assistant turn is persisted, with `AgentTurnEndContext` (message, toolResults, additionalMessages, willContinue, unresolvedToolCallIds) | Loop guards, prewalk, advisors, compaction | Single owner inside the session |
| Driver (`driveSessionToResult`, `runYieldLadder`) | After the prompt | One forced final turn, tool choice pinned to `yield` or `"none"` | Reusable as is |
| `AgentSession.runEphemeralTurn` | On demand | Side request on the live prefix, no transcript write, allowed while a turn streams | Model is the session's model |
| `session.sendUserMessage(..., { deliverAs: "steer" })` | On demand | Inject a steer | Used by the budget notice |
| Approval layer (`ExtensionToolWrapper`, `resolveApproval`) | Before every tool call | Deny or prompt | Pre-exec; deny is a plain `Error` |
| Extension events | `tool_call` (block or revise), `tool_result`, `turn_end`, `context`, `before_subagent_spawn` | Per event | Rebound into subagents, but inline factories do not cross to worker threads; `session_stop` never fires for subagents |
| Settings overlay (`createSubagentSettings`) | At spawn; reads are live | Per-child overrides | Array overrides replace the parent's value; overlay writes persist for revival |
| Result path (`finalizeRunResult`, `SingleResult`, `formatTaskResultSummary`) | At settle | Abort reason, output | No partial flag |
| `agent://<id>`, `history://<id>`, `proc://<id>` | Pull | Progress of an unpublished run, transcript | Parent pays tokens to read |
| Model usage journal (`appendModelUsage` with `purpose`) | Per side request | Cost attribution; an agent's cost totals include `model_usage` entries | |
| Context accounting | Every assistant `message_end` | `AgentProgress.contextTokens` and `contextWindow` (provider-reported occupied context, the accounting compaction uses); `AgentSession.getContextUsage()`; extension `ctx.getContextUsage()` | Not monotonic across compaction (F7) |
| Settings schema | Load time | `register({ id, type, default, validate, protocolDefault, ui })` per domain file; per-agent `record` settings with validators (`task.agentAdvisor`, `task.agentSoftRequestBudget`) | Domains are listed in `config/all-settings.ts` |

### 3.3 Findings that shape the design

#### F1. A budget stop that delivers a report reads as completed

**[verified]** After a soft-budget stop, `driveSessionToResult` runs one forced final turn. If that turn delivers (a `yield`, or a clean final message), the run ends `exitCode 0`, `aborted: false`. Only an undelivered report becomes `aborted` with a reason. `SingleResult` and `task-summary.md` carry no budget or partial field; `executor-soft-budget.test.ts` documents "the run finishes as a normal completion". The partial-result return (idea f) therefore exists but is invisible to the parent. The design must flag it.

#### F2. The completion probe is already a free checkpoint source

**[verified]** `startCompletionProbe` runs `runEphemeralTurn` (history untouched, prefix cache reused) with successive delays of 2, 5, 10, 30, then 60 minutes, each counted from the end of the previous probe (so at about 2, 7, 17 and 47 minutes, then hourly), only when `isInteractiveHost()` and `parentDepth === 0`. The reply feeds `AgentProgress.completionPercent`, `stage`, `watch`, and the extension job snapshot. No logic acts on it. A stall rule over consecutive estimates costs nothing extra.

#### F3. Forbidden commands are preventable today, with caveats

**[verified]**

- `bash.patterns` takes `{ match, approval }` rules. `match` is an anchored, case-sensitive glob whose only wildcard is `*`; `deny` fires when it matches the whole command or any single segment of a compound line (including after leading `NAME=value`). A bare `mise` needs its own rule; `mise *` does not match it.
- `deny` is enforced in `yolo`, which is what subagents run in. Operator-layer rules still apply through `grantAuthority()` even if a derived overlay replaces the list.
- It is **global**: it also refuses the main agent.
- `eval` can still shell out; `bash.patterns` does not apply to it ([approval-mode.md](./approval-mode.md)). Either give the watched agent a `tools:` list without `eval`, or gate `eval` with `tools.approval.eval` (also global).
- A denial surfaces as a plain `Error` (`denyError`), so nothing marks it as a policy refusal; counting repeated refusals needs a small marker.
- A child overlay that sets `bash.patterns` **replaces** the parent's effective list: `#mergeOverParent` calls `#deepMerge` with `arrays: "replace"`, and the registry documents that runtime overrides replace wholesale. Per-spawn deny rules must be composed as `[...spawnDeny, ...parentEffective]`.
- **[inference]** Wrappers such as `timeout 9 mise …`, `sh -c`, `xargs` are not unwrapped by the matcher; a `* mise *` rule catches `mise` after a wrapper without matching words like "promise".
- Repo rule (`AGENTS.md`): never pattern-match bash text in TypeScript. Rules go through `bash.patterns`, never a regex in the watchdog.

#### F4. Per-call-model workers cannot change model mid-run

**[verified]** A per-call `model` worker has retry fallback, context promotion and prewalk off, and every main-loop request is re-checked against operator grants ([task-agent-discovery.md](./task-agent-discovery.md#per-call-model)). The fork defaults `task.perCallModel` to `on` (`e84105711b`). In-place promotion is therefore unavailable for per-call routing, which this fork enables by default. Escalation is a re-spawn.

#### F5. Stop classification and lifecycle already fit a recoverable stop

**[verified]** `requestBudgetStop` aborts the in-flight turn without aborting the monitor. `runTurn` swallows that abort while `budgetStopRequested()` (or a yield turn-stop) holds. `abortKind()` reports `"budget"` for a soft stop, so the lifecycle leaves the agent `idle` and resumable. Isolation applies changes only when `exitCode === 0 && !aborted`, so an aborted isolated run is captured, not applied; `result-summary.ts` does not label isolated runs resumable. Reusing the budget-stop flag gives a trip all of this for free.

#### F6. `task.structured` is off by default: no `yield`

**[verified]** With `task.structured: false` a subagent has no `yield` tool; its last assistant message is the result (the bundled subagent system prompt has a no-`yield` branch for exactly this case). The forced final turn then runs with `toolChoice: "none"`. A status note must work as plain JSON text, parsed leniently. `yield` is an optional vehicle for structured agents.

#### F7. Subagent context is not monotonic

**[verified]** `createSubagentSettings` forces `compaction.midTurnEnabled: true`. After a compaction the context shrinks. Breakpoints at 25/50/75 percent **of the window** would re-fire after each compaction and mean different amounts of work on different windows. Use budget-relative meters (requests, billable tokens, active minutes) and treat compaction count as a signal.

#### F8. Weakness belongs to the model, not the agent type

**[verified]** `softRequestBudgetFor(agentName, settings)` is keyed by agent name only, and the run monitor is built before the model is resolved. With per-call `model`, the same `task` agent runs flash or sonnet. Policy must be keyed by **(agent, resolved model)**, so the adapter attaches after the session exists (`monitor.setActiveSession(session)`, where `session.model` is known). Approval reads settings live, so overlay writes after creation still bind.

#### F9. Four monitor sites, one that matters, running on worker threads

**[verified]** Monitors are created in `runSubprocessOnThisThread` (primary run), `runSubagentFollowUpTurn`, `attachIrcWakeTurnMonitor`, `observeSubagentRun`. v1 targets the primary run only; follow-ups and wake turns are short and externally triggered. A run executes on its home thread (a worker at 9 or more concurrent subagents), so the engine must be thread-local and pure. Inline extension factories do not reach workers.

#### F10. The advisor is a complement, not a substitute

**[verified]** The advisor can already review a subagent (`task.agentAdvisor` plus a `WATCHDOG.yml` entry with `scope: subagent`), with its own cadence. It costs a model call per review, can only advise, and cannot flag a partial result or escalate. The model-free watchdog and the advisor are tiers: free and narrow versus paid and broad.

#### F11. Child to parent: what exists

**[verified]** The parent receives the `<task-result>` envelope by async result injection (inline up to 11,500 characters). `<abort-reason>` plus the resumable hint already tell it to resume via `write agent://<id>`. A write reaches a running child at its next tool-call boundary and revives an idle or parked one with a wake turn, so a resume with guidance already works. `agent://<id>` on an unpublished run returns progress and the latest assistant text. `sendStepReport` sends non-terminal IRC `progress` notes. The design needs no new transport.

## 4. Evaluation of the proposed ideas

| Idea | Verdict | Reasoning and change |
| --- | --- | --- |
| (a) Context-size breakpoints, pause, structured note | **Keep, reshape** | Meter on a budget-relative scale, not the window (F7). Use a **side turn, not a pause**: pausing aborts a half-generated turn and wastes its tokens. The note is a claim; trips fire on facts. Opt-in because it costs a request. The existing probe already covers the free part (F2). |
| (b) Wall-time breakpoints | **Keep, reshape** | A soft/stop ladder on **active** time (wall minus wait-class tools and retry sleep), per agent and model. `task.maxRuntimeMs` stays as the hard backstop. |
| (c) Tripwires, zero model cost | **Keep: this is the core** | See below. |
| (d) Escalation to the parent, model ladder | **Keep, parent-mediated first** | Flagged partial result plus ladder advice. Auto re-spawn is a later opt-in. In-place promotion dropped (F4; also inherits the weak model's poisoned context). |
| (e) Triage from `solutionSpace` / `effort` | **Defer to shadow mode** | `auto-thinking` already classifies `solutionSpace` into difficulty tiers and `sharedJudgmentCache` exists. Log `{difficulty, model, trips}` first; the watchdog's trips are the labels that tell whether the classifier predicts anything. A closed task can still defeat flash, so expected recall is unknown. |
| (f) Per-agent budget, hard stop, partial result | **Mostly exists** | Requests ladder exists. Add time and billable-token meters on the same ladder. Record per (agent, model). Partial result becomes visible (F1). |

**Tripwires (c), item by item**

| Proposed | Decision | Why |
| --- | --- | --- |
| Edits outside declared target paths | Keep, declared paths only | Detect post-exec in v1 (paths come from edit/write details and bash/eval `details.changes`). Pre-exec prevention needs a gate; path *denial* already exists as `tools.restrictedFolders` (headless subagents are refused). Paths inferred from the assignment's `# Target` section are advisory only (info level). |
| Same failing command more than twice | Keep, redefined | Same tool and args **and** same result digest **and** no successful mutation in between. The existing guard needs 5 consecutive identical turns and only steers. |
| Forbidden-command patterns | Keep as **prevention**, not regex | Compose per-spawn deny rules into the child's `bash.patterns` (F3). Repeat refusals count as a trip. |
| Test or check counts going down | **Drop** | Needs per-runner output parsing; fragile. A run whose output changes already resets the repeat counter. |
| No file changes after N tool calls | Demote | Read-only agents legitimately never edit. Only for agents declared `expects: edits`; off by default. |

**Added by this study:** flag partial results structurally (closes F1); principle "facts over claims"; profiles keyed by model (F8); error-rate, compaction-thrash and refusal-repeat signals; probe-stall rule (F2); a cheap pull path for the latest note; `bash.patterns` as the home for hard rules.

**Considered and dropped:** the harness running a verification command mid-flight (contradicts the existing "no builds mid-flight" rule and races the child in a shared tree); parsing test output; regex over bash text; in-place model promotion; self-reported confidence as a trigger; pausing at breakpoints.

## 5. Design (proposed)

### 5.1 Principles

1. **Prevent, then detect, then ask.** A deny rule beats a notice beats a note.
2. **Facts over claims.** Trips fire on measured events. A weak model's self-report is unreliable evidence: Xiong et al. find that LLMs verbalizing confidence tend to be overconfident, that calibration improves with model capability, and that all methods struggle on hard tasks ([ICLR 2024](https://arxiv.org/abs/2306.13063)). **[inference]** Their setting is QA, not agent runs; the direction is what matters here.
3. **Zero model cost until something happens.** Checkpoints are opt-in.
4. **One stop path.** Reuse the budget-stop flag; the first stop reason wins.
5. **Pure engine, thin adapter, fork-only files.**
6. **Fail open.** A watchdog error is logged and disables the watchdog for that run; it never fails a run.
7. **The parent decides** by default.
8. **Project layers may tighten, never loosen.** Mirror `perCallModelEnabled`: read the enable switch and deny rules through `settings.grantAuthority()`, because the agent can write repository settings and settings reload before each spawn.

### 5.2 Components

```text
packages/coding-agent/src/task/watchdog/
  settings.ts   register() domain: task.watchdog.*, task.agentWatchdog
  policy.ts     profile resolution (agent x resolved model), validation, deny-rule composition
  facts.ts      session event -> normalized facts (call digest, failure marker, mutated paths, usage, compaction)
  engine.ts     pure state machine: facts in, signals out; no I/O; injected clock
  note.ts       checkpoint prompt, lenient parse, claim-versus-fact cross-check
  adapter.ts    attach(session, monitor, policy): subscribe, run engine, steer / stop / probe, journal, dispose
packages/coding-agent/src/prompts/system/
  subagent-watchdog-steer.md        one-line warn notice
  subagent-watchdog-stop.md         forced final turn: status note request
  subagent-watchdog-reason.md       abort-reason text for the parent
  subagent-watchdog-checkpoint.md   opt-in side-turn status request
packages/coding-agent/test/task/watchdog-*.test.ts
```

Prompts are `.md` templates (repo rule), with `bun run gen:prompts` regenerating the typed `.d.md.ts` files.

### 5.3 Config surface

**Settings** (new domain file, two lines in `config/all-settings.ts`):

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `task.watchdog.mode` | enum `off`, `shadow`, `enforce` | `off` | `shadow` records signals and takes no action |
| `task.watchdog.profiles` | record | built-ins | Override or add thresholds for `light`, `standard`, `strict` or custom names |
| `task.watchdog.byModel` | record | `{}` | Resolved model selector (`provider/id`, `provider/*`) to profile; this is where flash gets its profile |
| `task.agentWatchdog` | record | `{}` | Agent name to profile or `"off"`; outranks `byModel`; same shape as `task.agentAdvisor` |
| `task.watchdog.ladder` | record | `{}` | Model selector to ordered stronger rungs; `retry.fallbackChains` grammar, separate record so an outage fallback never means "stronger" |
| `task.watchdog.escalation` | enum `advise`, `auto` | `advise` | `auto` is step 6 |
| `task.watchdog.maxHops` | number | `1` | Auto-escalation hops per task (step 6) |

**Agent frontmatter** (same pattern as `advisor` and `prewalk` in `discovery/helpers.ts`): `watchdog: <profile>` or `false`. A user can define a `flash-edit` agent type with its own profile, which needs no schema change.

**Optional task item field, gated and absent by default** (same pattern as `model?` in `getTaskSchema`): `watch?: "light" | "standard" | "strict"`. A richer `guard?: { deny?, paths?, stop? }` only if per-task enforcement proves necessary. Token costs in [§6](#6-cost-of-the-feature-itself).

**Resolution order:** operator records pick the base profile in this order: `task.agentWatchdog[agent]`, agent frontmatter, `task.watchdog.byModel[resolved model]`, else `off`. A task item's `watch` can only raise the base profile, never lower it; project layers likewise ([§5.1](#51-principles), principle 8).

### 5.4 Event flow

```text
child AgentSession --events--> run monitor (existing) --progress, usage, budget--> registry, UI, wire
       |                              ^
       | subscribe                    | requestRecoverableStop(reason)      [new, about 10 lines]
       v                              |
 WatchdogAdapter (new) --facts--> WatchdogEngine (new, pure) --signals--+
       |    ^                                                           |
       |    +-- status note <-- runEphemeralTurn (opt-in, cached) <------+  meter crossed
       |
       +-- info -> journal entry "watchdog", progress.watchdog, logger
       +-- warn -> session.sendUserMessage(steer), at most 2 per run
       +-- trip -> monitor stop -> driver forced final turn (tools off) -> note
                    -> SingleResult { aborted, abortReason, output = note }
                    -> <task-result status="cancelled"> to the parent
                    -> parent or user: resume with guidance, re-spawn on next rung, take over
```

Evaluation happens at tool-end and message-end boundaries, like the soft budget; a timer only sets a pending flag that the next boundary evaluates. `task.maxRuntimeMs` remains the hard backstop.

### 5.5 Signals

All inputs come from events the monitor already receives: `toolName`, args captured at `tool_execution_start`, `isError`, `result.details` (`exitCode`, `path`, `changes`), usage, `auto_compaction_end`, `auto_retry_start`.

| Signal | Measured as | Warn / trip | False-positive guard |
| --- | --- | --- | --- |
| `repeat-fail` | Same tool and canonical args failed (`isError` or non-zero `details.exitCode`) with the same bounded result digest; no successful mutation since the first | 3 / 5 | Any successful edit or write, or a bash run that reports `details.changes`, resets every streak. Different output resets that streak. Polling tools use the existing `exemptTools` list. |
| `denied-repeat` | Calls refused by policy | none / 2 | Needs the `denyError` marker (step 3) |
| `scope` | Successful mutation outside declared `paths` | 1 / 3 | Only when `paths` are declared; paths normalized to the cwd; `local://` excluded |
| `error-rate` | Failed share of the last 20 calls | 12 / 16 | Minimum 20 calls; refusals excluded |
| `compaction-thrash` | Successful auto-compactions in one run | 2 / 3 | |
| `time` | Active minutes: wall minus `wait`-class tools minus retry sleep | 10 / 15 | Evaluated at boundaries; per (agent, model) |
| `tokens` | Billable tokens (`progress.tokens`, cache reads excluded) | profile | |
| `requests` | Existing soft budget | existing | Not duplicated |
| `no-edit-stall` | N calls, zero mutations | 40 / none | Only for profiles with `expects: edits`; off by default |
| `probe-stall` | Completion estimate not rising across two probes while requests grew by 30 or more | warn only | Only where the existing probe runs |
| note-derived | `self-stuck` (blockers twice), `claim-mismatch` (a claimed file never touched), `no-progress` (`remaining` not shrinking), `format-failure` (info only, never trips) | per profile | Opt-in checkpoints only |

No trip fires before a minimum request count (default 8). Thresholds in the table are the `standard` profile.

**Profile starting values.** These are hypotheses taken from existing defaults (loop guard 5, request budget 200), not from data. Step 2's shadow mode exists to replace them with measured values.

| | `light` | `standard` | `strict` |
| --- | --- | --- | --- |
| `repeat-fail` warn / trip | 4 / 6 | 3 / 5 | 3 / 4 |
| `denied-repeat` trip | 3 | 2 | 2 |
| `error-rate` warn / trip | off | 12 / 16 | 10 / 14 |
| `compaction-thrash` warn / trip | off | 2 / 3 | 2 / 2 |
| `time` soft / stop (active min) | off | 10 / 15 | 6 / 10 |
| `scope` | warn | warn 1 / trip 3 | trip 1 |
| Checkpoints | off | off (existing probe only) | at 25, 50, 75 percent of the request budget |
| `self-stuck` trip | off | off | 2 notes |
| Minimum requests before any trip | 8 | 8 | 6 |

**Deny rules** are a profile field (`deny: string[]` of `bash.patterns` globs) composed into the child's overlay as `[...profile.deny, ...parentEffective]`.

### 5.6 Checkpoints and the status note (opt-in)

- **Trigger.** A meter crossing, once per level and never re-armed by a compaction. Each meter is a fraction of its own budget (requests of the soft request budget, minutes of the soft time, tokens of the token budget), so the trigger does not depend on the context window.
- **Mechanism.** `runEphemeralTurn` on the live session. The agent keeps running (no pause), the transcript is untouched, the prefix cache is reused. Usage is journaled with `purpose: "task-watchdog-checkpoint"`, like the completion probe.
- **Note schema** (model-written, lenient parse, caps enforced on parse):

```json
{"done":["src/parse.zig: tokenizer + parser"],"remaining":["tests for empty input"],"blockers":[],"next":"run zig build test"}
```

`done`, `remaining`: up to 5 items of at most 80 characters. `blockers`: up to 3 of at most 120, and it must include any instruction the model could not follow. `next`: at most 120.

- **Facts** (harness-written, never model-written): `trip`, `requests`, `tokens`, `activeMinutes`, `contextPercent`, `compactions`, `files` (path and edit count, from tool details), `lastError` (bounded), `evidence`.
- **Cross-checks.** `done` naming a file absent from `facts.files` raises `claim-mismatch`. `blockers` non-empty on two consecutive notes raises `self-stuck`. A note that fails to parse twice raises an info-level `format-failure` and never trips alone.
- **Pull path (step 4).** `agent://<id>` on a running agent already shows progress; a short "Watchdog" section with the latest note and facts (about 150 tokens) lets the parent read status without `history://<id>`.

### 5.7 Stop and escalation protocol

1. A trip is detected at a boundary and the adapter calls `monitor.requestRecoverableStop(reasonText)`.
2. The in-flight turn is aborted without aborting the run. The driver sends **one** forced final turn with tools off (`toolChoice: "none"`, or pinned to `yield` for structured agents), asking for the four-field note.
3. The run settles `aborted`, `exitCode 1`. The abort reason is rendered from `subagent-watchdog-reason.md`, for example:

   > Watchdog stop (repeat-fail): `zig build test` exit 1 x3, identical output, no edit between. 41 requests, 12 min. Files: src/a.zig (edit x3), src/b.zig (write). Next rung: zhipu-coding-plan/glm-5.3. Do not resume on the same model unchanged; if the note shows the task is beyond it, re-spawn on the next rung.

   The note is the run's output (`<id>.md`). The parent's envelope is the existing `<task-result status="cancelled">` with `<abort-reason>`; **no template change is needed in v1.** All harness strings pass through `escapeHarnessTags`.
4. Non-isolated agents stay `idle` and resumable (F5). Isolated runs are captured but not applied and are not resumable; the parent re-spawns or takes over.
5. **Parent options:** (i) `write agent://<id>` with corrective guidance and resume on the same model; (ii) re-spawn on the ladder's next rung with the note and `facts.files` in `context`, telling the successor to check `git diff` on those files before continuing; (iii) take over. The suggested rung is the first entry of `task.watchdog.ladder` for the resolved model that the parent may spawn (per-call models must already be operator-approved, so ladder rungs should also appear in `modelRoles`, in the agent's own `model`, or be the parent's current model).
6. **Auto mode (step 6, opt-in):** the task tool performs (ii) itself, at most `maxHops` (default 1), with a notice in the parent transcript and `session.maxCost` as the runaway backstop.

What the parent receives (illustrative; the markup is the existing `task-summary.md` template, rendered with the new reason text):

```text
<task-result id="Fixer" agent="task" status="cancelled" model="zhipu-coding-plan/glm-5.3-flash" duration="12m">
<abort-reason>Watchdog stop (repeat-fail): `zig build test` exit 1 x3, identical output, no edit between. 41 requests, 12 min. Files: src/a.zig (edit x3). Next rung: zhipu-coding-plan/glm-5.3. — the agent is still live with its full context; message it via `write agent://Fixer` to resume instead of redoing the work.</abort-reason>
<output>
{"done":["src/a.zig: parser"],"remaining":["wire into main","tests"],"blockers":["zig build test fails with the same lifetime error"],"next":"inspect arena lifetime in src/a.zig"}
</output>
</task-result>
```

### 5.8 Enforced by the harness versus only requested of the model

| Behaviour | Harness-enforced | Only requested |
| --- | --- | --- |
| A forbidden command does not run | Yes, pre-exec deny (F3) | The prompt text; observed insufficient |
| Stop at a trip, budget or time | Yes: abort at a boundary, forced final turn with tools off | The model must emit the note; format is best effort |
| Heed a warning | The steer is delivered | Heeding it |
| Note content | Prompt, lenient parse, length caps | Honesty and accuracy |
| Facts (files touched, counts, evidence) | Measured | |
| Out-of-scope edit | Detected post-exec in v1 | Prevention is v2 or a restricted folder |
| Escalation | Parent decision or opt-in ladder | The parent heeding advice |

### 5.9 Failure modes of the watchdog itself

| Risk | Mitigation |
| --- | --- |
| False trip on a healthy long task | Warn before trip; minimum request count; `shadow` first; a false trip costs one parent turn and a resume, not lost work |
| Warning ignored by a weak model | The ladder escalates to a stop, which does not depend on compliance |
| Junk or unparseable note | Facts still return; a bad note never trips alone |
| Concurrent budget and watchdog stops | One latch; first reason wins; one forced turn |
| Trip during isolated capture | Aborted runs are captured, never applied |
| Provider hang after a stop | `task.maxRuntimeMs` backstop; recommended at twice the soft time |
| Revival | Counters reset; policy re-derived from settings; per-task `watch` not persisted in v1 |
| Agent edits its own guard config | Enable switch and deny rules read through `grantAuthority()` |
| Note content injected into the parent | Length caps; `escapeHarnessTags`; never executed |
| Engine bug | Fail open: log, disable for that run |

## 6. Cost of the feature itself

Tokens are o200k counts, a proxy for GLM and Claude tokenizers (**[inference]** within about 15 percent). Existing artifacts are raw templates, so upper bounds. Method in [Appendix A](#appendix-a-measurement-method).

**Baselines (existing):** task tool template 1,213; task wire schema 86 (batch, defaults), 93 (per-call `model` on), 118 (isolation, effort and model); completion-probe prompt 425; yield reminder 385; budget notice 55; subagent system prompt 1,397; advisor system prompt 1,153; `task-summary.md` envelope 327.

| Item | When | Tokens | Frequency | Note |
| --- | --- | --- | --- | --- |
| Engine | always | 0 model tokens | n/a | One digest and a few map operations per tool call; a bounded ring buffer |
| Parent prompt, default | every request | **0** | n/a | No new field, no description line |
| Parent prompt, `watch` preset field | every request while enabled | 43 (16 schema + 27 line) | about 3.5 percent of the task template | Part of the prefix; billed as cache read where the provider caches it |
| Parent prompt, `guard` object field | every request while enabled | 112 (56 + 56) | about 9 percent | Only if per-task enforcement is needed |
| Child system prompt | n/a | **0** | n/a | Rules are enforced, not described |
| Warn steer | on a warn | 36 | at most 2 per run | Existing budget notice is 55 |
| Trip forced turn | on a trip | 70 in, 44 to 321 out | at most 1 per run | Replaces the budget-stop turn |
| Abort reason to the parent | on a trip | 68 | at most 1 per run | Plus the note: 44 typical, 321 at the caps |
| Checkpoint (opt-in) | per meter crossing | 115 in, 44 to 321 out, plus one cached prefix read | 0 by default; 3 in `strict` | |

**Overhead formula.** For a run of R requests at average context C, baseline input is about R x C. Three checkpoints cost at most 3 x C of prefix reads plus new tokens: about 1,300 at the note caps (3 x (115 + 321)) and about 500 for typical notes. At R = 60 (a 60-request budget) the prefix reads are at most about 5 percent of baseline; at R = 100 about 3 percent. Each request a trip avoids saves about C cached input tokens plus its output; a trip itself costs one request and the parent's 110 to 390 tokens. The existing completion probe already spends a similar side request up to four times in the first hour.

**Unknowns that matter.** Whether GLM prompt caching makes a side request cheap, and how the cache TTL compares with a checkpoint at 10 or more minutes (a cold prefix pays a full write): **[inference]**, measure in step 2 with the journal's usage entries ([question 2](#11-open-questions)).

## 7. Rollout

Each step is one commit or PR-sized change, independently useful and reversible with `task.watchdog.mode: off`.

| Step | Ships | Behaviour change | Upstream-owned files touched | Exit criterion |
| --- | --- | --- | --- | --- |
| 0 | Config only (§10, Option 0) | Hard rules refused; shorter runs | None | A flash child's `mise --version` is refused (manual check) |
| 1 | `facts.ts`, `engine.ts`, `policy.ts` and unit tests | None | None (new files) | Unit tests and `bun check` green |
| 2 | `settings.ts`, adapter in `shadow`, journal entry, `progress.watchdog`, logging | None except log and journal lines | `all-settings.ts` (2 lines), `executor.ts` (about 4), `task-details.ts` (about 2) | Real flash runs logged; thresholds revised from the log; side-request cost measured from the existing probe's journal entries |
| 3 | `enforce`: recoverable stop, steer on warn, abort-reason template, `denyError` marker | Stops and flags partial results | `executor.ts` (about 20), `subagent-yield-reminder.md` or a new template, `tools/approval.ts` (about 3) | Induced loop stops with a flagged result; existing budget tests unchanged |
| 4 | Checkpoints, status note, `agent://` pull section, `strict` profile | Opt-in cost | `agent-url-progress.md` | A checkpoint leaves the transcript untouched; cost within §6 |
| 5 | Ladder advice in the abort reason, gated `watch` field, `/agents` strip, optional envelope block | Parent ergonomics | `task/index.ts`, `task/types.ts`, `prompts/tools/task.md`, UI | Parent re-spawns on the suggested rung without prompting |
| 6 | Auto-escalation and spawn-time triage (shadow, then on); advisor `blocker` as a stop source | Opt-in automation | `structured-subagent.ts`, task tool | Trip labels show the triage predicts; capped cost |

The minimal useful slice is steps 1 to 3; steps 4 to 6 are optional. v1 covers the primary run of a task-tool spawn ([F9](#f9-four-monitor-sites-one-that-matters-running-on-worker-threads)); follow-up and wake turns and workpool runs are out of scope. A stepped spawn is one primary run, so a stop ends its chain exactly as a budget stop does. Work on a feature branch (the fork already uses `feature/eride-restore`).

## 8. Tests

Contract-level, per `AGENTS.md`: each names what a consumer sees if it regresses; no wording, default or wiring assertions; no `mock.module`.

**Engine (pure, injected clock):**

1. 3 identical failing calls with identical output and no mutation warn at 3 and trip at 5. *Regression: a loop runs unnoticed.*
2. Edit, test, edit, test with the same failing output does **not** warn. *Regression: the normal fix loop is falsely tripped, the costliest false positive.*
3. Same command with changing output does not count. *Regression: real progress is killed.*
4. `wait`-class tools and retry sleep are excluded from active time. *Regression: a long legitimate wait trips.*
5. A meter crosses once per level and does not re-fire after a compaction drops the context. *Regression: duplicate checkpoints.*
6. Note parser: code fence, surrounding prose and truncated arrays parse; lengths are clamped; two unparseable notes yield info only. *Regression: a junk note trips or crashes.*
7. `scope`: paths normalized (`../`, absolute versus relative); `local://` ignored. *Regression: escape via path form.*

**Policy:**

8. Resolution precedence; a project layer cannot loosen the operator's choice. *Regression: an agent-writable config disables the guard.*
9. Deny composition keeps the parent's effective rules, and the child's real `BashTool` refuses a matching command before execution, including inside `cd x && …`. *Regression: an overlay replace silently drops the user's rules.*

**Integration (`runSubprocess` with `fakeSession`, as in `executor-soft-budget.test.ts`):**

10. A trip stops the free-running turn, drives exactly one forced final turn with tools disabled, and the result is `aborted: true`, `exitCode: 1`, with the trip named; a non-isolated agent stays resumable. *Regression: a partial report reads as completed (F1).*
11. Budget stop and watchdog stop together: first reason wins, one forced turn. *Regression: double prompting.*
12. Isolated run plus trip: patch captured, not applied. *Regression: a half-done patch lands.*
13. Engine throws: the run completes and the watchdog is disabled for it. *Regression: the watchdog fails a healthy run.*
14. A note containing `</task-result>` cannot break out of the envelope. *Regression: injection into the parent.*
15. A checkpoint appends no session entries and journals usage with its purpose. *Regression: history or cache pollution.*

Existing suites run unchanged: `executor-soft-budget`, `executor-wall-clock`, `result-summary`.

## 9. Staying mergeable with upstream

**State.** The fork is 87 commits behind `upstream/main` after `v19.4.11`. In `task/` the only upstream movement is `executor.ts` (+51 lines) and `settings.ts` (2 lines): `executor.ts` is hot and takes nearly every task PR, so it is where conflicts will occur. Searches of `upstream/main` (task sources, docs, commit subjects) find no subagent watchdog, tripwire or escalation work.

**Rules** (from `DOWNSTREAM.md`, git history, `AGENTS.md`):

- Fork-only logic in **new files** with their own tests (precedent: `utils/eride-restore.ts` plus `test/eride-restore.test.ts`, 382 new lines in two new files; the integration commit touched four existing files for 28 insertions and 5 deletions).
- Touch points are one to a few lines. No edits inside `processEvent`.
- One logical change per commit, conventional subjects (`feat(coding-agent): …`).
- User-facing entry under `## [Unreleased]` in `packages/coding-agent/CHANGELOG.md`; a bullet under "Changes on top of upstream" in `DOWNSTREAM_CHANGELOG.md`; release as `<upstream>-egon.N`.
- Merge upstream **release tags only**, never `upstream/main`.
- Prompts as `.md` templates; settings via `register()` in a domain file; `#private` fields; no inline imports; central helpers first; `bun check`, never `tsc`.

**Touch points in upstream-owned files**

| File | Change | Size | Conflict risk | Mitigation |
| --- | --- | --- | --- | --- |
| `config/all-settings.ts` | Import and `DOMAINS` entry | 2 lines | Low | Place beside `taskSettings` |
| `task/executor.ts` | (1) Generalize `requestBudgetStop` into a reason-carrying recoverable stop; `resolveAbortReasonText` uses the reason; `driveSessionToResult` marks a watchdog stop `aborted`. (2) After `monitor.setActiveSession(session)` in `runSubprocessOnThisThread`: attach the adapter, dispose in `monitor.finish()` | About 25 | Medium to high | Land (1) as its own behaviour-neutral commit; keep (2) to about 4 lines |
| `prompts/system/subagent-yield-reminder.md` | `stopReason` branch, or a new template and a one-line selection | About 6 | Medium | Prefer the new template |
| `task/task-details.ts` | Optional `watchdog?` field | 2 to 4 | Low | |
| `discovery/helpers.ts`, `task/types.ts` | `watchdog` frontmatter | About 8 | Low | Same pattern as `advisor` |
| `tools/approval.ts` | Marker on `denyError` | About 3 | Low | Step 3 |
| `task/index.ts`, `task/types.ts`, `prompts/tools/task.md` | Gated `watch` field | About 15 | Medium | Step 5, optional; follows `perCallModel` |

**After each upstream merge:** run the watchdog tests and `executor-soft-budget`, `executor-wall-clock`; diff `git log upstream/main -- packages/coding-agent/src/task/executor.ts`; re-check that the budget-stop flag still gates `runTurn`'s swallow of the abort.

**Upstream path.** `CONTRIBUTING.md` asks that major features be discussed on Discord before code. The F1 fix (a stop that delivered a report must read as partial) is small and generic and could go upstream alone; that would shrink the fork delta in `executor.ts` ([question 12](#11-open-questions)).

## 10. Alternatives and recommendation

### Option 0: configuration only, available today

```yaml
# ~/.omp/agent/config.yml (operator layer) -- sketched from the docs and source; not executed
bash:
   patterns:
      - match: "mise"
        approval: deny
      - match: "mise *"
        approval: deny
      - match: "* mise *"      # wrappers: timeout, sh -c, xargs
        approval: deny
      - match: "pkill *"
        approval: deny
task:
   maxRuntimeMs: 900000          # hard 15 min backstop, no report
   agentSoftRequestBudget:
      task: 60                   # steer at 60, forced report at 90, abort 5 requests later
```

Caveats, all **[verified]** unless noted: the rules also refuse the main agent; the budget key is the agent name (so it applies to `task` whichever model it runs); `eval` can still shell out, so give the watched agent a `tools:` list without `eval`; `maxRuntimeMs` aborts without a report; a budget-stop report reads as completed (F1). Optional LLM tier: `task.agentAdvisor: { task: "on" }` plus a `WATCHDOG.yml` advisor with `scope: subagent`, `reviewInterval: 6` and an instruction to raise a `blocker` when an explicit prohibition is breached (costs tokens; untested).

**Covers** forbidden commands and runaway length. **Does not** cover loops beyond the existing guard, scope, flagged partial results or escalation.

### Option A: in-core watchdog, parent-mediated escalation (recommended)

The design above: pure engine plus adapter, budget-stop reuse, flagged partial results, ladder advice. **Covers** G1 to G6. **Cost:** zero tokens by default; about 25 lines in `executor.ts` plus new files. **Risks:** the `executor.ts` conflict surface; threshold calibration, hence `shadow` first.

### Option B: extension-only (user-level, no repo change)

A parent-side extension subscribes to `task:subagent:progress` on the shared event bus (**[inference]**: `sdk.ts` hands one `EventBus` to the extension loader and the task tool; the end-to-end delivery was not exercised) and reads progress (`recentTools`, requests, tokens, `contextTokens`, cost, duration). It runs the same engine and, on a trip, calls `ctx.cancelAsyncJob(id)` plus `pi.sendUserMessage` to steer the parent. A child-side extension can add `tool_call` deny gates. **Covers** deny, time, request, token and context meters, and approximate loop detection, with **zero fork delta** and hot reload. **Cannot** deliver a forced status note or a flagged partial result (a cancel, or a child-side `ctx.abort()`, yields a bare abort with no cause, for example "Cancelled by caller" or the assistant's "Request was aborted" **[inference]**); sees only the last 5 tools, so no result digests or file paths from bash; inline factories do not reach worker threads; `session_stop` never fires for subagents. Acceptable as a stopgap, not as the destination.

### Option C: model-based supervision (advisor or judge)

At breakpoints a stronger model reviews the diff and the note, or the existing advisor runs with a tight cadence. **Covers** semantic errors, the only generic detector of the lifetime-bug class. **Cost:** a model call per review; **fork delta:** none for the advisor route. It is a complement: offer it as a `strict`-profile option (step 6 can map an advisor `blocker` onto the same stop path), not as the foundation, since the stated problem is cost.

### Comparison

| | Option 0 | Option A | Option B | Option C |
| --- | --- | --- | --- | --- |
| Hard-rule prevention | Yes | Yes (reuses it) | Partly (extension gate) | No |
| Loop, time, token signals | Partly | Yes | Approximate | No |
| Flagged partial result | No | Yes | No | No |
| Escalation advice | No | Yes | Parent steer only | No |
| Catches quiet wrongness | No | No | No | Partly |
| Extra tokens by default | 0 | 0 | 0 | Per review |
| Fork delta | None | Small, concentrated in `executor.ts` | None | None |
| Works on worker threads | Yes | Yes | No for inline factories | Yes |

### Recommendation

1. **Do Option 0 now.** It needs no code and addresses the observed rule violation and the unbounded run.
2. **Build Option A** in the §7 order. Step 2's `shadow` mode doubles as the calibration data; a throwaway extension prototype (Option B) would produce the same data with more discarded work.
3. **Offer Option C** only as an opt-in tier for high-stakes tasks.
4. **Defer auto-escalation and spawn-time triage** until trip data exists.
5. **Keep join-time verification** as the control for quiet wrongness; no cheap detector replaces it.

## 11. Open questions

Each carries the assumption used in this document.

1. **Which failure costs you most** (rule violations, wrong code, runaway time, partial edits)? Assumed: rule violations and runaway time, which sets the §7 order.
2. **What does your GLM plan meter** (prompts, tokens, rolling windows)? It decides whether the token meter or the request meter is the right budget, and whether side requests are cheap. Assumed: requests and tokens both matter.
3. **Do you use `task.isolation`?** Assumed: no, so partial edits sit in the shared tree and the successor must check `git diff` first.
4. **Is `task.structured` off in your sessions?** Assumed: yes (F6), so notes are plain JSON text.
5. **How is the cheap model chosen: per-call `model`, or `task.agentModelOverrides`?** Assumed: per-call, so profiles key on the resolved model (F8).
6. **May a trip auto-escalate and spend more, and with what cap?** Assumed: no; advice only until step 6.
7. **Should hard-rule denies also apply to the main agent?** Option 0's `bash.patterns` do. A profile `deny` applies to watched subagents only. Assumed: subagents only is preferred.
8. **Should a trip notify you in the TUI**, or only the parent model? Assumed: the existing aborted-card text is enough for now.
9. **May shadow-mode records live in the child's session JSONL** (a `watchdog` entry per signal) for later analysis through `omp stats` or a small script?
10. **Name:** keep `watchdog`, or use `guard` to avoid confusion with `WATCHDOG.yml`?
11. **Is a native `judge` role configured?** It gates the triage classifier in step 6.
12. **Upstream appetite:** should the F1 fix be proposed upstream as a standalone change (Discord first, per `CONTRIBUTING.md`)?

## Appendix A: measurement method

- Tokenizer: `gpt-tokenizer` 4.1.2, encoding `o200k_base`, from the repo's `node_modules`.
- Runtime: the real Bun 1.4.4 binary invoked directly (not through the mise shim), under `systemd-run --user --scope -p MemoryMax=8G -p MemorySwapMax=0` with a timeout.
- Existing artifacts: raw bytes of `prompts/tools/task.md`, `prompts/system/subagent-completion-probe.md`, `subagent-yield-reminder.md`, `subagent-system-prompt.md`, `prompts/tools/task-summary.md`, `prompts/advisor/system.md`, and the rendered budget-notice string. Raw templates include inactive conditional branches, so they are upper bounds.
- Wire schema: `getTaskSchema(...).toJsonSchema()` serialized to JSON for three option sets.
- Candidate texts: drafts of the steer, stop reminder, checkpoint request, abort reason, `guard` and `watch` field fragments, and a note at the proposed caps (5 x 80, 5 x 80, 3 x 120, 120 characters) versus a typical note.
- Scratch scripts lived in `/tmp` and were deleted; nothing was written into the repository except this file.

## Appendix B: source index

Symbols over line numbers (line numbers drift). Basis: `b7e40ba638`.

| Topic | Location |
| --- | --- |
| Run monitor, soft budget, abort machinery, forced final turn | `packages/coding-agent/src/task/executor.ts`: `createSubagentRunMonitor`, `evaluateSoftRequestBudget`, `requestBudgetStop`, `requestAbort`, `resolveAbortReasonText`, `driveSessionToResult`, `runYieldLadder`, `finalizeRunResult` |
| Budget constants and notice | `executor.ts`: `SOFT_REQUEST_BUDGET`, `BUDGET_STOP_GRACE_REQUESTS`, `buildBudgetNotice` |
| Subagent settings overlay | `executor.ts`: `createSubagentSettings` |
| Completion probe | `task/completion-probe.ts`; `prompts/system/subagent-completion-probe.md` |
| Ephemeral side turn | `session/agent-session.ts`: `runEphemeralTurn` |
| Loop guard | `packages/ai/src/utils/tool-call-loop-guard.ts`; `session/stream-guards.ts`; `session/settings-tool-call-loop-guard.ts` |
| `bash.patterns` and approval | `exec/settings.ts`; `tools/bash.ts` (`approval`, `#patternPolicies`); `tools/approval.ts` (`denyError`); `extensibility/extensions/wrapper.ts`; [approval-mode.md](./approval-mode.md) |
| Settings merge and authority | `config/settings.ts`: `overlay`, `#deepMerge`, `#mergeOverParent`, `grantAuthority`; `config/registry.ts` |
| Per-call model gate pattern | `task/settings.ts`: `perCallModelEnabled`; [task-agent-discovery.md](./task-agent-discovery.md) |
| Task schema gating pattern | `task/types.ts`: `getTaskSchema`, `createTaskSchema` |
| Result envelope | `task/result-summary.ts`; `prompts/tools/task-summary.md`; `task/task-details.ts` |
| Isolation on aborted runs | `task/isolation-runner.ts` |
| Child to parent notes | `task/steps.ts` |
| Advisor | `src/advisor/*`; [advisor-watchdog.md](./advisor-watchdog.md) |
| Prewalk, difficulty and prewalk classifiers | `session/prewalk.ts`; `auto-thinking/classifier.ts`; `auto-prewalk/classifier.ts` |
| Cost gate | `session/cost-gate.ts` |
| Extension hooks | [extensions.md](./extensions.md); `extensibility/extensions/types.ts` |
| Test patterns | `test/task/executor-soft-budget.test.ts`, `executor-wall-clock.test.ts`, helpers in `test/helpers/ucodingagen9.ts` |
| Fork conventions | `DOWNSTREAM.md`; `AGENTS.md`; `CONTRIBUTING.md`; precedent commits `5dc2a89486`, `7b3b9c53fd`, `687ba47411` |
| Agent loop and turn hooks | `packages/agent/src/agent-loop.ts`, `packages/agent/src/agent.ts` (`setOnTurnEnd`), `packages/agent/src/types.ts` (`AgentTurnEndContext`) |
| Registry, lifecycle, steering | `registry/agent-registry.ts`, `registry/agent-lifecycle.ts`, `irc/*`, `internal-urls/agent-protocol.ts` |
| Agent frontmatter parsing | `discovery/helpers.ts` (`advisor`, `prewalk`), `task/types.ts` (`AgentDefinition`) |
| Prompt typings | `scripts/gen-prompts.ts` (`bun run gen:prompts`) |
