import type { MemoryRetainDetails } from "./details/memory";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { formatCount, prompt } from "@oh-my-pi/pi-utils";
import retainDescription from "../prompts/tools/retain.md" with { type: "text" };
import type { ToolSession } from ".";
import { isGlobalMemoryScopeAvailable } from "../memory-backend/global-scope";
import { cfgMemoryBackend } from "../memory-backend/settings";
import { hasRecallBackend, rememberToolFact, requireHindsight, requireMnemopi } from "./memory-tool-support";

const retainItem = {
	content: type("string").describe("information to remember"),
	"context?": type("string").describe("source context"),
};

const memoryRetainSchemaBase = type({
	items: type(retainItem).array().atLeastLength(1).describe("memories to retain"),
});

/** Offered only where every project recalls a global item; see {@link isGlobalMemoryScopeAvailable}. */
const memoryRetainSchemaWithScope = type({
	items: type({
		...retainItem,
		"scope?": type("'project' | 'global'").describe(
			"storage scope; defaults to project, global is for durable cross-project knowledge",
		),
	})
		.array()
		.atLeastLength(1)
		.describe("memories to retain"),
});

const memoryRetainSchemaHindsight = type({
	items: type({
		content: type("string").describe("information to remember"),
		"context?": type("string").describe("source context; not a tag or memory scope"),
		"tags?": type("string")
			.matching(/\S/)
			.array()
			.atLeastLength(1)
			.describe("nonempty scope tags; replaces session default tags when provided"),
	})
		.array()
		.atLeastLength(1)
		.describe("memories to retain"),
});

/** Hindsight backend with global scope available: per-item tags plus the optional global write path. */
const memoryRetainSchemaHindsightWithScope = type({
	items: type({
		content: type("string").describe("information to remember"),
		"context?": type("string").describe("source context; not a tag or memory scope"),
		"scope?": type("'project' | 'global'").describe(
			"storage scope; defaults to project, global is for durable cross-project knowledge",
		),
		"tags?": type("string")
			.matching(/\S/)
			.array()
			.atLeastLength(1)
			.describe("nonempty scope tags; replaces session default tags when provided"),
	})
		.array()
		.atLeastLength(1)
		.describe("memories to retain"),
});

type MemoryRetainSchema =
	| typeof memoryRetainSchemaBase
	| typeof memoryRetainSchemaWithScope
	| typeof memoryRetainSchemaHindsight
	| typeof memoryRetainSchemaHindsightWithScope;

export type MemoryRetainParams = {
	items: ((typeof memoryRetainSchemaWithScope.infer.items)[number] & { tags?: string[] })[];
};
export class MemoryRetainTool implements AgentTool<MemoryRetainSchema, MemoryRetainDetails> {
	readonly name = "retain";
	/** A global item reaches every project's recall, so it needs the same approval as a file write. */
	readonly approval = (args: unknown) =>
		(args as Partial<MemoryRetainParams>).items?.some(item => item.scope === "global") ? "write" : "read";
	readonly label = "Retain";
	get description(): string {
		return prompt.render(retainDescription, {
			globalScope: isGlobalMemoryScopeAvailable(this.session),
			hindsight: cfgMemoryBackend.get(this.session.settings) === "hindsight",
		});
	}
	get parameters(): MemoryRetainSchema {
		if (cfgMemoryBackend.get(this.session.settings) === "hindsight") {
			return isGlobalMemoryScopeAvailable(this.session)
				? memoryRetainSchemaHindsightWithScope
				: memoryRetainSchemaHindsight;
		}
		return isGlobalMemoryScopeAvailable(this.session) ? memoryRetainSchemaWithScope : memoryRetainSchemaBase;
	}
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Store important facts in long-term memory";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): MemoryRetainTool | null {
		return hasRecallBackend(session) ? new MemoryRetainTool(session) : null;
	}

	async execute(toolCallId: string, params: MemoryRetainParams): Promise<AgentToolResult<MemoryRetainDetails>> {
		const { items } = params;
		const count = items.length;
		const anyGlobal = items.some(item => item.scope === "global");
		if (cfgMemoryBackend.get(this.session.settings) === "mnemopi") {
			const state = requireMnemopi(this.session);
			// Resolve the global bank first, so an unsupported scoping mode rejects the batch before any item is stored.
			const globalTarget = anyGlobal ? state.getGlobalRetainTarget() : undefined;
			// A failed write stored nothing. Stop there and say why, and what the batch kept, so the caller retries
			// only what failed instead of trusting a success count.
			const storedIds: string[] = [];
			for (const [index, item] of items.entries()) {
				try {
					const target = item.scope === "global" ? globalTarget : undefined;
					const fact = { tool: "retain", importance: 0.75, context: item.context } as const;
					storedIds.push(await rememberToolFact(state, item.content, fact, target));
				} catch (error) {
					const reason = error instanceof Error ? error.message : String(error);
					const kept =
						storedIds.length === 0
							? "Nothing was stored."
							: `Stored before the failure and kept: ${storedIds.map((id, i) => `item ${i + 1} (id ${id})`).join(", ")}.`;
					const untried = index + 1 < count ? " Later items were not attempted." : "";
					throw new Error(`Mnemopi did not store item ${index + 1} of ${count}: ${reason}. ${kept}${untried}`, {
						cause: error,
					});
				}
			}
			return { content: [{ type: "text", text: `${formatCount("memory", count)} stored.` }], details: { count } };
		}

		const state = requireHindsight(this.session);
		// Check before queueing anything, so a disabled or unsupported global scope rejects the whole batch.
		if (anyGlobal) state.assertGlobalRetainAvailable();
		// Validate the whole batch before queueing: a later invalid item must not
		// leave earlier facts queued (or trigger the queue's threshold flush).
		for (const item of items) {
			if (
				item.tags !== undefined &&
				(!Array.isArray(item.tags) ||
					item.tags.length === 0 ||
					item.tags.some(tag => typeof tag !== "string" || tag.trim().length === 0))
			) {
				throw new Error("Hindsight retain tags must be a nonempty array of nonblank strings.");
			}
		}

		// Acknowledge only once the whole call is on disk; delivery happens on a later flush.
		await state.enqueueRetain(toolCallId, items);
		return { content: [{ type: "text", text: `${formatCount("memory", count)} queued.` }], details: { count } };
	}
}
