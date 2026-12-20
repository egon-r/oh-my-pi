/**
 * P1–P8: the effective subagent model policy (`resolveSubagentModelPolicy`).
 *
 * Every row names the regression it defends: a guard that can be silently
 * downgraded, leaked across agents, or ignored per layer lets a strict agent
 * run on a substituted model again (the leak the strict policy exists to close).
 */
import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { resolveSubagentModelPolicy } from "../../src/fork/model-policy-settings";

/** The agent every record entry in these tests addresses. */
const policyAgent = (modelPolicy?: "strict" | "default"): Pick<AgentDefinition, "name" | "modelPolicy"> => ({
	name: "strict-worker",
	...(modelPolicy !== undefined ? { modelPolicy } : {}),
});

describe("resolveSubagentModelPolicy", () => {
	it("P1: frontmatter `model-policy: strict` alone makes the policy strict (frontmatter opt-in ignored)", () => {
		expect(resolveSubagentModelPolicy(policyAgent("strict"), Settings.isolated())).toBe("strict");
	});

	it("P2: a `task.agentModelPolicy` entry alone makes the policy strict (settings record ignored)", () => {
		const settings = Settings.isolated({ "task.agentModelPolicy": { "strict-worker": "strict" } });
		expect(resolveSubagentModelPolicy(policyAgent(), settings)).toBe("strict");
	});

	it("P3: a record `strict` wins over frontmatter `default` (a `default` downgrades a `strict`)", () => {
		const settings = Settings.isolated({ "task.agentModelPolicy": { "strict-worker": "strict" } });
		expect(resolveSubagentModelPolicy(policyAgent("default"), settings)).toBe("strict");
	});

	it("P4: a derived overlay (project layer) can add strictness (a project cannot add strictness)", () => {
		const root = Settings.isolated();
		const live = root.overlay({ "task.agentModelPolicy": { "strict-worker": "strict" } }, { derived: true });
		expect(resolveSubagentModelPolicy(policyAgent(), live)).toBe("strict");
	});

	it("P5: a derived overlay cannot turn an operator's strict entry off (a project can turn a guard off)", () => {
		const root = Settings.isolated({ "task.agentModelPolicy": { "strict-worker": "strict" } });
		const live = root.overlay({ "task.agentModelPolicy": { "strict-worker": "default" } }, { derived: true });
		expect(resolveSubagentModelPolicy(policyAgent(), live)).toBe("strict");
	});

	it("P7: an entry for another agent leaves this agent at `default` (the policy of one agent leaks to another)", () => {
		const settings = Settings.isolated({ "task.agentModelPolicy": { "other-agent": "strict" } });
		expect(resolveSubagentModelPolicy(policyAgent(), settings)).toBe("default");
	});

	it("P8: a host overlay without `derived` counts as operator authority (an SDK host's overlay is ignored as authority)", () => {
		const settings = Settings.isolated().overlay({ "task.agentModelPolicy": { "strict-worker": "strict" } });
		expect(resolveSubagentModelPolicy(policyAgent(), settings)).toBe("strict");
	});
});

describe("task.agentModelPolicy validation", () => {
	it("P6: an entry that is neither `strict` nor `default` fails settings load (a typo silently means `default`)", () => {
		expect(() => Settings.isolated({ "task.agentModelPolicy": { "strict-worker": "loose" } })).toThrow(
			"Invalid task.agentModelPolicy.strict-worker",
		);
	});
});
