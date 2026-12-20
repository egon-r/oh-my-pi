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
import { canArmPrewalkHandoff } from "../session/prewalk";
import type { PerCallModelGrants } from "../task/model-approval";
import { resolveAgentPrewalkDefault } from "../task/prewalk";
import { cfgTaskAgentModelOverrides, cfgTaskAgentPrewalk, cfgTaskPrewalk } from "../task/settings";
import type { AgentDefinition } from "../task/types";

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
		void _parentActiveModelPattern;
		const disabled = disabledProviderIds(settings);
		let lookup: ModelLookupRegistry = modelRegistry;
		if (disabled.size > 0 || options?.allowedProvider !== undefined) {
			const enabled = modelRegistry
				.getAvailable()
				.filter(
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
		let withoutCredentials: string | undefined;
		for (const selector of expanded) {
			const resolved = resolveModelOverride([selector], lookup, settings, {
				exactOnly: isProviderQualified(selector),
			});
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
			`Agent "${agentName}" has model policy "strict" and none of its model selectors matched an available model: ${expanded.join(", ")}. Define the role in modelRoles or correct the selector, or remove the strict policy.${providerModelHint(expanded.find(isProviderQualified) ?? expanded[0], modelRegistry.getAvailable())}`,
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
	const canPrewalk =
		!args.perCallModelGrants && (args.toolNames === undefined || canArmPrewalkHandoff(args.toolNames));
	const unconditionalPattern = !canPrewalk
		? undefined
		: resolveAgentPrewalkPattern({
				settingsOverride: cfgTaskAgentPrewalk.get(args.settings)[args.agent.name],
				agentPrewalk: resolveAgentPrewalkDefault(args.agent, cfgTaskPrewalk.get(args.settings)),
			});
	return { canPrewalk, unconditionalPattern };
}

/** G5: a declared prewalk target that cannot be used refuses a strict spawn. */
export function strictPrewalkRefusal(
	args: PrewalkArgs & { modelRegistry: ModelRegistry },
): StrictModelError | undefined {
	const { unconditionalPattern } = unconditionalPrewalkPattern(args);
	if (unconditionalPattern === undefined) return undefined;
	const target = resolveModelOverride([unconditionalPattern], args.modelRegistry, args.settings).model;
	if (target && args.modelRegistry.hasConfiguredAuth(target)) return undefined;
	return new StrictModelError(
		`Agent "${args.agent.name}" has model policy "strict" and declares prewalk target "${unconditionalPattern}", which does not resolve to an available model or has no credentials. The spawn is refused instead of running the whole task on the starting model. Define the target's role in modelRoles, fix its credentials, or remove the prewalk declaration.`,
	);
}
