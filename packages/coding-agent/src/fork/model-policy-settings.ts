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
			'Agent name to "strict" or "default". A strict agent is refused when its model does not resolve, has no working credentials, only the default fallback chain would apply, or its declared prewalk target is unavailable; it never runs on the parent session\'s model. Agent frontmatter `model-policy: strict` does the same per agent. A project layer can only add strictness.',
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
