# Pickup package 02 — Increment 1: strict model policy for subagents

| | |
| --- | --- |
| Status | **Shipped** (commit `58a56bd0a4`); kept as the design record. Scope was frozen except for the open decisions in [`../pickup.md`](../pickup.md#5-open-decisions). |
| Audience | The model implementing it. Read this whole file before editing. Then [`01-code-map.md`](01-code-map.md) for the exact sites and [`04-verification.md`](04-verification.md) to verify. |
| Code baseline | Commit `c7f0145482` on `main` (2026-12-20). Site IDs such as `E12` refer to the code map. |
| Size | Two new source files, two new test files, about 25 changed lines across six upstream files, four docs. |

---

## 1. Goal

Today a subagent whose own model cannot be used silently runs on the **parent session's model**. For an agent meant to stay cheap, that is an uncontrolled cost leak with no signal in the task result. This increment adds an opt-in **strict model policy**: an agent marked strict is **refused** — a clear spawn error, no child session, no tokens — whenever the default policy would substitute a model.

It is the first instance of the per-task model policy described in [`../pickup.md`](../pickup.md): `{ candidates, boundary, transitions }`. Strict means "the declared candidates only, and every transition that would leave them fails". Later increments add other transition outcomes (`escalate`, `ask`, `pause`) through the same decision point.

**Done means:** every rule in section 4 holds, every test in section 6 passes, the existing tests in section 6.5 still pass untouched, `bun check` is green, and docs plus changelog are updated.

## 2. Rules you must follow

These condense `AGENTS.md` at the repository root and the fork owner's conventions. When in doubt, `AGENTS.md` wins.

1. **New code in new files; upstream edits minimal.** This is a fork that merges upstream release tags. Every line changed in an upstream file is a future merge conflict. All logic goes into `packages/coding-agent/src/fork/`; the upstream edits in section 5 are calls into it.
2. **Do not touch other work in the tree.** `git status` shows uncommitted work that is not yours (listed in [`01-code-map.md`](01-code-map.md#5-work-tree-state-at-time-of-writing)). Never edit, stash, revert, format or commit it. Never run a repo-wide formatter that rewrites files you did not change.
3. **Never commit, push or tag** unless the task you were given says so in those words.
4. **No `any`.** No `ReturnType<>`. No inline or dynamic imports. Use ES `#private` fields, not the `private` keyword. Use `Promise.withResolvers()`, never `new Promise` with a resolver. Namespace imports for `node:fs`, `node:path`, `node:os`. Bun APIs over shell commands.
5. **No `console.*`** in shared code; use `logger` from `@oh-my-pi/pi-utils`.
6. **Never branch on model identity in TypeScript** (no `id.includes(...)`, no model-name regexes). This feature never needs to: it compares selectors, not models.
7. **Never `mock.module()`** in tests. Use `spyOn`/the provided helpers. No long-lived mutation of `process.env` or `Bun.*`; restore mocks in `afterEach`.
8. **Tests assert observable contracts**, never source text (no reading `.ts` files and matching strings). Every test must name the failure a consumer would see if it regressed.
9. **Prompts are never built in code.** This feature has no prompt changes.
10. **Checks:** `bun check` from the repository root is the gate (oxlint, oxfmt, type check). Never run `tsc`. In a fresh worktree run `bun install --frozen-lockfile` first. Run tests with `bun test <files>`; never the whole suite.
11. If a check fails on a file you did not touch, say so in your report; do not fix it.

## 3. Background in five points

1. All subagent spawns go through one function, `runSubprocess` (`E1`) → `runSubprocessOnThisThread` (`E3`). The model decision is a 90-line block inside it (`E7`–`E19`), followed by prewalk resolution (`E23`–`E25`).
2. The default policy substitutes in five ways (code map section 2): unresolved selector → parent's model; no credentials → parent's model; fuzzy matching; a role without its own retry chain inherits `default`'s; an unavailable prewalk target is skipped.
3. Two paths are already fail-closed and are the precedent to copy: per-call `model` (`E14`, `E16`) and the advisor role (`D13`).
4. Built-in roles without a configured value resolve through the catalog's built-in lists, which are mostly bare fuzzy fragments (`B2`). **This is why strict mode cannot require exact matching everywhere** (see G3).
5. Anything thrown inside `runSubagent` reaches the task result as its error text (`E28`). No new error plumbing is needed.

## 4. Specification (normative)

### 4.1 Policy sources and the effective policy

| Source | Setting | Values | Notes |
| --- | --- | --- | --- |
| Agent frontmatter | `model-policy:` | `strict`, `default` | Parsed into `AgentDefinition.modelPolicy`. Absent means `default`. |
| Settings record | `task.agentModelPolicy` | agent name → `strict` or `default` | Lets the operator make an existing agent strict without editing its file (bundled agents, agents in repositories you do not own). |

**Effective policy** (`resolveSubagentModelPolicy`): `strict` if the frontmatter says `strict`, or if **any** of the operator layers (`settings.grantAuthority()`, `K1`) or the live layers (`settings`) lists the agent as `strict`. Otherwise `default`.

- Strictness is **monotonic**: a `default` from one source never downgrades a `strict` from another.
- Reading both the operator view and the live view means a repository's project settings can make an agent strict but cannot make it loose (same construction as `perCallModelEnabled`, `T1`).
- The spawn reads the policy from the spawn's own `settings` (`E4`), never from `subagentSettings`.

**Invalid values.** A `task.agentModelPolicy` entry that is not `strict` or `default` fails settings load with `Invalid task.agentModelPolicy.<name>: expected "strict" or "default", got …` (same style as the other `task.*` validators). In frontmatter, `model-policy: true` means `strict` and `model-policy: false` means `default`, because `true` is a natural way to write an opt-in guard. Any other value that is not empty — a string that is neither `strict` nor `default` (after trim and lower-casing), a number, an object — logs `logger.warn("Invalid agent model-policy; treating as strict", { agent: name, value })` and is treated as `strict`: a mistyped guard must not silently disable itself. An empty value counts as absent.

### 4.2 Which spawns each rule applies to

| Rule group | Applies when all of these hold |
| --- | --- |
| Model rules G1–G4 | The effective policy is `strict` **and** the spawn has no per-call `model` (`perCallModelGrants` is undefined; that path has its own guard) **and** the agent declares its own model: `task.agentModelOverrides[agent]` or `agent.model` is non-empty and is not a single inherit marker (`R5`). |
| Prewalk rule G5 | The effective policy is `strict` **and** an unconditional prewalk target exists (frontmatter `prewalk`, `task.agentPrewalk[agent]`, or `task.prewalk` for the bundled `task` agent) **and** the spawn can prewalk at all (no per-call `model`; the tool list is unrestricted or can reach the hand-off, `T18`). |

Consequences worth knowing:

- An agent that inherits the session model (`model: "@task"`, `@default`, `*`, or no `model`) is never subject to G1–G4, even when strict. "Run on the session's model" is its declaration.
- User-tagged model agents (`^model`, `agent.model = ["provider/id:level"]`) and vibe tiers (routed through `task.agentModelOverrides`) declare their own model, so G1–G4 apply to them when strict.
- Plan mode keeps `modelPolicy` (`T8` spreads the agent) and drops prewalk, so G5 is vacuous there.
- A `before_subagent_spawn` hook that replaces patterns (`T9`): applicability is decided from the agent definition; G1–G3 then judge the **replaced** patterns.

### 4.3 Strict rules
Rule IDs are `G1`–`G5`. They are policy rules, not code-map site IDs: an `R*` ID always means a resolver site in [`01-code-map.md`](01-code-map.md).

| ID | Transition | Default policy today | Strict policy |
| --- | --- | --- | --- |
| G1 | No selector resolves to an available model | `model === undefined`; child runs on the parent's model (`S3`) | Throw `StrictModelError`. No spawn. |
| G2 | Selectors resolve, but none of the resolved models has working credentials | Parent's model, `authFallbackUsed: true` (`R2` in the code map) | Try the agent's later selectors (its own ordered list is its chain); if none has credentials, throw. The parent's model is never consulted. |
| G3 | A selector contains `/` (provider-qualified) | Fuzzy or substring match (`R1` in the code map) | Must match literally (`exactOnly`): `provider/model-id`, optionally `:level`, `@upstream`, or an OpenRouter route variant. A selector that only matches approximately throws with a message that says so. Selectors without `/` keep normal matching. |
| G4 | Retry chain for the child | Role's own chain, else `retry.fallbackChains.default` (`E11`) | Role's own chain only. Never `default`'s. |
| G5 | Declared prewalk target does not resolve or has no credentials | Log and skip; the starting model finishes the task (`E25`) | Throw **before** the launch reservation (`E21`) and session file (`E22`). |

What strict does **not** change:

- The agent's own later patterns remain its fallback candidates for credentials (G2) and for run-time retries (`E18`).
- Model-oriented chain keys (`provider/*`, `provider/model-id`) in `retry.fallbackChains` still apply: they are explicit configuration (`D9`).
- An unconfigured built-in role still resolves through its built-in list. `sonic` (`@smol`) or `reviewer` (`@slow`) made strict keep working without a configured role.
- Per-call `model` spawns, effort ceilings (`T3`, applied right after the retry chain is installed), offline mode's provider restriction (`E8`), service tiers, and every non-strict spawn.

**Why G3 is two-tier.** A naive "exact everything" breaks every strict agent on an unconfigured built-in role, because those lists are bare fragments (`haiku`, `spark`, `-mini`). The rule targets what a user actually types wrong: a provider-qualified selector (`nonexistent/model-x:high`, `zhipu-coding-plan/glm-5.3h:high`). A bare fragment in a role value is fuzzy by the selector grammar's design; strict agents should use `provider/model-id` values, and the docs say so.

**Why G5 refuses instead of skipping.** Skipping means the strong planning model does the whole job. For a cost-sensitive agent that is the same leak one level down, and it is silent.

### 4.4 Error messages

Throw `StrictModelError` (extends `Error`, `name = "StrictModelError"`). The task result shows `StrictModelError: <message>` followed by the stack (`E28` uses `err.stack`), so the **first line** is what the delegating model reads. Templates (`{name}` = agent name):

| Rule | Message |
| --- | --- |
| G1 | `Agent "{name}" has model policy "strict" and none of its model selectors matched an available model: {expanded selectors joined with ", "}. Define the role in modelRoles or correct the selector, or remove the strict policy.{hint}` |
| G3 | `Agent "{name}" has model policy "strict": selector "{selector}" matches a model only approximately, not exactly. Use the exact provider/model-id, optionally with a thinking level.{hint}` |
| G2 | `Agent "{name}" has model policy "strict": selector "{selector}" resolved to {provider}/{id}, but that model has no working credentials and no later selector in the agent's list has either. A strict agent never falls back to the parent session's model. Add or renew the provider's credentials, or remove the strict policy.` |
| G5 | `Agent "{name}" has model policy "strict" and declares prewalk target "{pattern}", which does not resolve to an available model or has no credentials. The spawn is refused instead of running the whole task on the starting model. Define the target's role in modelRoles, fix its credentials, or remove the prewalk declaration.` |
| Edge | `Agent "{name}" has model policy "strict" but its model value expands to no selector: {JSON of the requested patterns}.` |

`{hint}` is the verbatim result of `providerModelHint(qualifiedSelector, availableModels)` (`R15`), which is either empty or ` Did you mean a, b, c?` for the first provider-qualified expanded selector.

Tests assert the agent name, the phrase `model policy "strict"`, and one distinguishing phrase per rule (section 6.4), not whole sentences.

## 5. Work plan

Do the steps in order. Each ends with a check you run before moving on.

### Step 0 — Prepare

1. Compare `git status --short` with code map section 5. Modified or untracked files that are neither listed there nor created by you mean unknown work in the tree: stop and report. Fewer entries is fine; the other change may have been committed since.
2. From the repository root: `bun install --frozen-lockfile` (only in a fresh worktree), then `bun test packages/coding-agent/test/task/subagent-retry-fallback.test.ts packages/coding-agent/test/model-resolver.test.ts` to confirm the baseline is green.

### Step 1 — Settings module (new file)

Create `packages/coding-agent/src/fork/model-policy-settings.ts`. It holds **only** the setting and the policy lookup. It must not import the resolver or the registry: this file is loaded as a settings domain (Step 6), and heavy imports there risk import cycles.

```ts
/**
 * Fork policy: the model policy setting for subagents (`task.agentModelPolicy`).
 *
 * `strict` makes a spawn refuse instead of substituting a model (see `./model-policy`). Strictness is
 * monotonic: a `strict` from the agent's frontmatter, the operator's layers or the live layers wins, and a
 * `default` entry never downgrades it. The operator's layers are read through `Settings.grantAuthority`, so
 * a repository's project settings can make an agent strict but cannot make it loose.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import { register } from "../config/registry";
import type { Settings } from "../config/settings";
import type { AgentDefinition } from "../task/types";

export type SubagentModelPolicy = "strict" | "default";

const EMPTY_AGENT_MODEL_POLICY = {} as Record<string, SubagentModelPolicy>;

function validateAgentModelPolicy(value: unknown): void {
	if (value === undefined || value === null) return;
	if (!isRecord(value)) {
		throw new Error(
			`Invalid task.agentModelPolicy: expected a map of agent name to "strict" or "default", got ${Bun.inspect(value)}.`,
		);
	}
	for (const [agentName, policy] of Object.entries(value)) {
		if (policy === "strict" || policy === "default") continue;
		throw new Error(
			`Invalid task.agentModelPolicy.${agentName}: expected "strict" or "default", got ${Bun.inspect(policy)}.`,
		);
	}
}

export const cfgTaskAgentModelPolicy = register({
	id: "task.agentModelPolicy",
	type: "record",
	default: EMPTY_AGENT_MODEL_POLICY,
	validate: validateAgentModelPolicy,
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Agent Model Policy",
		editor: "json",
		description:
			"Agent name to \"strict\" or \"default\". A strict agent is refused when its model does not resolve, has no working credentials, only the default fallback chain would apply, or its declared prewalk target is unavailable; it never runs on the parent session's model. Agent frontmatter `model-policy: strict` does the same per agent. A project layer can only add strictness.",
	},
});

/** The policy a spawn of `agent` runs under; `strict` from any source wins. */
export function resolveSubagentModelPolicy(
	agent: Pick<AgentDefinition, "name" | "modelPolicy">,
	settings: Settings,
): SubagentModelPolicy {
	if (agent.modelPolicy === "strict") return "strict";
	const configuredStrict = [settings.grantAuthority(), settings].some(
		layers => cfgTaskAgentModelPolicy.get(layers)[agent.name] === "strict",
	);
	return configuredStrict ? "strict" : "default";
}
```

Notes. `isRecord` is the helper `task/settings.ts` already imports from `@oh-my-pi/pi-utils`. Do **not** add `protocolDefault: ["rpc", "acp"]` as many `task.*` records do: that would drop the operator's strict entries under RPC and ACP hosts, and a guard must not depend on the host. No `protocolDefault` means the setting follows the user's configuration in every host.

**Check:** `bun run --cwd packages/coding-agent check:types` passes with the file in place (it is not imported anywhere yet, which is fine).

### Step 2 — Runtime module (new file)

Create `packages/coding-agent/src/fork/model-policy.ts`. Reference implementation below. It has not been compiled; `bun check` is the arbiter and you may adjust names, but not behavior.

```ts
/**
 * Fork policy: strict model policy for subagents.
 *
 * A strict spawn (`model-policy: strict` or `task.agentModelPolicy`, see `./model-policy-settings`) never
 * runs on a model its own configuration did not name. Where the default policy substitutes — an unresolved
 * selector, a model without credentials, the `default` retry chain, an unavailable prewalk target — a strict
 * spawn is refused with an error that names the agent and the fix. The default policy is untouched: every
 * function here is reached only when the effective policy is `strict`.
 */
import { isAuthenticated, kNoAuth, type ModelRegistry } from "../config/model-registry";
import {
	disabledProviderIds,
	isSessionInheritedAgentPattern,
	type ModelLookupRegistry,
	normalizeModelPatternList,
	providerModelHint,
	resolveAgentPrewalkPattern,
	resolveConfiguredModelPatterns,
	resolveModelOverride,
	resolveModelOverrideWithAuthFallback,
} from "../config/model-resolver";
import type { Settings } from "../config/settings";
import type { PerCallModelGrants } from "../task/model-approval";
import { resolveAgentPrewalkDefault } from "../task/prewalk";
import { cfgTaskAgentModelOverrides, cfgTaskAgentPrewalk, cfgTaskPrewalk } from "../task/settings";
import type { AgentDefinition } from "../task/types";
import { canArmPrewalkHandoff } from "../session/prewalk";

/** A strict spawn was refused. The first line of the message is what the delegating model reads. */
export class StrictModelError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StrictModelError";
	}
}

/** Whether the agent names its own model: an override or a frontmatter value that is not an inherit marker. */
export function agentDeclaresOwnModel(agent: AgentDefinition, settings: Settings): boolean {
	const override = normalizeModelPatternList(cfgTaskAgentModelOverrides.get(settings)[agent.name]);
	const declared = override.length > 0 ? override : normalizeModelPatternList(agent.model);
	return declared.length > 0 && !(declared.length === 1 && isSessionInheritedAgentPattern(declared[0]));
}

/** A `provider/…` selector must match literally (G3); a bare fragment keeps normal matching. */
const isProviderQualified = (pattern: string): boolean => pattern.includes("/");

/**
 * Drop-in for `resolveModelOverrideWithAuthFallback` that never consults the parent's model. Returns the
 * first of the agent's role-expanded selectors that resolves to a model with working credentials; a later
 * selector serves when an earlier one has none, as the default resolver's own-list step does.
 * `parentActiveModelPattern` is accepted for signature compatibility and ignored.
 */
export function strictSubagentModelResolver(agentName: string): typeof resolveModelOverrideWithAuthFallback {
	return async (modelPatterns, _parentActiveModelPattern, modelRegistry, settings, sessionId, options) => {
		const disabled = disabledProviderIds(settings);
		let lookup: ModelLookupRegistry = modelRegistry;
		if (disabled.size > 0 || options?.allowedProvider !== undefined) {
			const enabled = modelRegistry.getAvailable().filter(
				model =>
					!disabled.has(model.provider) &&
					(options?.allowedProvider === undefined || model.provider === options.allowedProvider),
			);
			lookup = { getAvailable: () => enabled };
		}
		const expanded = resolveConfiguredModelPatterns(modelPatterns, settings);
		if (expanded.length === 0) {
			throw new StrictModelError(
				`Agent "${agentName}" has model policy "strict" but its model value expands to no selector: ${JSON.stringify(modelPatterns)}.`,
			);
		}
		const hint = (): string => providerModelHint(expanded.find(isProviderQualified) ?? expanded[0], modelRegistry.getAvailable());
		let withoutCredentials: string | undefined;
		for (const selector of expanded) {
			const resolved = resolveModelOverride([selector], lookup, settings, { exactOnly: isProviderQualified(selector) });
			if (!resolved.model) {
				if (isProviderQualified(selector) && resolveModelOverride([selector], lookup, settings).model) {
					throw new StrictModelError(
						`Agent "${agentName}" has model policy "strict": selector "${selector}" matches a model only approximately, not exactly. Use the exact provider/model-id, optionally with a thinking level.${providerModelHint(selector, modelRegistry.getAvailable())}`,
					);
				}
				continue;
			}
			const apiKey = await modelRegistry.getApiKey(resolved.model, sessionId);
			if (apiKey === kNoAuth || isAuthenticated(apiKey)) return { ...resolved, authFallbackUsed: false };
			withoutCredentials ??= `selector "${selector}" resolved to ${resolved.model.provider}/${resolved.model.id}`;
		}
		if (withoutCredentials) {
			throw new StrictModelError(
				`Agent "${agentName}" has model policy "strict": ${withoutCredentials}, but that model has no working credentials and no later selector in the agent's list has either. A strict agent never falls back to the parent session's model. Add or renew the provider's credentials, or remove the strict policy.`,
			);
		}
		throw new StrictModelError(
			`Agent "${agentName}" has model policy "strict" and none of its model selectors matched an available model: ${expanded.join(", ")}. Define the role in modelRoles or correct the selector, or remove the strict policy.${hint()}`,
		);
	};
}

interface PrewalkArgs {
	agent: AgentDefinition;
	settings: Settings;
	toolNames: readonly string[] | undefined;
	perCallModelGrants: PerCallModelGrants | undefined;
}

/** Whether the spawn can prewalk at all, and its unconditional target pattern. One definition, two callers. */
export function unconditionalPrewalkPattern(args: PrewalkArgs): {
	canPrewalk: boolean;
	unconditionalPattern: string | undefined;
} {
	const canPrewalk = !args.perCallModelGrants && (args.toolNames === undefined || canArmPrewalkHandoff(args.toolNames));
	const unconditionalPattern = !canPrewalk
		? undefined
		: resolveAgentPrewalkPattern({
				settingsOverride: cfgTaskAgentPrewalk.get(args.settings)[args.agent.name],
				agentPrewalk: resolveAgentPrewalkDefault(args.agent, cfgTaskPrewalk.get(args.settings)),
			});
	return { canPrewalk, unconditionalPattern };
}

/** G5: a declared prewalk target that cannot be used refuses a strict spawn. */
export function strictPrewalkRefusal(args: PrewalkArgs & { modelRegistry: ModelRegistry }): StrictModelError | undefined {
	const { unconditionalPattern } = unconditionalPrewalkPattern(args);
	if (unconditionalPattern === undefined) return undefined;
	const target = resolveModelOverride([unconditionalPattern], args.modelRegistry, args.settings).model;
	if (target && args.modelRegistry.hasConfiguredAuth(target)) return undefined;
	return new StrictModelError(
		`Agent "${args.agent.name}" has model policy "strict" and declares prewalk target "${unconditionalPattern}", which does not resolve to an available model or has no credentials. The spawn is refused instead of running the whole task on the starting model. Define the target's role in modelRoles, fix its credentials, or remove the prewalk declaration.`,
	);
}
```

Things to know about this code:

- `isSessionInheritedAgentPattern` is private today. Step 3 exports it. Do not copy the six markers into the fork file: two lists would drift.
- The return type `typeof resolveModelOverrideWithAuthFallback` ties the drop-in to the upstream signature; if upstream changes that signature, the type check fails loudly instead of the strict path silently diverging.
- `unconditionalPrewalkPattern` is the single definition of the composition that currently lives inline in the executor (`E23`). Step 5 makes the executor call it. Do not leave a second copy.
- If oxlint rejects the unused `_parentActiveModelPattern` parameter, keep the signature and silence it inside the function (`void _parentActiveModelPattern;`).

**Check:** `bun run --cwd packages/coding-agent check:types` fails only on the not-yet-exported `isSessionInheritedAgentPattern`.

### Step 3 — Export one resolver helper (upstream, one word)

`packages/coding-agent/src/config/model-resolver.ts`, site `R5`: add `export` in front of `function isSessionInheritedAgentPattern(value: string): boolean {`.

### Step 4 — Frontmatter plumbing (upstream, three files)

1. `packages/coding-agent/src/task/types.ts` (`T12`), inside `AgentDefinition` after the `advisor` field:
   ```ts
   	/** Model policy for spawned sessions of this agent: `strict` refuses the spawn instead of substituting a model. Absent or `default` keeps today's behavior. */
   	modelPolicy?: "strict" | "default";
   ```
2. `packages/coding-agent/src/discovery/helpers.ts`:
   - `ParsedAgentFields` (`T13`): add the same field with a one-line comment.
   - `parseAgentFields` (`T14`): after the advisor block and before `const mcp = parseAgentMcp(frontmatter.mcp);` add:
     ```ts
    	// model-policy: a guard, so a value that is neither "strict" nor "default" warns and stays strict rather
    	// than silently running loose; `true` is a natural way to write an opt-in guard. The frontmatter parser
    	// camelCases the `model-policy` key on read.
    	const raw = frontmatter.modelPolicy;
    	const text = typeof raw === "string" ? raw.trim().toLowerCase() : undefined;
    	let modelPolicy: "strict" | "default" | undefined;
    	if (raw === true || text === "strict") modelPolicy = "strict";
    	else if (raw === false || text === "default") modelPolicy = "default";
    	else if (text || (raw != null && typeof raw !== "string")) {
    		logger.warn("Invalid agent model-policy; treating as strict", { agent: name, value: raw });
    		modelPolicy = "strict";
    	}
     ```
   - The returned object (end of `parseAgentFields`): add `modelPolicy,`.
3. `packages/coding-agent/src/cli/agents-cli.ts` (`T16`), in `toFrontmatter` after the `advisor` line:
   ```ts
   	if (agent.modelPolicy !== undefined) frontmatter.modelPolicy = agent.modelPolicy;
   ```

Nothing else changes: `parseAgent` spreads the parsed fields into the `AgentDefinition`, and bundled agents set no policy.

**Check:** `bun test packages/coding-agent/test/task/task-schema.test.ts` and any test matching `grep -rl "parseAgentFields" packages/coding-agent/test` still pass.

### Step 5 — Executor hookups (upstream, about 20 lines)

File: `packages/coding-agent/src/task/executor.ts`. Make exactly these edits, in this order. Keep oxfmt's import order (run `bun run fmt:tools` only if it reports your files; it rewrites only what oxfmt considers misformatted — verify with `git diff --stat` that no file outside your change set moved).

**5a. Imports.** Add next to the other `../` imports:
```ts
import { agentDeclaresOwnModel, strictPrewalkRefusal, strictSubagentModelResolver, unconditionalPrewalkPattern } from "../fork/model-policy";
import { resolveSubagentModelPolicy } from "../fork/model-policy-settings";
```

**5b. Inherited chain (`E11`).** Add a fourth parameter and use it for the `default` fallback:
```ts
function resolveSubagentInheritedRetryFallbackChain(
	settings: Settings,
	modelRegistry: ModelRegistry,
	role: string | undefined,
	inheritDefault = true,
): string[] | undefined {
	const configuredChains = cfgRetryFallbackChains.get(settings);
	// An explicitly emptied role chain means "no fallbacks", not "inherit
	// default" — mirrors expandDefaultRetryFallbackChains.
	const fallbackChain =
		(role !== undefined ? configuredChains?.[role] : undefined) ?? (inheritDefault ? configuredChains?.default : undefined);
```

**5c. Policy and registry wait (`E7`).** Replace the two lines
```ts
			if (options.perCallModelGrants) {
				await awaitAbortable(modelRegistry.awaitBackgroundRefresh());
			}
```
with
```ts
			const modelPolicy = resolveSubagentModelPolicy(agent, settings);
			const strictModelRules =
				modelPolicy === "strict" && !options.perCallModelGrants && agentDeclaresOwnModel(agent, settings);
			// A strict spawn is refused on what the registry knows, so it must not judge a cold registry.
			if (options.perCallModelGrants || modelPolicy === "strict") {
				await awaitAbortable(modelRegistry.awaitBackgroundRefresh());
			}
```

**5d. Chain call (`E10`).** Add the new argument:
```ts
				? resolveSubagentInheritedRetryFallbackChain(
						subagentSettings,
						modelRegistry,
						modelRole ?? resolveExplicitModelRole(modelPatterns, subagentSettings),
						!strictModelRules,
					)
```

**5e. Resolution (`E12`).** Keep the destructuring; switch the resolver:
```ts
			const resolveSubagentModel = strictModelRules
				? strictSubagentModelResolver(agent.name)
				: resolveModelOverrideWithAuthFallback;
			const {
				model,
				thinkingLevel: resolvedThinkingLevel,
				explicitThinkingLevel,
				authFallbackUsed,
				warning: modelResolutionWarning,
			} = await awaitAbortable(
				resolveSubagentModel(
					modelPatterns,
					options.parentActiveModelPattern,
					modelRegistry,
					settings,
					id,
					{ exactOnly: !!options.perCallModelGrants, allowedProvider },
				),
			);
```
Only two lines of the upstream block change: the three-line `const resolveSubagentModel = …` is inserted, and `resolveModelOverrideWithAuthFallback(` becomes `resolveSubagentModel(`.

**5f. Strict prewalk gate.** Immediately **after** the block `if (authFallbackUsed && model) { … }` (`E15`) and **before** the comment `// Preflight skips these checks while the registry is cold`, insert:
```ts
			// G5 runs before the launch reservation and session file: a refused strict spawn leaves nothing behind.
			if (modelPolicy === "strict") {
				const refusal = strictPrewalkRefusal({
					agent,
					settings,
					toolNames,
					perCallModelGrants: options.perCallModelGrants,
					modelRegistry,
				});
				if (refusal) throw refusal;
			}
```

**5g. Prewalk composition (`E23`).** Replace the six lines that compute `canPrewalk` and `unconditionalPattern`
```ts
			const canPrewalk = !perCallModelGrants && (toolNames === undefined || canArmPrewalkHandoff(toolNames));
			const unconditionalPattern = !canPrewalk
				? undefined
				: resolveAgentPrewalkPattern({
						settingsOverride: cfgTaskAgentPrewalk.get(settings)[agent.name],
						agentPrewalk: resolveAgentPrewalkDefault(agent, cfgTaskPrewalk.get(settings)),
					});
```
with
```ts
			const { canPrewalk, unconditionalPattern } = unconditionalPrewalkPattern({
				agent,
				settings,
				toolNames,
				perCallModelGrants,
			});
```
This is a pure move: the logic is byte-for-byte the composition from Step 2. Keep the line `const perCallModelGrants = options.perCallModelGrants;` above it (it is still used further down). Remove the imports that become unused in `executor.ts` (`canArmPrewalkHandoff`, `resolveAgentPrewalkDefault`, `resolveAgentPrewalkPattern`, `cfgTaskAgentPrewalk`, `cfgTaskPrewalk`) if oxlint reports them.

Do **not** change `E26`: when a strict spawn passes the gate, `model` is defined, so the child already receives neither `modelPattern` nor `modelPatternParentFallback`.

**Check:** `bun test` on the four prewalk and advisor tests in section 6.5 plus `test/task/subagent-retry-fallback.test.ts`.

### Step 6 — Register the setting (upstream, two lines)

`packages/coding-agent/src/config/all-settings.ts` (`K3`): add `import * as forkModelPolicySettings from "../fork/model-policy-settings";` next to the other domain imports, and add `forkModelPolicySettings,` in `DOMAINS` directly after `taskSettings,`.

Do not edit `packages/coding-agent/src/fork/install.ts`: settings register when their domain module is imported; no install hook is needed.

### Step 7 — Tests (two new files)

Section 6 lists every test. Put them in `packages/coding-agent/test/fork/model-policy.test.ts` and `packages/coding-agent/test/fork/model-policy-settings.test.ts`. Do not edit existing test files.

### Step 8 — Docs, changelog, fork change list

| File | Site | Change |
| --- | --- | --- |
| `docs/task-agent-discovery.md` | `D1` | Add `modelPolicy` to the optional-fields list. |
| `docs/task-agent-discovery.md` | `D2` | Add a bullet after the `model` bullet: "`model-policy: strict` refuses the spawn instead of substituting a model: the agent's own selectors must resolve (provider-qualified ones exactly), have working credentials, never inherit `retry.fallbackChains.default`, and a declared prewalk target must be usable. The error names the agent and the fix. The `task.agentModelPolicy` record (agent name → `strict` or `default`) sets the same policy from settings; `strict` from any source wins. Applies only to agents that declare their own `model`; an agent that inherits the session model is unaffected." |
| `docs/task-agent-discovery.md` | `D3` | After "An unavailable target is skipped instead of failing the spawn." add "A strict agent (see `model-policy`) is refused instead." |
| `docs/task-agent-discovery.md` | `D5` | After "auth fallback to the parent session's model" add "(never for a strict agent, see `model-policy`)". |
| `docs/prewalk.md` | `D11` | In "Subagent prewalk", add one sentence: a strict agent with an unusable unconditional target is refused at spawn. |
| `docs/tools/task.md` | `D12` | In "Model priority" (L125) add that a strict agent never falls back to the parent session's model. |
| `packages/coding-agent/CHANGELOG.md` | `D15` | Under `## [Unreleased]` → `### Added`, one line: `- Agent frontmatter \`model-policy: strict\` (or the \`task.agentModelPolicy\` record) makes a subagent refuse to spawn instead of silently running on the parent session's model: an unresolved role or selector, a model without working credentials, an unavailable prewalk target, or only the default fallback chain each fail the spawn with an error naming the agent and the fix` |
| `DOWNSTREAM_CHANGELOG.md` | `D16` | One bullet under "Changes on top of upstream", in the style of the existing entries, pointing at `packages/coding-agent/src/fork/model-policy.ts`. |

Changelog rules: one line, user-facing, no root-cause narration, under `[Unreleased]` only.

### Step 9 — Final checks

Section 6.6 lists the commands. Run them after your last edit, then stop.

## 6. Tests

### 6.1 Conventions

- Copy the harness from `test/task/subagent-retry-fallback.test.ts` (`X2`): build models with `buildModel`, call `runSubprocess(executorOptions({...}))` under `mockCreateAgentSession`, and read `Settings.isolated({...})`.
- Import the fork modules by relative path, as `test/fork/settings-policy.test.ts` does: `../../src/fork/model-policy`.
- Use the helpers in `test/helpers/ucodingagen9.ts` (`X1`): `taskAgent`, `yieldingSession`, `mockCreateAgentSession`, `fakeModelRegistry(models, getApiKey)`, `executorOptions`, `spawnWith`.
- Fallback chains in isolated settings: `Settings.isolated({ "retry.fallbackChains": { default: ["parent/expensive"] } })` (see `test-chain`).
- Layer behavior is tested with overlays, as `test/task/model-approval.test.ts` does. `root.overlay(overrides, { derived: true })` is a derived settings object whose `grantAuthority()` is the root's: its own values are live but not operator values, like a project or subagent-injected layer. `root.overlay(overrides)` without `derived` is a host overlay whose values are operator values.
- Restore mocks in `afterEach(() => vi.restoreAllMocks())`.

### 6.2 Shared fixtures (reference)

```ts
function model(provider: string, id: string): Model<Api> {
	return buildModel({
		provider,
		id,
		name: id,
		api: "openai-completions",
		baseUrl: `https://${provider}.example.test`,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	});
}

const CHEAP = model("cheap", "worker");
const PARENT = model("parent", "expensive");

/** A strict agent; `policy` omitted gives the same agent under the default policy. */
function worker(policy: "strict" | undefined, modelValue: string[]): AgentDefinition {
	return { ...taskAgent, name: "strict-worker", model: modelValue, ...(policy ? { modelPolicy: policy } : {}) };
}
```

### 6.3 `test/fork/model-policy-settings.test.ts`

| ID | Arrange | Assert | Failure it defends against |
| --- | --- | --- | --- |
| P1 | Agent with `modelPolicy: "strict"`, empty settings | policy is `strict` | Frontmatter opt-in is ignored. |
| P2 | Agent without a policy; `task.agentModelPolicy: { "strict-worker": "strict" }` on the settings | `strict` | The settings record is ignored. |
| P3 | Agent with `modelPolicy: "default"`; record says `strict` | `strict` | A `default` downgrades a `strict`. |
| P4 | `root = Settings.isolated()`; `live = root.overlay({ "task.agentModelPolicy": { "strict-worker": "strict" } }, { derived: true })`; agent without a policy; policy read from `live` | `strict` | A project cannot add strictness. |
| P5 | `root = Settings.isolated({ "task.agentModelPolicy": { "strict-worker": "strict" } })`; `live = root.overlay({ "task.agentModelPolicy": { "strict-worker": "default" } }, { derived: true })`; read from `live` | `strict` | A project can turn a guard off. |
| P6 | `task.agentModelPolicy: { "strict-worker": "loose" }` | Settings load throws with `Invalid task.agentModelPolicy.strict-worker` | A typo in the record silently means `default`. |
| P7 | Record `{ "other-agent": "strict" }`, agent `strict-worker` | `default` | The policy of one agent leaks to another. |
| P8 | `Settings.isolated().overlay({ "task.agentModelPolicy": { "strict-worker": "strict" } })`, a host overlay without `derived` | `strict` | An SDK host's own overlay is ignored as operator authority. |

### 6.4 `test/fork/model-policy.test.ts`

Pure functions.

| ID | Call | Assert | Failure it defends against |
| --- | --- | --- | --- |
| M1 | `agentDeclaresOwnModel` for `model: ["@role"]` | `true` | Strict rules skip a declared model. |
| M2 | Same for each inherit marker (`@task`, `@default`, `*`, `default`), and for no `model` | `false` | A strict inherit agent loses the `default` chain. |
| M3 | Agent without `model`, `task.agentModelOverrides: { "strict-worker": "@role" }` | `true` | Overrides-routed agents (vibe tiers) escape the rules. |
| M4 | `strictSubagentModelResolver("strict-worker")` with patterns `["@cheap"]`, role `cheap` → `cheap/worker`, registry has the model, key present | Resolves to `cheap/worker`, `authFallbackUsed` is `false` | Strict resolution rejects a valid agent. |
| M5 | Patterns `["@zz-no-such-role"]` | Throws `StrictModelError` containing `none of its model selectors matched` | Leak 1 returns. |
| M6 | Role `cheap` → `nonexistent/model-x:high` | Throws containing `matches a model only approximately` or `none of its model selectors matched`, and the agent name | Leak 1 through a bad role value returns. |
| M7 | Role → `cheap/work` (a prefix of `cheap/worker`) | Throws containing `matches a model only approximately` | Leak 3: a mistyped qualified selector fuzzy-matches. |
| M8 | Role → `cheap/worker`; `getApiKey` returns `undefined` for it; parent pattern names an authenticated model | Throws containing `no working credentials`; the parent's model is never returned | Leak 2 returns. |
| M9 | Patterns `["@no-key", "@cheap"]` where the first resolves without credentials | Resolves to `cheap/worker` | The agent's own ordered list stops serving as its chain. |
| M10 | Patterns `["@smol"]` with `smol` unconfigured and no `default` role configured (an unconfigured `smol` inherits a configured `default` before the built-in list, `R10`); registry contains `anthropic/claude-haiku-5-5`, an entry of the built-in `smol` list | Resolves to that model | G3 applied to bare fragments breaks every unconfigured built-in role. |
| M11 | Role → `cheap/worker` with `disabledProviders: ["cheap"]` | Throws (G1) | A disabled provider's model is used. |

Spawn level, through `runSubprocess`. Each proves the refusal is observable where the delegating model looks.

| ID | Arrange | Assert | Failure it defends against |
| --- | --- | --- | --- |
| S1 | Strict agent, `modelOverride: ["@zz-no-such-role"]`, `parentActiveModelPattern: "parent/expensive"`, registry has `PARENT` and `CHEAP` | `exitCode` is 1; `error` contains `Agent "strict-worker" has model policy "strict"`; the `mockCreateAgentSession` spy was not called | Leak 1 at spawn level; or a child session is created for a refused spawn. |
| S2 | Strict agent, role resolves, no credentials for it, parent authenticated | `error` contains `no working credentials`; spy not called | Leak 2 at spawn level. |
| S3 | Strict agent, role `cheap` → `cheap/worker`, credentials present, parent pattern set | `exitCode` is 0; the options handed to `createAgentSession` have `model.id === "worker"` and `modelPatternParentFallback === undefined` | Strict breaks valid agents, or the child can still fall back to the parent. |
| S4 | Same as S1 with the policy omitted | Options handed to `createAgentSession` have `modelPattern` equal to `["@zz-no-such-role"]` and `modelPatternParentFallback === "parent/expensive"` | The default policy changed. |
| S5 | Strict agent with `prewalk: "@missing-target"`, own model valid | `error` contains `declares prewalk target`; spy not called | Leak 5. |
| S6 | Strict agent with `prewalk: "@cheap"`, own model a different valid model | `exitCode` is 0; options handed to `createAgentSession` carry `prewalk` with target `cheap/worker` | G5 refuses a usable target, or the later prewalk block stopped arming. |
| S7 | Strict agent, single valid role, `retry.fallbackChains.default: ["parent/expensive"]` and no chain for the role | `cfgRetryFallbackChains.get(childSettings)` has no `subagent:<id>` chain (or an empty one); `default`'s selectors are absent | Leak 4. |
| S8 | Same as S7 with the policy omitted | The `subagent:<id>` chain equals `["parent/expensive"]` | S7 passed because the harness never installs chains. |
| S9 | Strict agent, role with its own chain `["cheap/backup"]`, plus a `default` chain | The `subagent:<id>` chain equals the role's chain | G4 strips the agent's declared chain. |
| F1 | `parseAgentFields({ name, description, "model-policy": "strict" })`… use the camelCase key the parser produces: `{ name, description, modelPolicy: "strict" }` | `modelPolicy === "strict"` | The frontmatter key is dropped. |
| F2 | `modelPolicy: "strick"` | `modelPolicy === "strict"` and `logger.warn` was called | A typo silently disables the guard. |
| F3 | No policy key; `modelPolicy: "default"` | `undefined`; `"default"` | Absent and explicit-default differ. |
| F4 | `modelPolicy: true`, then `modelPolicy: false` | `"strict"`, then `"default"` | A natural opt-in spelling is silently dropped. |
| F5 | `modelPolicy: 5` | `"strict"` and `logger.warn` called | A malformed guard value silently disables itself. |

Representative spawn-level tests, written out:

```ts
it("refuses a strict agent whose role is undefined instead of running it on the parent's model", async () => {
	const spy = mockCreateAgentSession(() => yieldingSession().session);
	const result = await runSubprocess(
		executorOptions({
			agent: worker("strict", ["@zz-no-such-role"]),
			modelOverride: ["@zz-no-such-role"],
			parentActiveModelPattern: "parent/expensive",
			modelRegistry: fakeModelRegistry([PARENT, CHEAP]),
		}),
	);
	expect(spy).not.toHaveBeenCalled();
	expect(result.exitCode).toBe(1);
	expect(result.error).toContain('Agent "strict-worker" has model policy "strict"');
	expect(result.error).toContain("none of its model selectors matched");
});

it("runs a strict agent on exactly its declared model and hands the child no parent fallback", async () => {
	const { result, forwarded } = await spawnWith({
		agent: worker("strict", ["@cheap"]),
		modelOverride: ["@cheap"],
		settings: Settings.isolated({ modelRoles: { cheap: "cheap/worker" } }),
		parentActiveModelPattern: "parent/expensive",
		modelRegistry: fakeModelRegistry([PARENT, CHEAP]),
	});
	expect(result.exitCode).toBe(0);
	expect(forwarded?.model?.id).toBe("worker");
	expect(forwarded?.modelPatternParentFallback).toBeUndefined();
});
```

For S2, pass a credential function: `fakeModelRegistry([PARENT, CHEAP], async candidate => (candidate.provider === "cheap" ? undefined : "test-key"))`.

### 6.5 Existing tests that must keep passing, untouched

| Files | Why |
| --- | --- |
| `test/model-resolver.test.ts` (`X3`) | Default auth fallback. |
| `test/sdk-model-selection.test.ts` (`X4`) | Default parent fallback message. |
| `test/task/subagent-retry-fallback.test.ts` (`X2`) | Chain installation, including `default` inheritance for non-strict agents. |
| `test/task/persisted-revive.test.ts` (`X5`) | Cold revival. |
| `test/task/executor-prewalk.test.ts`, `test/task/executor-prewalk-auto.test.ts`, `test/task/parked-subagent-prewalk-revive.test.ts`, `test/subagent-advisor.test.ts` (`X6`) | The executor's prewalk block moved into `unconditionalPrewalkPattern`. |
| `test/task/model-approval.test.ts` | Per-call grants, untouched path. |
| every file matching `grep -rl "parseAgentFields\|toFrontmatter" packages/coding-agent/test` | Frontmatter plumbing. |

If one of these fails after your change, your change broke the default policy. Fix your change; never edit the test.

### 6.6 Commands

Run from the repository root after the last edit:

```sh
bun test packages/coding-agent/test/fork/model-policy.test.ts packages/coding-agent/test/fork/model-policy-settings.test.ts
bun test packages/coding-agent/test/model-resolver.test.ts packages/coding-agent/test/sdk-model-selection.test.ts packages/coding-agent/test/task/subagent-retry-fallback.test.ts packages/coding-agent/test/task/persisted-revive.test.ts packages/coding-agent/test/task/model-approval.test.ts
bun test packages/coding-agent/test/task/executor-prewalk.test.ts packages/coding-agent/test/task/executor-prewalk-auto.test.ts packages/coding-agent/test/task/parked-subagent-prewalk-revive.test.ts packages/coding-agent/test/subagent-advisor.test.ts
bun check
```

`bun check` covers oxlint, oxfmt and type checks across packages and takes minutes. It is required. Do not run the whole test suite.

## 7. Acceptance

All must hold. Each line is verified by the named test or command.

- [ ] The three reproduced leaks (undefined role, role pointing at a missing model, model without credentials) each produce a spawn error with an actionable message, with no child session created and no tokens spent — S1, S2, M5, M6, M8.
- [ ] A mistyped provider-qualified selector is refused, never fuzzy-matched — M7.
- [ ] A strict agent with valid roles behaves exactly as before, including the prewalk hand-off — S3, S6, M4.
- [ ] A strict agent never inherits `retry.fallbackChains.default`, and keeps its own role chain — S7, S9.
- [ ] An agent with a declared but unusable prewalk target is refused before any session file exists — S5.
- [ ] Non-strict agents are unchanged — S4, S8, and every file in 6.5 passing without edits.
- [ ] A project layer can add strictness and cannot remove it — P4, P5.
- [ ] `bun check` passes; the four docs, the changelog line and the `DOWNSTREAM_CHANGELOG.md` bullet are in place.
- [ ] The manual repro in [`04-verification.md`](04-verification.md#2-manual-reproduction) shows the refusal in a real session (only possible once a build is installed; report it as not run if you cannot).

## 8. Traps

Each of these is a plausible wrong turn. All were considered while writing this spec.

1. **`exactOnly: true` for every pattern.** Unconfigured built-in roles expand to bare fragments and would never match (M10, `B2`).
2. **`exactOnly` on unexpanded role aliases.** Exact mode never expands `@role` (`R1` in the code map). Always expand first with `resolveConfiguredModelPatterns`.
3. **Throwing the prewalk refusal inside the existing prewalk block (`E25`).** That block runs after the launch reservation and the session file open (`E21`, `E22`). A refusal there leaves an empty child session behind. That is why 5f is placed right after the model gate.
4. **Setting `refused = true`.** It means "another agent holds the launch id" (`E29`).
5. **Adding the policy to `ExecutorOptions`.** Options are cloned into workers (`E1`). Derive the policy inside `runSubprocessOnThisThread` from `agent` and `settings`.
6. **Reading `subagentSettings` for the policy.** Use the spawn's `settings` (`E4`) plus `grantAuthority()`.
7. **Judging a cold registry.** Without the wait added in 5c, a strict spawn fails on a model that discovery has not listed yet.
8. **"Fixing" the default path.** Upstream's parent fallback is intentional (issue #985) for availability. The default resolver is not modified. Only `isSessionInheritedAgentPattern` gains `export`.
9. **Leaving two copies of the prewalk composition.** One definition, two callers (`unconditionalPrewalkPattern`).
10. **Editing `src/fork/install.ts`.** No hook is needed.
11. **Giving the setting `protocolDefault`.** See Step 1.
12. **Writing `model-policy` as the frontmatter key in `agents-cli.ts`.** The parser camelCases on read, so the writer uses `modelPolicy`, like `thinkingLevel`.
13. **Using `default` to mean "off" in the record.** `default` is a value of the record for readability; it never overrides a `strict` from elsewhere (P3).

## 9. Out of scope

Do not do these, even if they look adjacent.

| Item | Why |
| --- | --- |
| Global switch `task.modelPolicy: strict` | Open decision O1 in `pickup.md`. Appendix A has the spec; implement it only if your task text says "include the global switch". |
| Showing the used model in the result text | Already in the task result header (`model="…"`); `task.showResolvedModelBadge` exists. |
| Cold revival (`revive`, `T19`) | Falls back to the agent's own spawn-time model, not the session parent's. Per-call revival already throws. Not a leak. |
| Eval `completion(model: "@role")` and judge role resolution | Different path, not audited for this pickup. Mention it in your report if you see the same pattern. |
| Increment 2 (model pool, other gates) | [`03-increment-2-model-pool.md`](03-increment-2-model-pool.md). Not approved. |
| An upstream pull request | Not asked. |

## 10. Report back

End your work with this report, filled in. Facts only; mark anything you did not observe as inference.

```
Increment 1 (strict model policy) — report
Files created:   <paths>
Upstream files edited (lines added/removed each): <path> +a/-d …
New tests:        <count> passing
Existing tests (6.5): <files> — <pass/fail counts>, edited: none
bun check:        <pass|fail; if fail, which files and whether they are yours>
Docs/changelog/DOWNSTREAM_CHANGELOG.md: <done|not done>
Manual repro (04-verification.md §2): <done: result | not run: why>
Deviations from the spec: <none|list with reason>
Open issues noticed: <none|list>
Not committed.
```

## Appendix A — Global switch (only when the task says so)

Open decision O1. If approved, add to `model-policy-settings.ts`:

```ts
export const cfgTaskModelPolicy = register({
	id: "task.modelPolicy",
	type: "enum",
	values: ["default", "strict"] as const,
	default: "default",
	ui: {
		tab: "tasks",
		group: "Subagents",
		label: "Default Agent Model Policy",
		description:
			"Model policy for every agent that declares its own `model`. strict: a spawn is refused instead of substituting a model (see Agent Model Policy). Agent frontmatter and task.agentModelPolicy can only add strictness.",
		options: [
			{ value: "default", label: "Default", description: "Unresolved or credential-less models fall back to the parent session's model" },
			{ value: "strict", label: "Strict", description: "Refuse the spawn; never run on a model the agent did not declare" },
		],
	},
});
```

and extend `resolveSubagentModelPolicy`: return `strict` also when `cfgTaskModelPolicy.get(layers)` is `strict` for the operator view or the live view. Add one settings test (global `strict` on a project layer only makes an agent strict; global `strict` cannot be lowered to `default` by a project layer) and one spawn test (the bundled-pattern agent `task` with `model: "@task"` stays unaffected because it inherits). Document the setting next to the record in `docs/task-agent-discovery.md`.
