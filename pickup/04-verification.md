# Pickup package 04 — Verification and reproduction

| | |
| --- | --- |
| Purpose | Reproduce the leak by hand, verify the fix, and carry it to the repository that needs it. |
| Applies to | Increment 1 ([`02-increment-1-strict-model-policy.md`](02-increment-1-strict-model-policy.md)). Automated checks are listed there (section 6.6); this file adds the manual reproduction, the follow-up in the consumer repository, and the release path. |

---

## 1. Honesty note

The code in package 02 is a reference written and reviewed against the source, **not compiled** in the session that wrote this package. The reproduction table in section 2 was observed on 2026-12-20 with fork build `19.4.11-egon.10`, before the fix existed; it was not re-run while writing this package. Treat everything here as instructions to verify, not as results.

## 2. Manual reproduction

### 2.1 Prerequisites

- An omp build from this fork (today: `19.4.11-egon.10` through mise, see `DOWNSTREAM.md`). For the "after" column you need a build that contains increment 1.
- A repository to run omp in. Any Git repository works; the real consumer is `~/Projects/eride`.
- The session's model must be one you can recognize in a result header (for example an Anthropic model). The leak shows up as *that* model appearing for an agent that asked for something else.

### 2.2 Throwaway agents

Create these files under `<repo>/.omp/agents/` (project) or `~/.omp/agent/agents/` (user). Discovery is live: a running session picks up new agent files and roles without a restart (`D4` in the code map).

```md
---
name: repro-undefined-role
description: Reproduction agent whose role is defined nowhere.
model: "@zz-no-such-role"
---

Reply with the single word DONE. Do not use any tools.
```

```md
---
name: repro-missing-model
description: Reproduction agent whose role points at a model that does not exist.
model: "@repro-missing"
---

Reply with the single word DONE. Do not use any tools.
```

And in `<repo>/.omp/config.yml`:

```yaml
modelRoles:
  repro-missing: nonexistent/model-x:high
```

For the "after" column, add `model-policy: strict` to each agent's frontmatter.

### 2.3 Spawn

In an omp session in that repository, say:

> Use the task tool to run the agent `repro-undefined-role` with the task text `Reply with the single word DONE.` Do not pass `model`. When it returns, paste the result header line verbatim.

Repeat for `repro-missing-model`. Then check two things:

1. The **result header**: the `model="…"` field names the model the child actually ran on.
2. The **task error**: a refused spawn returns an error instead of a result.

### 2.4 Expected observations

| Case | Before the fix (`19.4.11-egon.10`) | After the fix, agent without `model-policy` | After the fix, agent with `model-policy: strict` |
| --- | --- | --- | --- |
| Role defined nowhere (`@zz-no-such-role`) | Header shows the session's model. No error, no warning in the result. | Same as before (default policy unchanged). | Spawn error: `StrictModelError: Agent "repro-undefined-role" has model policy "strict" and none of its model selectors matched an available model: …` |
| Role → non-existent model (`nonexistent/model-x:high`) | Header shows the session's model. | Same as before. | Spawn error: `StrictModelError: Agent "repro-missing-model" has model policy "strict" and none of its model selectors matched an available model: nonexistent/model-x:high. …` — with no `Did you mean` hint, because the registry has no model of that provider |
| Real role, expired or missing credentials for its provider | Header shows the session's model; only a `logger.warn` line in `~/.omp/logs/`. | Same as before. | Spawn error: `… resolved to <provider>/<id>, but that model has no working credentials …` |
| Real role with credentials | Works: header shows the role's model. | Same. | Same; header shows the role's model. |
| Real role, `prewalk: "@some-unavailable-role"` | Works on the start model, prewalk silently skipped. | Same. | Spawn error: `… declares prewalk target "@some-unavailable-role", which does not resolve …` |

The "expired credentials" row needs a provider key that exists but is rejected, or a provider whose credentials you remove for the test. Skip it by hand if that is inconvenient; test S2 in package 02 covers the same path.

### 2.5 Where the warning lives today

For the default policy the only signals are `logger.warn` lines in `~/.omp/logs/omp.YYYY-MM-DD.log`:

- `Subagent model resolution warning` (unresolved pattern).
- `Subagent model has no working credentials; falling back to parent session model`.
- `Subagent prewalk target unavailable; skipping prewalk`.

### 2.6 Cleanup

Delete the throwaway agent files and the `repro-missing` role.

## 3. Automated checks

The commands are in package 02, section 6.6. Summary: the two new test files; the existing resolver, SDK model-selection, retry-chain, revival, per-call, prewalk and advisor tests; then `bun check` from the repository root.

A targeted way to watch a single case while developing:

```sh
bun test packages/coding-agent/test/fork/model-policy.test.ts -t "refuses a strict agent whose role is undefined"
```

## 4. Follow-up in the consumer repository (`~/Projects/eride`)

Do this only after a fork build that contains increment 1 is installed.

1. `~/Projects/eride/.omp/agents/glm-prewalk.md`: add `model-policy: strict` to the frontmatter, next to `model: "@subagent-prewalk-big"`.
2. `~/Projects/eride/AGENTS.md`, section "Subagents": delete the bullet that begins "omp does not fail on an undefined or unavailable role" and ends with "Fix tracked in the omp fork's `pickup.md`". That bullet carries both the warning and the "check the result header" workaround, so nothing has to replace it. If a reminder is wanted, use one sentence: `glm-prewalk` is strict (`model-policy: strict`); a spawn error that names a role or credentials means that role or credential is broken — fix it, do not retry on another agent or model.
3. Verify: spawn `glm-prewalk` once and confirm the header shows `zhipu-coding-plan/glm-5.3…`. Then temporarily break a role value and confirm the spawn is refused with `StrictModelError`. Restore it.

Context: that repository defines `glm-prewalk` with `model: "@subagent-prewalk-big"` and `prewalk: "@subagent-prewalk-small"`; the roles live in its `.omp/config.yml` as `zhipu-coding-plan/glm-5.3:high` and `zhipu-coding-plan/glm-5.3-flash:high`. Both are exact provider-qualified selectors, so G3 in package 02 applies to them unchanged.

## 5. Release path

Follow `DOWNSTREAM.md` ("Build, check, and publish"). None of these steps is authorized by this package; each needs the fork owner's explicit instruction.

1. Commit the change (never without being asked).
2. Bump `downstream-version.txt` from `19.4.11-egon.10` to the next revision; the changelog entry must already be under `[Unreleased]`.
3. Push `main`; the `Egon OMP` workflow builds and smoke-tests.
4. Tag `v<version>` and push the tag to publish the release.
5. On the workstation, update the pin in `~/.config/mise/config.toml` and run `mise install`, then restart omp sessions.

Recorded preference (2026-12-11): use the CI build and `mise`, no shortcuts, and wait for a verified build.

## 6. What this package did not verify

- The reference code in package 02 was not compiled or run.
- The manual reproduction was not re-run for this package.
- Cold revival (`T19`), eval `completion()` role resolution, the auth gateway, and worker-placed spawns were read, not exercised.
- Line numbers are valid for commit `c7f0145482` only; the anchors in [`01-code-map.md`](01-code-map.md) are the durable references.
