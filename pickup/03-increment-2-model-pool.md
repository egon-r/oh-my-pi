# Pickup package 03 — Increment 2: model pool and task-strength mapping

| | |
| --- | --- |
| Status | **Design only. Not approved to implement.** Do not write code for this file. |
| Purpose | Record the agreed direction, what already exists, and the questions the fork owner must answer before any implementation starts. |
| Depends on | Increment 1 ([`02-increment-1-strict-model-policy.md`](02-increment-1-strict-model-policy.md)) merged. Its decision point is where the other gates attach. |

---

## 1. Origin — the fork owner's idea (paraphrased, recorded 2026-12-15)

omp's model settings map a few **roles** (`default`, `smol`, `slow`, `vision`, `memory`, …) to models. The owner wants the settings to work fundamentally differently:

- The user selects the **few models they actually want to work with** (a *model pool*). Most people only have a few; tuning for a few is better, cheaper and more efficient than maintaining a role table.
- Those pooled models are **mapped to the tasks they are strong at** (task-strength mapping) instead of the user hand-assigning every role.
- **Gates** decide per task whether it is **paused**, **re-evaluated**, **escalated** (to a stronger model in the pool), **de-escalated** (back to a cheaper one), or **asked of the user**.

The original note sketched this as a replacement (`modelRoles.*` → `modelPool`, `resolveRoleSelection` and the `find*` shortcuts removed, the model browser reworked). That sketch is **superseded** by the direction in section 5.

## 2. Why this is the same problem as increment 1

Both are one complaint: *which model runs a task is decided by resolution order, not by anything the user declared.* Today's ladder (code map section 2) is configured role → built-in list → role chain → `default` chain → parent's model → first model with a key. Nobody declares where the ladder may stop. Increment 1 closes the bottom rungs for agents that opt in. Increment 2 is about the top rungs: letting the user declare the pool and the mapping in one place instead of sixteen role slots, and making every step down the ladder a deliberate decision.

One vocabulary covers both. A per-task model policy is:

| Field | Meaning | Increment 1 | Increment 2 |
| --- | --- | --- | --- |
| `candidates` | Ordered selectors the task may run on | The agent's own patterns and role | Derived from the pool mapping |
| `boundary` | The set no transition may leave | The agent's own chain; never `default`, never the parent | The pool |
| `transitions` | What happens at each event that would leave the boundary | `onUnresolved`, `onNoAuth`, `onTargetUnavailable` → `fail` | Adds `onFailure` → `escalate` (within pool) or `ask`; `onCheaperAvailable` → `de-escalate`; `onQuota` → `pause`; `onCooldown` → `re-evaluate` |

## 3. What already exists

Most of the idea exists under other names. Build on these; do not rebuild them.

| Idea | Exists today | Where (code map) |
| --- | --- | --- |
| Model pool | `enabledModels`: an allow-list of models, path-scoped; empty means all | `K4`, `D8` |
| Task slots | Roles **are** task slots: `task`, `advisor`, `memory`, `tiny`, `commit`, `plan`, `widget`, `judge`, `smol`, `slow`, … plus any custom role | `K6`, `K7` |
| Strength mapping without user work | An unconfigured built-in role resolves through the catalog's built-in priority list; some roles alias others (`advisor` → `slow`, `memory`/`tiny`/`widget` → `smol`) | `R10`, `B1`, `B2` |
| Per-task model override | `task.agentModelOverrides` (agent name → selector or role alias) | `T4`, `T9` |
| Escalate on failure | `retry.fallbackChains` per role, per model, or per provider | `D9`, `R12`, `T20` |
| De-escalate | Prewalk hand-off to a cheaper model at the first edit; effort ceilings `task.maxEffort`, `task.maxEffortByModel` | `E23`–`E25`, `T3` |
| Pause | Advisor pauses on quota and resumes when a credential appears; `retry.maxDelayMs` waits out short blocks | `D14` |
| Re-evaluate | `retry.fallbackRevertPolicy: cooldown-expiry` returns to the primary after a cooldown | `D9` |
| Ask the user | Only for per-call `model` approval and tool approvals; nothing for model choice | `T1`, `T2` |
| Fail closed | Per-call `model`; advisor role; and increment 1's strict policy | `E14`, `D13`, package 02 |
| Saved assignments | `modelPresets` (`/modelpreset`), `modelTags`, `cycleOrder` | `K5` |

What is genuinely missing is not a mechanism but **one declared place** for candidates, boundary and transitions, and the two outcomes that have no implementation at all: `ask` for model choice, and an `escalate` that is not limited to provider failure.

## 4. Corrections to the original note

- **The KDL constraint was misapplied.** The original note said a task-strength mapping "keyed by model identity should follow the KDL strata". KDL (`packages/catalog/src/compat/rules/`) holds model-lineage truths baked into the catalog: which model is a thinking model, its effort ladder, provider deployment contracts. A user's pool and strength mapping are **preference** and belong in the settings layer (`config.yml`). Only *derived* facts may come from the catalog, and only through `classifyModel()`. Nothing in increment 2 requires a KDL change.
- **"Tuning for a few is cheaper than a role table" is a configuration-UX claim, not a resolution claim.** The resolver does not need to change to deliver it (section 5).

## 5. Direction agreed on 2026-12-20: derive, do not replace

Decision D5 in [`../pickup.md`](../pickup.md). The pool is a **derivation layer** in a new fork module: the user declares a pool and a mapping; the module expands it into the roles and chains the existing resolver already consumes. Roles stay the internal vocabulary.

Why not replace:

- Roles are load-bearing far beyond the picker: `@role` selectors in agent frontmatter, eval `completion()` tiers, judge and advisor resolution, the auth gateway, the model browser, cycle order.
- The resolver and executor are under active upstream development (347 commits on the three files since 2026-10-01; per-call model grants alone landed 2026-10-17). A replacement is a permanent merge-conflict surface, against the fork's own rule.
- Deriving is additive and default-off: users without a pool see no change.

### 5.1 Draft configuration (to be confirmed)

Illustrative only. Names and shape are open questions O2.2, O2.6 and O2.9.

```yaml
modelPool:
  - model: zhipu-coding-plan/glm-5.3:high
    tasks: [default, plan, review, advisor]
  - model: zhipu-coding-plan/glm-5.3-flash:high
    tasks: [smol, tiny, memory, widget]
    fallback: [zhipu-coding-plan/glm-5.3:high]
```

- `model` is one exact `provider/model-id[:level]` selector, the same contract as `task.perCallModel`.
- `tasks` names roles (built-in or custom). An entry with no `tasks` is in the pool but runs nothing unless escalated to.
- `fallback` is the entry's ordered chain, restricted to pool members.

### 5.2 Draft derivation rules

1. Every `tasks` entry becomes `modelRoles.<task> = <model>` **unless** the user configured that role explicitly (O2.6: explicit wins).
2. `fallback` becomes `retry.fallbackChains.<task>`; an entry without `fallback` gets an explicitly empty chain when the pool is active, so nothing inherits `default`'s.
3. The pool is the **boundary**: a derived role or chain that names a model outside the pool is a configuration error reported at load, never silently resolved.
4. Derivation is a session-scoped override on the settings object (the mechanism `installRetryFallbackRole` already uses, `T20`); the user's `config.yml` is never rewritten.
5. Agents whose role comes from the pool get the strict policy by default (O2.7): a pool member that is unavailable is refused, not substituted.

### 5.3 Draft gate mapping

| Gate (owner's term) | Event | Outcome today | Candidate outcome with a pool |
| --- | --- | --- | --- |
| Escalated | Model fails, or task judged too hard | Next chain entry, only on provider failure | `escalate`: next stronger pool member; `ask` before leaving the pool |
| De-escalated | Task is cheap enough | Prewalk hand-off at first edit (static) | `de-escalate`: next cheaper pool member by the same trigger |
| Paused | Quota or budget exhausted | Advisor-only pause; bounded waits | `pause` for any task, with a stated resume condition |
| Re-evaluated | Cooldown expired, credentials changed | Return to primary after cooldown | `re-evaluate`: re-run the mapping from the current facts |
| Asked of the user | Any transition that would leave the boundary | Nothing | `ask`: an interactive prompt; hosts without one refuse |

`fail` (increment 1) remains the outcome for a strict agent without a pool.

### 5.4 Where it attaches

| Concern | Site |
| --- | --- |
| Settings and validation | A new fork module next to `model-policy-settings.ts`, registered in `K3` |
| Derivation into roles and chains | `installRetryFallbackRole` pattern (`T20`), applied at session start and on config reload |
| Transition decisions | The decision point increment 1 establishes in `executor.ts` at `E12` and the prewalk gate; and run-time recovery in `session/retry-fallback-chains.ts` |
| Derived facts (if any) | `classifyModel()` from `@oh-my-pi/pi-catalog`; never string matching |
| Inspection | `/model` already lists roles; a "from pool" note is the minimum UI |

## 6. Invariants any implementation must keep

1. **No change for users without a pool.** Default-off, byte-for-byte.
2. **Monotonic strictness** (package 02, section 4.1) still holds; a pool may only make agents stricter.
3. **Never branch on model identity in TypeScript.** Strength ranks, if derived, come from `classifyModel()`; if declared, from settings.
4. **New files, minimal upstream edits.** Same rule as package 02, section 2.
5. **One definition per concept.** The pool derives roles; it does not introduce a second way to resolve a model.
6. **Every transition is visible.** A model change that the user did not declare is surfaced in the task result, never only logged.

## 7. Open questions for the fork owner

Answer these before any implementation. Each has a recommendation; the owner decides.

| ID | Question | Recommendation |
| --- | --- | --- |
| O2.1 | Is a pool configuration still wanted now that increment 1 plus `enabledModels`, roles and chains cover the safety side? Which concrete maintenance pain remains (for example: N roles × providers to keep in sync)? | Use increment 1 for a while and note the pains. Build the pool only for a pain that recurs. |
| O2.2 | Mapping direction: model → tasks (the original idea) or task → model list? | Model → tasks, using role names as the task vocabulary, because roles already are the task slots and every consumer understands them. |
| O2.3 | Strength rank: declared per pool entry, or derived from the catalog class? | Declared optionally by list order; derived from `classifyModel()` only when the user asks for a derived rank. |
| O2.4 | Which gates are must-have? | Escalate-within-pool on failure (which the derived chains already give) and ask-before-leaving-pool. Defer pause and re-evaluate until a concrete pain exists. |
| O2.5 | What does "ask the user" mean on each host: TUI prompt, ACP, RPC, headless `-p`? | TUI: an approval prompt like tool approval. ACP and RPC: refuse with the same `StrictModelError` shape. Headless: refuse. |
| O2.6 | When both `modelPool` and `modelRoles` are set, which wins? | An explicitly configured role wins; the pool fills only unconfigured roles. |
| O2.7 | Does a pool-derived agent get the strict policy by default? | Yes. A declared pool is a declared boundary. |
| O2.8 | Scope: subagent-facing roles first, or also the interactive session's `default`/`slow`/`smol`? | Subagent-facing roles first (`task`, `smol`, `slow`, `tiny`, `memory`, `widget`, `plan`, `advisor`), where the cost leaks are. |
| O2.9 | UI: config only, or a pool view in the model browser? | Config only first; add inspection when the configuration settles. |

## 8. How to proceed when approved

1. The owner answers section 7; record the answers as decisions in [`../pickup.md`](../pickup.md) and update this file.
2. Write an implementation spec in the shape of package 02: normative rules, exact error messages, a work plan with site IDs, a test table, traps, out-of-scope.
3. Implement behind a default-off setting, in new files under `packages/coding-agent/src/fork/`, with tests under `packages/coding-agent/test/fork/`.

## 9. Non-goals

- Replacing `modelRoles`, `resolveRoleSelection`, the built-in priority lists or the model browser.
- Any change to the KDL rule tree or to `packages/catalog/src/models.json`.
- Runtime model choice driven by task content ("this task looks hard, escalate") unless O2.4 asks for it; that is a classifier feature, not a settings feature.
- An upstream pull request.
