# Pickup package 01 — code map

Annotated map of the code this work touches. Entry point: [`../pickup.md`](../pickup.md).

- Line numbers are for commit `c7f0145482` on `main` (2026-12-20, fork version `19.4.11-egon.10`).
- Every row pairs a line range with a **verbatim anchor**. Line numbers drift after upstream merges; anchors do not. Re-locate a site with `grep -n -F '<anchor>' <file>` from the repository root.
- Other documents in this package refer to these rows by ID (`E12`, `R2`, `S3`, …), not by line number.
- Rule IDs `G1`–`G5` (defined in [`02-increment-1-strict-model-policy.md`](02-increment-1-strict-model-policy.md#43-strict-rules)) are strict-policy rules, not site IDs. An `R*` ID in the code map is always a resolver site.

## 0. File legend

Short names used in the tables below.

| Name | Path |
| --- | --- |
| `executor` | `packages/coding-agent/src/task/executor.ts` |
| `resolver` | `packages/coding-agent/src/config/model-resolver.ts` |
| `sdk` | `packages/coding-agent/src/sdk.ts` |
| `settings` | `packages/coding-agent/src/config/settings.ts` |
| `registry` | `packages/coding-agent/src/config/registry.ts` |
| `all-settings` | `packages/coding-agent/src/config/all-settings.ts` |
| `model-settings` | `packages/coding-agent/src/config/model-settings.ts` |
| `model-roles` | `packages/coding-agent/src/config/model-roles.ts` |
| `task-settings` | `packages/coding-agent/src/task/settings.ts` |
| `approval` | `packages/coding-agent/src/task/model-approval.ts` |
| `structured` | `packages/coding-agent/src/task/structured-subagent.ts` |
| `task-agents` | `packages/coding-agent/src/task/agents.ts` |
| `task-types` | `packages/coding-agent/src/task/types.ts` |
| `task-prewalk` | `packages/coding-agent/src/task/prewalk.ts` |
| `session-prewalk` | `packages/coding-agent/src/session/prewalk.ts` |
| `revive` | `packages/coding-agent/src/task/persisted-revive.ts` |
| `chains` | `packages/coding-agent/src/session/retry-fallback-chains.ts` |
| `helpers` | `packages/coding-agent/src/discovery/helpers.ts` |
| `agents-cli` | `packages/coding-agent/src/cli/agents-cli.ts` |
| `behavior` | `packages/catalog/src/compat/behavior.ts` |
| `behavior.kdl` | `packages/catalog/src/compat/rules/runtime/behavior.kdl` |
| `prompt-scout` | `packages/coding-agent/src/prompts/agents/scout.md` |
| `prompt-reviewer` | `packages/coding-agent/src/prompts/agents/reviewer.md` |
| `fork-settings-policy` | `packages/coding-agent/src/fork/settings-policy.ts` (untracked work in progress, see section 5) |
| `doc-discovery` | `docs/task-agent-discovery.md` |
| `doc-settings` | `docs/settings.md` |
| `doc-prewalk` | `docs/prewalk.md` |
| `doc-task` | `docs/tools/task.md` |
| `doc-advisor` | `docs/advisor-watchdog.md` |
| `changelog` | `packages/coding-agent/CHANGELOG.md` |
| `test-resolver` | `packages/coding-agent/test/model-resolver.test.ts` |
| `test-sdk-model` | `packages/coding-agent/test/sdk-model-selection.test.ts` |
| `test-chain` | `packages/coding-agent/test/task/subagent-retry-fallback.test.ts` |
| `test-revive` | `packages/coding-agent/test/task/persisted-revive.test.ts` |
| `test-prewalk` | `packages/coding-agent/test/task/executor-prewalk.test.ts` |
| `test-prewalk-auto` | `packages/coding-agent/test/task/executor-prewalk-auto.test.ts` |
| `test-parked-prewalk` | `packages/coding-agent/test/task/parked-subagent-prewalk-revive.test.ts` |
| `test-subagent-advisor` | `packages/coding-agent/test/subagent-advisor.test.ts` |
| `test-helpers` | `packages/coding-agent/test/helpers/ucodingagen9.ts` |
| `downstream` | `DOWNSTREAM_CHANGELOG.md` |

## 1. Glossary

Terms used across this package. Definitions describe today's behavior.

| Term | Meaning |
| --- | --- |
| selector, pattern | A string that names a model: `provider/model-id`, optionally with a `:level` thinking suffix and an `@upstream` pin; or a role alias (`@role`, legacy `pi/role`); or a bare fragment (`haiku`) that is matched fuzzily. |
| role | A named model slot. Built-ins: `default`, `smol`, `slow`, `vision`, `plan`, `commit`, `tiny`, `memory`, `task`, `advisor`, `widget`, `image`, `web`, `speech`, `dictation`, `judge`. Any other name is a custom role. |
| configured role | A role with a value in `modelRoles.<role>` (user configuration). |
| unconfigured built-in role | A built-in role without a `modelRoles` value. It resolves through the catalog's built-in priority list (`role-defaults` in `behavior.kdl`), whose entries are mostly fuzzy fragments (`haiku`, `spark`, `-mini`). |
| role alias | `@role` written in an agent's `model:` frontmatter. |
| inherit marker | A model value that means "run on the session's model": `default`, `@default`, `*`, `pi/default`, `@task`, `pi/task`. |
| expanded patterns | A pattern list with every role alias replaced by its configured value or built-in list (`resolveConfiguredModelPatterns`, `R7`). |
| parent fallback | Substituting the parent session's active model for the agent's own model, because that model did not resolve or has no credentials. The leak this work closes. |
| retry fallback chain | Ordered selectors tried after a provider failure at run time (`retry.fallbackChains.<role>`). A subagent gets a pinned role named `subagent:<id>`. |
| prewalk | Start on the resolved (stronger) model, hand off to a cheaper target at the first edit/write. |
| per-call `model` | A `model` passed on one task/eval call. Must be an exact `provider/model-id` selector and is already fail-closed (`approval`). |
| policy (this work) | Per-agent model policy: `default` (today's behavior) or `strict`. |
| boundary, transition, gate | Increment 2 vocabulary: the declared set a task may run on; an event that would move it outside that set; the rule that decides what happens then. |

## 2. What happens today when a subagent is spawned

The default-policy pipeline, in execution order. "Leak" marks the four places an agent declared cheap can end up on a model nobody declared for it.

1. Every spawn path calls `runSubprocess` (`E1`): the task tool, eval `agent()`, the isolation runner and vibe spawn. Per-call `model` is approved in preflight (`approval`) and arrives as `perCallModelGrants` (`E2`).
2. `modelPatterns` comes from `modelOverride`, else the agent's `model` (`E5`). For task and eval spawns `modelOverride` is the output of `resolveAgentModelSelection` (`R9`), computed in `resolveEffectiveSubagentPolicy` (`structured`). Precedence (`R8`): a host `request.model`, then `task.agentModelOverrides[agent]`, then the agent's own `model` unless it is an inherit marker, then the parent's active model or the `default` role.
3. The registry's background refresh is awaited only for per-call models (`E7`). Offline mode narrows candidates to the parent's provider (`E8`).
4. The inherited retry chain is computed (`E10` → `E11`): the role's own chain, else `default`'s chain. **Leak 4.**
5. `resolveModelOverrideWithAuthFallback` (`E12` → `R2`) expands and fuzzily matches each pattern in order. If the resolved model has no credentials it tries the later patterns, then falls back to the parent's active model (`authFallbackUsed: true`). **Leak 2.** Fuzzy matching means a mistyped selector can land on another model. **Leak 3.**
6. Only offline mode (`E13`) and per-call models (`E14`) throw. Otherwise `model === undefined` is accepted. **Leak 1.** Warnings go to the log only (`E15`).
7. A retry chain is installed for the child (`E17`, `E18`).
8. The launch id is reserved and the child session file is opened (`E21`, `E22`).
9. Prewalk is resolved (`E23`–`E25`). An unavailable target is logged and skipped, so the starting model finishes the whole task. **Leak 5.**
10. The child session receives `model`, or — when the executor resolved nothing — `modelPattern` plus `modelPatternParentFallback` (`E26`). The SDK re-resolves and, failing that, uses the parent's model with the message `Using parent model …` (`S3`).
11. Anything thrown during setup becomes the task's error text (`E28`).

## 3. Sites

### 3.1 `executor` — `packages/coding-agent/src/task/executor.ts`

| ID | Lines | Anchor | What it is |
| --- | --- | --- | --- |
| E1 | L5455 | `export async function runSubprocess(options: ExecutorOptions): Promise<SingleResult> {` | The single spawn entry. L5464 routes to a worker or to `runSubprocessOnThisThread`. Call sites: `isolation-runner.ts` (anchor `await runSubprocess({`), `structured-subagent.ts` (anchor `result = await runSubprocess(baseOptions);`), `vibe/runtime.ts` (anchor `? await runSubprocess(await this.#buildSpawnOptions(`). |
| E2 | L546-564 | `parentActiveModelPattern?: string;` | `ExecutorOptions` model fields: `modelOverride`, `modelRole`, `modelRoute`, `parentActiveModelPattern` ("used as an auth-aware fallback … if the resolved subagent model has no working credentials. See #985"), `perCallModelGrants`. |
| E3 | L5521 | `async function runSubprocessOnThisThread(options: ExecutorOptions): Promise<SingleResult> {` | Where the model decision lives. All increment 1 hooks go inside this function. |
| E4 | L5576 | `const settings = options.settings ?? Settings.isolated();` | The settings the spawn reads (the parent's, or a subagent parent's). |
| E5 | L5662 | `const modelPatterns = normalizeModelPatterns(modelOverride ?? agent.model);` | The agent's pattern list before role expansion. |
| E6 | L336-345 | `function normalizeModelPatterns(value: string` | Comma/array normalizer: a `string`, `string[]` or `undefined` in, a `string[]` out. |
| E7 | L5789-5791 | `if (options.perCallModelGrants) {` | Waits for the registry's background refresh only for per-call models. The line after the anchor is `await awaitAbortable(modelRegistry.awaitBackgroundRefresh());`. |
| E8 | L5792-5798 | `const allowedProvider = cfgOffline.get(settings)` | Offline mode: candidates narrowed to the parent's provider. |
| E9 | L5799 | `const configuredModelPatterns = resolveConfiguredModelPatterns(modelPatterns, settings);` | Role-expanded patterns (already computed here). |
| E10 | L5800-5807 | `const inheritedRetryFallbackChain =` | Calls `resolveSubagentInheritedRetryFallbackChain` for single-pattern agents. |
| E11 | L395-412 | `function resolveSubagentInheritedRetryFallbackChain(` | Leak 4. L403 (anchor `?? configuredChains?.default;`): a role without its own chain inherits `default`'s. |
| E12 | L5808-5823 | `resolveModelOverrideWithAuthFallback(` | The resolution call. Options at L5821: `{ exactOnly: !!options.perCallModelGrants, allowedProvider },`. |
| E13 | L5824-5826 | `if (cfgOffline.get(settings) && !model) {` | Offline mode throws when no model resolved. |
| E14 | L5827-5831 | `if (options.perCallModelGrants && !model) {` | Per-call models throw `PerCallModelError` when unresolved. The fail-closed precedent. |
| E15 | L5832-5845 | `if (authFallbackUsed && model) {` | Leak 2's only signal: `logger.warn("Subagent model has no working credentials; falling back to parent session model", {`. |
| E16 | L5848-5850 | `assertPerCallModelApproved(model, options.perCallModelGrants, modelRegistry);` | Per-call approval held after the registry is warm. |
| E17 | L5866-5881 | `const retryFallbackRole = installSubagentRetryFallbackChain({` | Installs the child's pinned retry role on `subagentSettings`. |
| E18 | L414-439 | `function installSubagentRetryFallbackChain(args: {` | L423 returns early on `authFallbackUsed`; L430 comment "never an implicit parent fallback"; L431 picks later patterns, else the inherited chain. |
| E19 | L357-377 | `function resolveSubagentRetryFallbackCandidates(` | The agent's own ordered patterns as fallback candidates. |
| E20 | L5933 | `resolvedAt = performance.now();` | Last statement before the launch reservation. The strict prewalk check is inserted just before this line. |
| E21 | L5939-5949 | `const registry = AgentRegistry.global();` | Launch-id reservation. Nothing after this point may throw for a policy reason if "no child session created" must hold. |
| E22 | L5950-5957 | `const sessionManagerPromise =` | Opens (and thereby creates) the child session file. |
| E23 | L5998-6007 | `const canPrewalk = !perCallModelGrants && (toolNames === undefined` | Computes `canPrewalk` and `unconditionalPattern` (frontmatter `prewalk`, `task.agentPrewalk`, `task.prewalk`). Increment 1 moves this composition into the fork module and calls it from here. |
| E24 | L6008-6020 | `const autoEntry =` | Judge-based auto prewalk (`task.agentPrewalkAuto`) and `const prewalkPattern = unconditionalPattern ?? autoPattern;`. |
| E25 | L6021-6030 | `if (!target` | Leak 5. L6023 `const resolvedPrewalk = resolveModelOverride([prewalkPattern], modelRegistry, settings);`, then `hasConfiguredAuth(target)`, then `logger.warn("Subagent prewalk target unavailable; skipping prewalk", {`. |
| E26 | L6105-6112 | `modelPattern: model` | What the child session receives: `model`; else `modelPattern` with `modelPatternParentFallback` (L6108, whose value is `options.parentActiveModelPattern` exactly when `model` is undefined), `modelPatternFallbackRole`, `modelPatternDefaultFallbackChain`. |
| E27 | L6370 | `modelRole: modelRole ?? resolveExplicitModelRole(modelOverride ?? agent.model, subagentSettings),` | The role persisted in the child's `session_init`. |
| E28 | L6479-6483 | `error = err instanceof Error` | The catch: `exitCode = 1` and `error = err.stack` or `err.message`. A thrown error needs no extra plumbing to reach the task result. |
| E29 | L6546 | `const jobManager = refused ? undefined : options.asyncJobManager;` | `refused` means "another agent holds the launch id" (documented at L3632-3641). A policy refusal must not set it. |
| E30 | L1476 | `export function createSubagentSettings(` | Builds the child's settings overlay; called at L5592 (anchor `const subagentSettings = createSubagentSettings(`). |

### 3.2 `resolver` — `packages/coding-agent/src/config/model-resolver.ts`

| ID | Lines | Anchor | What it is |
| --- | --- | --- | --- |
| R1 | L1871-1937 | `export function resolveModelOverride(` | Resolves a pattern list to the first match. `exactOnly` (doc at L1874: "matches each pattern only as a literal") accepts only literal `provider/model-id` plus `:level`, `@upstream` and OpenRouter route variants; it never expands role aliases. |
| R2 | L2062-2125 | `export async function resolveModelOverrideWithAuthFallback(` | Leak 2. Primary resolution L2088; offline parent fallback L2089-2092; primary key check L2097-2100; "ordered override list is the caller's own fallback chain" loop L2103-2110 (L2104 calls `resolveModelOverride([pattern], lookupRegistry, settings)` without `exactOnly`); parent fallback L2112-2124 ending in `authFallbackUsed: true`. |
| R3 | L1305-1309 | `export function normalizeModelPatternList(` | Normalizes a string or array into trimmed patterns. |
| R4 | L1319-1331 | `export function resolveExplicitModelRole(` | First role alias in a raw model value, or `undefined`. |
| R5 | L1333-1342 | `function isSessionInheritedAgentPattern(value: string): boolean {` | The six inherit markers. Private today; increment 1 adds `export`. |
| R6 | L1436-1483 | `function resolveConfiguredRolePattern(` | Private. A role alias becomes its configured value's patterns, else the configured fallback role, else the built-in priority list. |
| R7 | L1498-1507 | `export function resolveConfiguredModelPatterns(` | Role expansion used by the executor (`E9`). |
| R8 | L1523-1555 | `function resolveEffectiveAgentModelSelection(` | Private. Spawn model precedence (see section 2, step 2). |
| R9 | L1571-1574 | `export function resolveAgentModelSelection(` | Returns `{ patterns, role }`; drops the selection's source. |
| R10 | L1359-1389 | `const ROLE_PRIORITY_ALIAS` | Roles that reuse another role's list (`advisor` → `slow`; `memory`, `tiny`, `widget` → `smol`), `ROLE_CONFIGURED_FALLBACK`, and `rolePriorityDefaults(role)`. |
| R11 | L1664-1750 | `export function resolveModelRoleValue(` | One pattern value → model, with `matchedPatternIndex`. |
| R12 | L1828-1869 | `export function resolveRoleChain(` | A role's primary plus retry candidates in attempt order: configured chain, else built-in list (anchor `const fallbackSelectors = hasConfiguredFallbackChain ? configuredFallbacks : rolePriorityDefaults(role);`). |
| R13 | L1947-1949 | `export function disabledProviderIds(` | Providers turned off through `disabledProviders`. |
| R14 | L1582-1611 | `export function resolveAgentPrewalkPattern(` | `DEFAULT_PREWALK_TARGET = "@smol"` and the settings-override-or-frontmatter rule for the prewalk target. |
| R15 | L1033 | `export function providerModelHint(selector: string, models: readonly Model<Api>[]): string {` | Names the closest catalog siblings of a selector; reused in strict error messages. |
| R16 | L57 | `import { isAuthenticated, kNoAuth, type ModelRegistry } from "./model-registry";` | Where the credential helpers come from (defined in `config/model-provider-discovery.ts`, anchors `export const kNoAuth` and `export function isAuthenticated`). |
| R17 | L679 | `export type ModelLookupRegistry = Pick<ModelRegistry, "getAvailable">;` | The narrow registry type the resolver functions accept. |

### 3.3 `sdk` — `packages/coding-agent/src/sdk.ts`

| ID | Lines | Anchor | What it is |
| --- | --- | --- | --- |
| S1 | L751 | `modelPatternParentFallback?: string;` | Session option carrying the parent's pattern into child-session creation. |
| S2 | L3875-3927 | `let authFallbackUsed = false;` | Session-level auth fallback and chain installation. |
| S3 | L3946-3968 | `// A subagent whose own patterns match nothing runs on its parent's model` | Leak 1's mechanism. Builds `Model … not found` (L3955) then `model = parentFallback.model;` and appends `Using parent model`. |
| S4 | L3971-3974 | `// Fall back to first available model with a valid API key, honoring the` | Last rung for sessions with no patterns at all. |
| S5 | L5724 | `const retryRole = options.modelRole ?? modelPatternRetryFallbackRole;` | The role whose chain the child session walks on failure. |

### 3.4 Task module, frontmatter and settings

| ID | File | Lines | Anchor | What it is |
| --- | --- | --- | --- | --- |
| T1 | `task-settings` | L379-396 | `export const cfgTaskPerCallModel = register({` | `task.perCallModel` enum; `perCallModelEnabled` at L403-408 reads both `settings.grantAuthority()` and `settings`. |
| T2 | `task-settings` | L429-444 | `export const cfgTaskPerCallModelAllow = register({` | Operator-owned allowlist with `editor: "json"`; the UI pattern to copy for a JSON record setting. |
| T3 | `task-settings` | L713-752 | `export const cfgTaskMaxEffort = register({` | Per-spawn and per-model effort ceilings (`taskEffortCeiling`). Unchanged by this work. |
| T4 | `task-settings` | L754-766 | `export const cfgTaskAgentModelOverrides = register({` | `task.disabledAgents` and `task.agentModelOverrides` (record, default from L27 `const DEFAULT_AGENT_MODEL_OVERRIDES`). |
| T5 | `task-settings` | L800-805 | `export const cfgTaskAgentPrewalk = register({` | Agent-name record; the shape `task.agentModelPolicy` copies. |
| T6 | `task-settings` | L831-868 | `export const cfgTaskAgentPrewalkAuto = register({` | `task.agentPrewalkAuto`, `task.agentAdvisor`, `task.prewalk` (L845), `task.showResolvedModelBadge` (L858). |
| T7 | `approval` | L1-50 | `export class PerCallModelError extends Error {` | Module doc on operator grants; the error class to model `StrictModelError` on. |
| T8 | `structured` | L326-336 | `function createPlanModeAgent(agent: AgentDefinition): AgentDefinition {` | Spreads the agent (so a new field survives plan mode) and sets `prewalk: undefined`. |
| T9 | `structured` | L495-640 | `export async function resolveEffectiveSubagentPolicy(` | Preflight. L589 `parentActiveModelPattern`; L602-604 `const { patterns: modelOverride, role: modelRole } = perCallModelGrants`; L676-678 spawn-hook replacement (`return { ...policy, modelOverride: replacement, modelRoute: spawnResult.note };`). |
| T10 | `task-agents` | L44-73 | `const EMBEDDED_AGENT_DEFS: EmbeddedAgentDef[] = [` | Bundled agents: `task` uses `model: "@task"` (inherit marker), `sonic` uses `model: "@smol"`. |
| T11 | `prompt-scout` | L5 | `model: "@smol"` | Bundled `scout` is `@smol`. Bundled `reviewer` is `@slow`: `prompt-reviewer` L6, anchor `model: "@slow"`. Both are unconfigured roles by default. |
| T12 | `task-types` | L288-323 | `export interface AgentDefinition {` | The agent definition type. `model?: string[];` at L299, `prewalk?: boolean` at L318. Increment 1 adds `modelPolicy`. |
| T13 | `helpers` | L256-278 | `export interface ParsedAgentFields {` | Frontmatter fields type. Increment 1 adds `modelPolicy`. |
| T14 | `helpers` | L284-390 | `export function parseAgentFields(` | Parser. Model parse at L343; prewalk and advisor parse at L348-359 (anchor `// prewalk: true`); return object at L372-389. |
| T15 | `helpers` | L231-236 | `export function parseModelList(value: unknown)` | How `model:` values are normalized. |
| T16 | `agents-cli` | L55-78 | `function toFrontmatter(agent: AgentDefinition): Record<string, unknown> {` | Writes agent files for `omp agents unpack`. L74: `if (agent.prewalk !== undefined) frontmatter.prewalk = agent.prewalk;`. Keys are camelCase because the frontmatter parser camelCases kebab-case keys on read (`packages/utils/src/frontmatter.ts`, anchor `function kebabToCamel(key: string): string {`). |
| T17 | `task-prewalk` | L4-6 | `export function resolveAgentPrewalkDefault(agent: AgentDefinition, taskPrewalk: boolean)` | Bundled-`task` opt-in for prewalk. |
| T18 | `session-prewalk` | L86 | `export function canArmPrewalkHandoff(toolNames: readonly string[]): boolean {` | Whether the agent's tool list can reach the hand-off. |
| T19 | `revive` | L481-491 | `modelPatternParentFallback: init.perCallModel ? undefined : init.resolvedModel,` | Cold revival falls back to the agent's own spawn-time model, not the session parent's. Not a leak; per-call revival already throws `PerCallModelError` (L320-327, L387, L571). |
| T20 | `chains` | L196-235 | `export function installRetryFallbackRole(` | `RetryFallbackRole` (`primary`, `chain`), `getRetryFallbackRole`, and the session-scoped installer. |
| K1 | `settings` | L1031-1046 | `grantAuthority(): Settings {` | "a read-only view of the global, `--config` and runtime layers … without any project layer, because repository settings files are writable by the agent". |
| K2 | `registry` | L887-893 | `export function register<const D extends SettingDefinition>(definition: D)` | Setting registration. Duplicate ids throw. |
| K3 | `all-settings` | L25, L52-95 | `const DOMAINS: readonly Readonly<Record<string, unknown>>[] = [` | Every settings domain, in panel order (`taskSettings,` is one entry). A new domain needs one import and one entry. |
| K4 | `model-settings` | L136-141 | `export const cfgEnabledModels = register({` | `enabledModels`: the existing allow-list of models ("model pool" in increment 2 terms). |
| K5 | `model-settings` | L175-201 | `export const cfgModelRoles = register({` | `modelRoles` (L175), presets, `modelTags` (L197), `modelProviderOrder`, `cycleOrder` (L201). |
| K6 | `model-roles` | L19-91 | `export const MODEL_ROLES: Record<ModelRole, ModelRoleInfo> = {` | Built-in roles and their kinds; alias prefixes at L19-25. |
| K7 | `model-roles` | L119-165 | `export function getKnownRoleIds(settings: Settings): string[] {` | Built-ins plus every custom role found in `cycleOrder`, `modelRoles` and `modelTags`. |
| B1 | `behavior` | L199-205 | `export function roleDefaultModels()` | Built-in default selector chains per role. |
| B2 | `behavior.kdl` | L500-620 | `role-defaults "smol" {` | The chains themselves. Mostly bare fragments (`haiku`, `spark`, `-mini`) plus a few exact qualified ids. This is why strict mode cannot apply `exactOnly` to unconfigured built-in roles. |

### 3.5 Docs, changelog, tests

| ID | File | Lines | Anchor | What it is |
| --- | --- | --- | --- | --- |
| D1 | `doc-discovery` | L30 | `prioritized` | The optional-frontmatter-fields list (`model`, `prewalk`, `advisor`, …). Add `modelPolicy`. |
| D2 | `doc-discovery` | L45 | `accepts one selector, CSV, or an array.` | The `model` bullet. Add a `model-policy` bullet after it. |
| D3 | `doc-discovery` | L51 | `An unavailable target is skipped instead of failing the spawn.` | Prewalk bullet; needs the strict exception. |
| D4 | `doc-discovery` | L80 | `Task/eval preflight reloads the current global, project, and explicit overlay settings` | Why new agent files and roles resolve in a live session (useful for manual repro). |
| D5 | `doc-discovery` | L116 | `auth fallback to the parent session's model` | "Some routes still change the model … before launch"; needs the strict exception. |
| D6 | `doc-settings` | L487 | `assigns the primary selector for each workload` | `modelRoles` and `retry.fallbackChains` overview. |
| D7 | `doc-settings` | L544 | `is the fallback list` | Role chain rules, including `[]` meaning no fallbacks. |
| D8 | `doc-settings` | L560 | `Allow-list of models` | The `enabledModels` row. |
| D9 | `doc-settings` | L711-714 | `Maps roles, model selectors, or` | `retry.*` rows; `retry.fallbackChains` semantics. |
| D10 | `doc-settings` | L722 | `A subagent spawned on a single model inherits its role` | Subagent chain inheritance: the role's chain, or `default`'s. |
| D11 | `doc-prewalk` | L178, L195 | `An unconditional arm from agent frontmatter` | `## Subagent prewalk` section and the sentence about skipping. |
| D12 | `doc-task` | L125 | `Model priority:` | Task-tool doc: model precedence, prewalk (L164, anchor `Prewalk: agent frontmatter`), per-call failures (L218-219). |
| D13 | `doc-advisor` | L31, L46 | `it does not simply inherit the primary model` | The fail-closed precedent: an unresolvable advisor entry is `no_model` and never inherits the primary (L31 anchor `without preventing other entries from running`). |
| D14 | `doc-advisor` | L52, L247 | `pauses the advisor and retains the failed batch` | Other precedents: walk own chain on failure (L52 anchor `the advisor switches to the next model in its`), pause on quota (L247). |
| D15 | `changelog` | L3-9 | `## [Unreleased]` | `### Changed` at L5, `### Added` at L9. Fork entries have no issue link. |
| D16 | `downstream` | — | `## Changes on top of upstream` | The fork's authoritative change list; one bullet per fork feature. |
| X1 | `test-helpers` | L15-20 | `export const taskAgent: AgentDefinition = {` | `taskAgent` (minimal bundled agent), `fakeSession` (L45), `yieldingSession` (L141-143), `mockCreateAgentSession` (L155-162), `fakeModelRegistry` (L164-177), `executorOptions` (L190-202), `spawnWith` (L205-209). |
| X2 | `test-chain` | L34-116 | `async function spawnChild(` | Executor-level harness to copy: builds models with `buildModel`, calls `runSubprocess(executorOptions({...}))` under `mockCreateAgentSession`, reads `cfgRetryFallbackChains.get(settings)`. |
| X3 | `test-resolver` | L620-690 | `expect(result.authFallbackUsed).toBe(true);` | Existing `resolveModelOverrideWithAuthFallback` cases. Must keep passing untouched. |
| X4 | `test-sdk-model` | L300-440 | `Using parent model` | Existing parent-fallback cases. Must keep passing untouched. |
| X5 | `test-revive` | L1007 | `expect(created.options?.modelPatternParentFallback).toBe(` | Cold-revival parent fallback assertion. Must keep passing untouched. |
| X6 | `test-prewalk`, `test-prewalk-auto`, `test-parked-prewalk`, `test-subagent-advisor` | — | — | Tests that exercise the executor's prewalk block (`E23`–`E25`). Run them after moving that composition. |

## 4. The four hard-coded answers

Each consumer meets the same transitions and answers them differently. Increment 1 gives agents that opt in the same answer the per-call path already gives.

| Transition | Per-call `model` | Advisor role | Agent frontmatter (today) | Prewalk target (today) |
| --- | --- | --- | --- | --- |
| Selector unresolved | throws (`E14`) | `no_model`, never inherits the primary (`D13`) | **parent's model** (`E12`, `S3`) | **skip; starting model finishes** (`E25`) |
| No working credentials | held to its grants (`E16`); not audited for this package | pauses, resumes when a credential appears (`D14`) | **parent's model** (`R2`) | **skip** (`E25`) |
| Selector matches only approximately | rejected: `exactOnly` (`E12` options) | normal matching | **normal fuzzy matching** (`R1`) | normal matching |
| Run-time failure | no model fallback (`E26` area: `disableModelFallback: true` at L6122) | walks its own chain (`D14`) | own chain, else `default`'s (`E11`) | — |

## 5. Work-tree state at time of writing

`git status` at commit `c7f0145482` shows another change in progress, **uncommitted and not part of this pickup**: the fork's default-off slash commands and hidden settings groups. Do not edit, stash, revert or commit it.

- Modified: `packages/coding-agent/CHANGELOG.md`, `src/cli.ts`, `src/cli/config-cli.ts`, `src/config/settings-ui.ts`, `src/slash-commands/available-commands.ts`, `src/slash-commands/builtin-registry.ts`.
- Untracked: `packages/coding-agent/src/fork/` (`install.ts`, `settings-policy.ts`, `slash-policy.ts`), `packages/coding-agent/test/fork/`, `pickup.md`, `pickup/`.

It establishes the layout this pickup follows: fork-local modules in `packages/coding-agent/src/fork/`, their tests in `packages/coding-agent/test/fork/`, and one- or two-line hooks into upstream files (for example `import { installForkPolicy } from "./fork/install";` in `src/cli.ts`, and `export function isSettingHiddenByPolicy` consumed by `config-cli.ts` and `settings-ui.ts`).
