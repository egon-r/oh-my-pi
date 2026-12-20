# Pickup: explicit model policy for tasks (fork)

One design for two recorded pain points: subagents that silently run on the parent session's expensive model, and model settings built around a role table instead of the few models a person actually uses.

| | |
| --- | --- |
| Status | Increment 1 is specified and **ready to implement**. Increment 2 is **design only**. |
| Owner decision | 2026-12-20: "i agree" to one design in two increments; this package replaces the two earlier notes (history in section 9). |
| Code baseline | Commit `c7f0145482` on `main`, fork version `19.4.11-egon.10`. Line numbers in the package are valid for that commit; every site also carries a verbatim anchor. |
| Repository | `/home/egonr/Projects/oh-my-pi` (fork `egon-r/oh-my-pi` of `can1357/oh-my-pi`). |
| Consumer | `~/Projects/eride`, agent `glm-prewalk` (see [`pickup/04-verification.md`](pickup/04-verification.md#4-follow-up-in-the-consumer-repository-projects-eride)). |

## 0. How to use this package

| You are | Read |
| --- | --- |
| A model about to delegate increment 1 | This file, then hand out the task text below together with `pickup/02`, `pickup/01` and `pickup/04`. |
| The model implementing increment 1 | `pickup/02-increment-1-strict-model-policy.md` in full (it is the spec), `pickup/01-code-map.md` for the sites, `pickup/04-verification.md` to verify. This file for orientation. |
| A reviewer | This file, `pickup/02` sections 4, 6 and 7, `pickup/04`. |
| Anyone designing increment 2 | This file, then `pickup/03-increment-2-model-pool.md`. Do not start from the code. |

### Task text to hand to the implementer

```
Implement increment 1 of the model-policy pickup in /home/egonr/Projects/oh-my-pi.

Read, in this order, before editing anything:
1. /home/egonr/Projects/oh-my-pi/pickup.md
2. /home/egonr/Projects/oh-my-pi/pickup/02-increment-1-strict-model-policy.md — the whole file; it is the spec
3. /home/egonr/Projects/oh-my-pi/pickup/01-code-map.md — the site IDs (E12, R2, …) the spec refers to
4. /home/egonr/Projects/oh-my-pi/pickup/04-verification.md

Then: follow the work plan in 02 section 5 (steps 0–9), write the tests listed in 02 section 6,
make the doc changes in step 8, run the checks in 02 section 6.6, and finish with the report in 02 section 10.

Hard limits:
- Do NOT implement the global switch (02 appendix A) or anything from pickup/03-increment-2-model-pool.md.
- Do NOT commit, push or tag.
- Do NOT touch files you did not create that show up in `git status` (another change is in progress,
  uncommitted; the list is in 01 section 5). Never stash, revert or reformat them.
- New code lives in new files under packages/coding-agent/src/fork/ and packages/coding-agent/test/fork/.
  Upstream files get exactly the edits the spec lists, no more.
- If the spec is ambiguous, or a check fails on a file you did not change, stop and report. Do not guess.
```

## 1. The problem

When a subagent's own model cannot be used — its role is undefined, the role points at a model that does not exist, the provider's credentials have lapsed, the prewalk target is unavailable — omp does not fail. It runs the agent on the **parent session's model** and logs a warning to a file. For an agent meant to stay cheap, that is an uncontrolled cost leak, and the only signal is the `model="…"` field in the task result header.

The leak is not a typo in one function. Every model choice walks one implicit ladder — configured role → catalog built-in list → the role's retry chain → `default`'s chain → the parent session's model → the first model with a key — and nothing declares where that ladder may stop. The second pain point is the same thing seen from the configuration side: the owner wanted to declare *which few models* they use and *what each is for*, and to make every step down the ladder a deliberate decision.

## 2. Why the two earlier notes are one design

Both notes are the complaint "*which model runs a task is decided by resolution order, not by anything declared*". The fail-open note is its sharpest symptom; the settings note is the wish to declare the top of the ladder.

Most of the settings idea already exists under other names (details and site IDs in `pickup/01` and `pickup/03`):

| Idea | Exists today |
| --- | --- |
| A model pool | `enabledModels` allow-list |
| Tasks mapped to model strength | Roles are task slots (`task`, `advisor`, `memory`, `tiny`, `plan`, …); unconfigured roles resolve through catalog strength lists |
| Escalate / de-escalate / pause / re-evaluate | `retry.fallbackChains`, prewalk hand-off, advisor quota pause, `retry.fallbackRevertPolicy` |
| Fail closed | Per-call `model` and the advisor role already refuse; agent frontmatter does not |

What is missing is one declared **policy per task**: the candidates it may run on, the boundary no transition may leave, and what happens at each transition. The strict policy of increment 1 is the smallest complete instance: candidates = the agent's own declaration; boundary = its own chain; every transition that would leave it → `fail`.

## 3. The two increments

| Increment | What it adds | Status | Document |
| --- | --- | --- | --- |
| **1. Strict model policy** | Agent frontmatter `model-policy: strict` and the `task.agentModelPolicy` record. A strict agent is refused — a spawn error naming the agent and the fix, no child session, no tokens — instead of running on the parent's model, fuzzy-matching a mistyped selector, inheriting `default`'s chain, or finishing on the starting model when its prewalk target is missing. Default behavior for everyone else is unchanged. | **Ready to implement** | [`pickup/02-increment-1-strict-model-policy.md`](pickup/02-increment-1-strict-model-policy.md) |
| **2. Model pool and task-strength mapping** | A declared pool that derives roles and chains, plus further transition outcomes (`escalate` within the pool, `ask`, `pause`, `re-evaluate`) at the same decision point. | **Design only.** Blocked on the owner's answers to `pickup/03` section 7. | [`pickup/03-increment-2-model-pool.md`](pickup/03-increment-2-model-pool.md) |

Increment 1 ships first. It closes a live leak with a small change, and it defines the decision point and the error shape that increment 2 extends. Increment 2 must not be built as a replacement of `modelRoles`, the resolver or the model browser: those files take frequent upstream changes (347 commits on the resolver, executor and approval modules since 2026-10-01), and the fork's rule is new files plus minimal upstream edits so that upstream release tags still merge.

## 4. Decisions

Binding unless the owner edits this section. D2 and D3 were drafted in detail on 2026-12-20 under the owner's agreement to the framing in section 3; the owner may veto any line.

| ID | Decision |
| --- | --- |
| D1 | **One design, two increments.** Increment 1 first, as the seed of the per-task policy. Increment 2 layers on it. |
| D2 | **Policy vocabulary.** Frontmatter `model-policy: strict` and settings record `task.agentModelPolicy` (agent name → `strict` or `default`). Values are `strict` and `default`. Strictness is monotonic: a `strict` from the frontmatter, the operator layers or any live layer wins; `default` never downgrades it; a project layer can add strictness and cannot remove it. An invalid record value fails settings load. An invalid frontmatter value is warned and treated as `strict`. |
| D3 | **Strict rules.** G1 unresolved → refuse. G2 no credentials (after the agent's own later selectors) → refuse, never the parent's model. G3 a provider-qualified selector must match exactly; a bare fragment keeps normal matching (unconfigured built-in roles must keep working). G4 retry chain = the agent's own patterns and its role's own chain, never `default`'s. G5 a declared prewalk target that is unusable → refuse. Model rules apply only to agents that declare their own model; agents that inherit the session model and per-call `model` spawns are untouched. Rule IDs `G1`–`G5` are defined in `pickup/02`; they are not code-map site IDs. Full text: `pickup/02` section 4. |
| D4 | **Refuse before any state exists.** Every strict refusal is thrown before the launch-id reservation and the child session file, and reaches the task result through the executor's existing error path. |
| D5 | **Increment 2 derives, never replaces.** A pool configuration expands into `modelRoles` and `retry.fallbackChains` through a session-scoped override; roles stay the internal vocabulary. |
| D6 | **Pool and strength mapping are user preference, so they live in the settings layer.** The KDL rule tree is not involved. This corrects the 2026-12-15 note, which had placed the mapping under the KDL constraint. |
| D7 | **Increment 2 is not approved.** No code for it until the owner answers O2.1–O2.9 in `pickup/03` section 7. |
| D8 | **Fork layout.** New logic in `packages/coding-agent/src/fork/`, its tests in `packages/coding-agent/test/fork/`, with one- or two-line hooks into upstream files. No change to `src/fork/install.ts` is needed. |
| D9 | **No upstream pull request** is part of this work. |

## 5. Open decisions

| ID | Question | Default until the owner decides |
| --- | --- | --- |
| O1 | Add a global switch `task.modelPolicy: strict` that applies the strict rules to every agent declaring its own `model`? | **Not in the first pass.** The complete spec is `pickup/02` appendix A; add "include the global switch" to the task text to flip it. |
| O2.1–O2.9 | Increment 2: whether a pool is still wanted, mapping direction, strength rank, must-have gates, the `ask` surface per host, precedence against explicit roles, default strictness for pool-derived agents, scope, UI. | Not started. Questions and recommendations: `pickup/03` section 7. |

## 6. Rules for anyone working on this

- `AGENTS.md` at the repository root is authoritative for code, tests, docs and changelog. `pickup/02` section 2 condenses the rules that matter for increment 1.
- The fork's conventions are in `DOWNSTREAM.md`: never run upstream's `scripts/release.ts`, merge upstream release tags only, publish only the clean CI build.
- Never commit, push or tag unless told to in those words. Pushing and tagging need the owner's explicit authorization each time.

## 7. Work-tree state (2026-12-20)

Another change is in progress, **uncommitted and unrelated**: the fork's default-off slash commands and hidden settings groups. It owns these modified files: `packages/coding-agent/CHANGELOG.md`, `src/cli.ts`, `src/cli/config-cli.ts`, `src/config/settings-ui.ts`, `src/slash-commands/available-commands.ts`, `src/slash-commands/builtin-registry.ts`; and these untracked ones: `packages/coding-agent/src/fork/` (`install.ts`, `settings-policy.ts`, `slash-policy.ts`), `packages/coding-agent/test/fork/`. Do not touch them. The full note is `pickup/01` section 5. This package (`pickup.md`, `pickup/`) is untracked as well.

Practical consequence for increment 1: the `CHANGELOG.md` it must edit is already modified by the other change. Add the new line under `### Added` without altering any other line, and say so in the report.

## 8. Package contents

| File | Content |
| --- | --- |
| `pickup.md` | This file: orientation, decisions, open decisions, the task text. |
| [`pickup/01-code-map.md`](pickup/01-code-map.md) | Glossary; today's spawn pipeline step by step; every relevant site with line numbers and verbatim anchors (`E*` executor, `R*` resolver, `S*` SDK, `T*`/`K*`/`B*` task, settings and catalog modules, `D*` docs, `X*` tests); the table of hard-coded answers per consumer; work-tree state. |
| [`pickup/02-increment-1-strict-model-policy.md`](pickup/02-increment-1-strict-model-policy.md) | The implementation spec: rules, normative behavior, exact error messages, a nine-step work plan with reference code for the two new modules, the test tables, acceptance, traps, out of scope, report format, appendix A. |
| [`pickup/03-increment-2-model-pool.md`](pickup/03-increment-2-model-pool.md) | Design only: the original idea, what exists, corrections, the derive-don't-replace direction with draft configuration and gate mapping, invariants, open questions. |
| [`pickup/04-verification.md`](pickup/04-verification.md) | Manual reproduction before and after, where today's warnings live, automated checks, the eride follow-up, the release path, what was not verified. |

## 9. History

| Date | Note | Where it lives now |
| --- | --- | --- |
| 2026-12-15 | "Model settings redesign idea" (recorded, not implemented): a model pool of the few models the owner uses, mapped to the tasks they are strong at, with gates that pause, re-evaluate, escalate, de-escalate or ask. Its sketch of replacing `modelRoles.*` is superseded by D5. | `pickup/03` sections 1 and 5 |
| 2026-12-20 | "Subagent model resolution fails OPEN" (recorded, reproduced on `19.4.11-egon.10`, not implemented): five leak sites, the reproduced cases, a suggested opt-in fail-closed mode. | `pickup/01` section 2 (leaks), `pickup/04` section 2 (reproduction), `pickup/02` (the mode, specified) |
| 2026-12-20 | The owner judged both to be one issue; one design in two increments was agreed and this package written. | This file |

## 10. Verification status of this package

- Every site in `pickup/01` was read in the source at commit `c7f0145482`; each row's line range was checked against its anchor.
- The reference code in `pickup/02` was written against the real signatures and was **not compiled or run**. The spec says so wherever it matters; `bun check` and the tests are the arbiter.
- The leak itself was reproduced on 2026-12-20 (fork build `19.4.11-egon.10`) before this package existed; it was not re-run for this package.
- No file outside `pickup.md` and `pickup/` was created or changed while writing this package.
