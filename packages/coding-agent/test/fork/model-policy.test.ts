/**
 * Strict model policy tests: M1–M11 (pure resolver rules G1–G4), S1–S9
 * (observable spawn refusals through `runSubprocess`), F1–F5 (frontmatter
 * `model-policy` parsing).
 *
 * Every row names the regression it defends: each one is a way a strict agent
 * ends up running on a model nobody declared for it, or a way the guard
 * silently disables itself.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { parseAgentFields } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { type ExecutorOptions, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { logger } from "@oh-my-pi/pi-utils";
import { agentDeclaresOwnModel, StrictModelError, strictSubagentModelResolver } from "../../src/fork/model-policy";
import {
	executorOptions,
	fakeModelRegistry,
	mockCreateAgentSession,
	spawnWith,
	taskAgent,
	yieldingSession,
} from "../helpers/ucodingagen9";

const AGENT_NAME = "strict-worker";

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
function worker(policy: "strict" | undefined, modelValue?: string[]): AgentDefinition {
	return {
		...taskAgent,
		name: AGENT_NAME,
		...(modelValue !== undefined ? { model: modelValue } : {}),
		...(policy ? { modelPolicy: policy } : {}),
	};
}

const cheapSettings = () => Settings.isolated({ modelRoles: { cheap: "cheap/worker" } });

/**
 * Run the strict resolver the way the executor does: with a parent pattern
 * present, so a test only passes when the parent's model is never consulted.
 */
const resolveStrict = (
	patterns: string[],
	settings: Settings = Settings.isolated(),
	registry: ModelRegistry = fakeModelRegistry([PARENT, CHEAP]),
	parentPattern: string | undefined = "parent/expensive",
) => strictSubagentModelResolver(AGENT_NAME)(patterns, parentPattern, registry, settings, "model-policy-test");

/**
 * Assert the call refuses with a `StrictModelError` naming the agent and its
 * strict policy, and return the message for the rule-specific phrase.
 */
async function expectStrictRefusal(refusal: Promise<unknown>): Promise<string> {
	try {
		await refusal;
	} catch (error) {
		expect(error).toBeInstanceOf(StrictModelError);
		const strictError = error as StrictModelError;
		expect(strictError.name).toBe("StrictModelError");
		expect(strictError.message).toContain(`Agent "${AGENT_NAME}"`);
		expect(strictError.message).toContain('model policy "strict"');
		return strictError.message;
	}
	throw new Error("expected the strict resolver to refuse the spawn");
}

describe("agentDeclaresOwnModel", () => {
	it("M1: a declared role model counts as the agent's own model (strict rules skip a declared model)", () => {
		expect(agentDeclaresOwnModel(worker(undefined, ["@role"]), Settings.isolated())).toBeTrue();
	});

	it("M2: inherit markers and an absent model are not an own model (a strict inherit agent loses the default chain)", () => {
		for (const marker of ["@task", "@default", "*", "default", "pi/task", "pi/default"]) {
			expect(agentDeclaresOwnModel(worker(undefined, [marker]), Settings.isolated()), marker).toBeFalse();
		}
		expect(agentDeclaresOwnModel(worker(undefined), Settings.isolated())).toBeFalse();
	});

	it("M3: a task.agentModelOverrides entry counts as the agent's own model (overrides-routed agents escape the rules)", () => {
		const settings = Settings.isolated({ "task.agentModelOverrides": { [AGENT_NAME]: "@role" } });
		expect(agentDeclaresOwnModel(worker(undefined), settings)).toBeTrue();
	});
});

describe("strictSubagentModelResolver", () => {
	it("M4: resolves a valid strict agent to exactly its own model (strict resolution rejects a valid agent)", async () => {
		const resolved = await resolveStrict(["@cheap"], cheapSettings());
		expect(resolved.model?.provider).toBe("cheap");
		expect(resolved.model?.id).toBe("worker");
		expect(resolved.authFallbackUsed).toBeFalse();
	});

	it("M5: refuses when no selector resolves instead of returning undefined (Leak 1: silent parent fallback)", async () => {
		const message = await expectStrictRefusal(resolveStrict(["@zz-no-such-role"], Settings.isolated()));
		expect(message).toContain("none of its model selectors matched");
	});

	it("M6: refuses a role value that names no model (Leak 1 through a bad role value)", async () => {
		const message = await expectStrictRefusal(
			resolveStrict(["@cheap"], Settings.isolated({ modelRoles: { cheap: "nonexistent/model-x:high" } })),
		);
		// Either refusal is spec-conformant: the selector matches nothing exactly,
		// and the parent's model must not be consulted either way.
		expect(/matches a model only approximately|none of its model selectors matched/.test(message)).toBeTrue();
	});

	it("M7: refuses a mistyped qualified selector instead of fuzzy-matching it (Leak 3: silent approximate match)", async () => {
		// "cheap/work" is a prefix of "cheap/worker". The upstream matcher never
		// approximates a provider-qualified selector whose provider is in the
		// pool, so the approximate match is realized by an id that contains the
		// selector — exactly what the default (fuzzy) policy would have served.
		const approximate = model("acme", "cheap/worker");
		const message = await expectStrictRefusal(
			resolveStrict(
				["@cheap"],
				Settings.isolated({ modelRoles: { cheap: "cheap/work" } }),
				fakeModelRegistry([PARENT, approximate]),
			),
		);
		expect(message).toContain("matches a model only approximately");
	});

	it("M8: refuses a resolved model without credentials instead of the parent's model (Leak 2: auth fallback)", async () => {
		const uncredentialed = fakeModelRegistry([PARENT, CHEAP], async candidate =>
			candidate.provider === "cheap" ? undefined : "test-key",
		);
		const message = await expectStrictRefusal(resolveStrict(["@cheap"], cheapSettings(), uncredentialed));
		expect(message).toContain("no working credentials");
	});

	it("M9: an authenticated later selector still serves after a credential-less one (the agent's own list stops being its chain)", async () => {
		const keys = fakeModelRegistry([model("nokey", "model"), CHEAP], async candidate =>
			candidate.provider === "nokey" ? undefined : "test-key",
		);
		const resolved = await resolveStrict(
			["@no-key", "@cheap"],
			Settings.isolated({ modelRoles: { "no-key": "nokey/model", cheap: "cheap/worker" } }),
			keys,
		);
		expect(resolved.model?.provider).toBe("cheap");
		expect(resolved.model?.id).toBe("worker");
		expect(resolved.authFallbackUsed).toBeFalse();
	});

	it("M10: an unconfigured built-in role still resolves through its built-in list (G3 on bare fragments breaks built-in roles)", async () => {
		const haiku = model("anthropic", "claude-haiku-5-5");
		const resolved = await resolveStrict(["@smol"], Settings.isolated(), fakeModelRegistry([haiku]));
		expect(resolved.model?.provider).toBe("anthropic");
		expect(resolved.model?.id).toBe("claude-haiku-5-5");
	});

	it("M11: a disabled provider's model is refused, never used (a disabled provider's model is used)", async () => {
		const message = await expectStrictRefusal(
			resolveStrict(
				["@cheap"],
				Settings.isolated({ modelRoles: { cheap: "cheap/worker" }, disabledProviders: ["cheap"] }),
			),
		);
		expect(message).toContain("none of its model selectors matched");
	});
});

describe("strict spawns through runSubprocess", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** Spawn `id` and capture what the child session was created with (harness from test/task/subagent-retry-fallback.test.ts). */
	async function spawnChild(id: string, overrides: Partial<ExecutorOptions>) {
		let options: CreateAgentSessionOptions | undefined;
		mockCreateAgentSession(created => {
			options = created;
			return yieldingSession().session;
		});
		const result = await runSubprocess(
			executorOptions({ id, task: "work", modelRegistry: fakeModelRegistry([PARENT, CHEAP]), ...overrides }),
		);
		const settings = options?.settings;
		return {
			result,
			options,
			chains: (settings ? cfgRetryFallbackChains.get(settings) : undefined) as Record<string, unknown[]> | undefined,
		};
	}

	it("S1: refuses a strict agent whose role is undefined instead of running it on the parent's model (Leak 1; or a child session created for a refused spawn)", async () => {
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
		expect(result.error).toContain(`Agent "${AGENT_NAME}" has model policy "strict"`);
		expect(result.error).toContain("none of its model selectors matched");
	});

	it("S2: refuses a strict agent whose model has no credentials instead of the parent's model (Leak 2 at spawn level)", async () => {
		const spy = mockCreateAgentSession(() => yieldingSession().session);
		const result = await runSubprocess(
			executorOptions({
				agent: worker("strict", ["@cheap"]),
				modelOverride: ["@cheap"],
				settings: cheapSettings(),
				parentActiveModelPattern: "parent/expensive",
				modelRegistry: fakeModelRegistry([PARENT, CHEAP], async candidate =>
					candidate.provider === "cheap" ? undefined : "test-key",
				),
			}),
		);
		expect(spy).not.toHaveBeenCalled();
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("no working credentials");
	});

	it("S3: runs a strict agent on exactly its declared model and hands the child no parent fallback (strict breaks valid agents, or the child still falls back)", async () => {
		const { result, forwarded } = await spawnWith({
			agent: worker("strict", ["@cheap"]),
			modelOverride: ["@cheap"],
			settings: cheapSettings(),
			parentActiveModelPattern: "parent/expensive",
			modelRegistry: fakeModelRegistry([PARENT, CHEAP]),
		});
		expect(result.exitCode).toBe(0);
		expect(forwarded?.model?.id).toBe("worker");
		expect(forwarded?.modelPatternParentFallback).toBeUndefined();
	});

	it("S4: a non-strict spawn keeps the default policy's parent fallback (the default policy changed)", async () => {
		const { forwarded } = await spawnWith({
			agent: worker(undefined, ["@zz-no-such-role"]),
			modelOverride: ["@zz-no-such-role"],
			parentActiveModelPattern: "parent/expensive",
			modelRegistry: fakeModelRegistry([PARENT, CHEAP]),
		});
		expect(forwarded?.modelPattern).toEqual(["@zz-no-such-role"]);
		expect(forwarded?.modelPatternParentFallback).toBe("parent/expensive");
	});

	it("S5: refuses a strict agent whose declared prewalk target is unusable (Leak 5; or a child session created for a refused spawn)", async () => {
		const spy = mockCreateAgentSession(() => yieldingSession().session);
		const result = await runSubprocess(
			executorOptions({
				agent: {
					...taskAgent,
					name: AGENT_NAME,
					model: ["@cheap"],
					prewalk: "@missing-target",
					modelPolicy: "strict",
				},
				modelOverride: ["@cheap"],
				settings: cheapSettings(),
				parentActiveModelPattern: "parent/expensive",
				modelRegistry: fakeModelRegistry([PARENT, CHEAP]),
			}),
		);
		expect(spy).not.toHaveBeenCalled();
		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("declares prewalk target");
	});

	it("S6: arms prewalk for a strict agent whose target is usable (G5 refuses a usable target, or prewalk stopped arming)", async () => {
		const { result, forwarded } = await spawnWith({
			agent: { ...taskAgent, name: AGENT_NAME, model: ["@main"], prewalk: "@cheap", modelPolicy: "strict" },
			modelOverride: ["@main"],
			settings: Settings.isolated({ modelRoles: { main: "parent/expensive", cheap: "cheap/worker" } }),
			parentActiveModelPattern: "parent/expensive",
			modelRegistry: fakeModelRegistry([PARENT, CHEAP]),
		});
		expect(result.exitCode).toBe(0);
		expect(forwarded?.prewalk?.target).toMatchObject({ id: "worker", provider: "cheap" });
	});

	it("S7: a strict agent never inherits the default fallback chain (Leak 4: default chain inheritance)", async () => {
		const { chains } = await spawnChild("strict-chain", {
			agent: worker("strict", ["@cheap"]),
			modelOverride: ["@cheap"],
			settings: Settings.isolated({
				modelRoles: { cheap: "cheap/worker" },
				"retry.fallbackChains": { default: ["parent/expensive"] },
			}),
		});
		const chain = chains?.["subagent:strict-chain"];
		expect(chain === undefined || chain.length === 0).toBeTrue();
		expect(chain ?? []).not.toContain("parent/expensive");
	});

	it("S8: a non-strict agent still inherits the default chain (S7 passed only because the harness installs no chain)", async () => {
		const { chains } = await spawnChild("default-chain", {
			agent: worker(undefined, ["@cheap"]),
			modelOverride: ["@cheap"],
			settings: Settings.isolated({
				modelRoles: { cheap: "cheap/worker" },
				"retry.fallbackChains": { default: ["parent/expensive"] },
			}),
		});
		expect(chains?.["subagent:default-chain"]).toEqual(["parent/expensive"]);
	});

	it("S9: a strict agent keeps its role's own fallback chain (G4 strips the agent's declared chain)", async () => {
		const { chains } = await spawnChild("own-chain", {
			agent: worker("strict", ["@cheap"]),
			modelOverride: ["@cheap"],
			settings: Settings.isolated({
				modelRoles: { cheap: "cheap/worker" },
				"retry.fallbackChains": { cheap: ["cheap/backup"], default: ["parent/expensive"] },
			}),
		});
		expect(chains?.["subagent:own-chain"]).toEqual(["cheap/backup"]);
	});
});

describe("parseAgentFields model-policy", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** The frontmatter parser camelCases `model-policy`, so tests pass the camelCase key. */
	const parse = (fields: Record<string, unknown>) =>
		parseAgentFields({ name: "agent", description: "desc", ...fields });

	it("F1: reads the camelCased modelPolicy key (the frontmatter key is dropped)", () => {
		expect(parse({ modelPolicy: "strict" })?.modelPolicy).toBe("strict");
	});

	it("F2: a mistyped policy value warns and stays strict (a typo silently disables the guard)", () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		expect(parse({ modelPolicy: "strick" })?.modelPolicy).toBe("strict");
		expect(warn).toHaveBeenCalled();
	});

	it("F3: absent policy is undefined and explicit `default` is `default` (absent and explicit-default differ)", () => {
		expect(parse({})?.modelPolicy).toBeUndefined();
		expect(parse({ modelPolicy: "default" })?.modelPolicy).toBe("default");
	});

	it("F4: `true` means strict and `false` means default (a natural opt-in spelling is silently dropped)", () => {
		expect(parse({ modelPolicy: true })?.modelPolicy).toBe("strict");
		expect(parse({ modelPolicy: false })?.modelPolicy).toBe("default");
	});

	it("F5: a malformed guard value warns and stays strict (a malformed value silently disables the guard)", () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		expect(parse({ modelPolicy: 5 })?.modelPolicy).toBe("strict");
		expect(warn).toHaveBeenCalled();
	});
});
