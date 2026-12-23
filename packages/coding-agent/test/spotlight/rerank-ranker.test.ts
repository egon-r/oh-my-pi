import { afterEach, describe, expect, spyOn, test, vi } from "bun:test";
import { SpotlightError, type SpotlightRequest } from "../../src/spotlight/client";
import { rerankRoleModel, RerankRanker } from "../../src/spotlight/rerank-ranker";
import { RANK_BATCH_ITEMS } from "../../src/spotlight/model-ranker";
import type { RerankServerHandle } from "../../src/spotlight/rerank-server";

/** A healthy server handle that records noteUsage and markDead calls. */
function stubHandle(noteUsageCalls: number[] = [], markDeadCalls: number[] = []): RerankServerHandle {
	return {
		baseUrl: "http://127.0.0.1:8128",
		model: "qwen3-reranker-0.6b",
		noteUsage: () => {
			noteUsageCalls.push(1);
		},
		markDead: () => {
			markDeadCalls.push(1);
		},
	};
}

interface CapturedRequest {
	url: string;
	body: { model: string; query: string; documents: string[]; top_n: number };
}

type FetchCall = { url: string; body: CapturedRequest["body"] };

/** Intercepts every fetch and answers `/v1/rerank` from `replies` (one per call, the last repeats). */
function stubFetch(
	replies: Array<{ status: number; body: unknown }>,
	calls: FetchCall[] = [],
	throws?: (request: FetchCall) => unknown,
): void {
	spyOn(globalThis, "fetch").mockImplementation((async (input: Request | string | URL, init?: RequestInit) => {
		const request: FetchCall = {
			url: String(input),
			body: init?.body ? (JSON.parse(String(init.body)) as FetchCall["body"]) : ({} as FetchCall["body"]),
		};
		calls.push(request);
		if (throws) return throws(request) as never;
		const reply = replies[Math.min(calls.length - 1, replies.length - 1)]!;
		return new Response(JSON.stringify(reply.body), {
			status: reply.status,
			headers: { "content-type": "application/json" },
		});
	}) as typeof fetch);
}

/** The ranked reply of a llama-server `/v1/rerank` call: usage plus results sorted best-first. */
function wireReply(perCall: Array<Array<[number, number]>>, tokens = 500): Array<{ status: number; body: unknown }> {
	return perCall.map(scores => ({
		status: 200,
		body: {
			model: "qwen3-reranker-0.6b",
			object: "list",
			usage: { prompt_tokens: tokens, total_tokens: tokens },
			results: scores
				.map(([index, score]) => ({ index, relevance_score: score }))
				.sort((a, b) => b.relevance_score - a.relevance_score),
		},
	}));
}

function makeRequest(
	items: readonly string[],
	questions: Record<string, string> = { line: "probe" },
): SpotlightRequest {
	return { state: { task: "task", intent: "intent" }, source: "bash cmd", items, questions, thinking: "low" };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("rerankRoleModel", () => {
	test("parses rerank:<model> and rejects other role values", () => {
		expect(rerankRoleModel("rerank:qwen3-reranker-0.6b")).toBe("qwen3-reranker-0.6b");
		expect(rerankRoleModel("  rerank:qwen3-reranker-0.6b  ")).toBe("qwen3-reranker-0.6b");
		expect(rerankRoleModel("rerank:")).toBeUndefined();
		expect(rerankRoleModel("local-judge/qwen3.5:9b:off")).toBeUndefined();
	});
});

describe("RerankRanker", () => {
	test("posts one request per question and maps scores back by index", async () => {
		const calls: FetchCall[] = [];
		stubFetch(
			wireReply([
				[
					[0, 0.9],
					[1, 0.05],
					[2, 0.4],
				],
			]),
			calls,
		);
		const usageCalls: number[] = [];
		const ranker = new RerankRanker({ ensureServer: async () => stubHandle(usageCalls) });
		const reply = await ranker.rank(makeRequest(["alpha", "beta", "gamma"], { line: "Which lines matter?" }));
		expect(reply.scores.line).toEqual([0.9, 0.05, 0.4]);
		expect(calls).toHaveLength(1);
		expect(calls[0]!.url).toBe("http://127.0.0.1:8128/v1/rerank");
		expect(calls[0]!.body.model).toBe("qwen3-reranker-0.6b");
		expect(calls[0]!.body.query).toBe("Which lines matter?");
		expect(calls[0]!.body.documents).toEqual(["alpha", "beta", "gamma"]);
		expect(calls[0]!.body.top_n).toBe(3);
		expect(reply.inputTokens).toBe(500);
		expect(reply.costUsd).toBe(0);
		expect(reply.requestId).toBeNull();
		expect(usageCalls).toHaveLength(1);
		expect(ranker.url).toBe("rerank:qwen3-reranker-0.6b");
		expect(ranker.model).toBe("qwen3-reranker-0.6b");
	});

	test("ranks multiple questions against the same items", async () => {
		const calls: FetchCall[] = [];
		stubFetch(
			wireReply([
				[
					[0, 0.8],
					[1, 0.1],
				],
				[
					[0, 0.2],
					[1, 0.7],
				],
			]),
			calls,
		);
		const reply = await new RerankRanker({ ensureServer: async () => stubHandle() }).rank(
			makeRequest(["a", "b"], { line: "p", grep: "q" }),
		);
		expect(reply.scores.line).toEqual([0.8, 0.1]);
		expect(reply.scores.grep).toEqual([0.2, 0.7]);
		expect(calls).toHaveLength(2);
		expect(calls[0]!.body.query).toBe("p");
		expect(calls[1]!.body.query).toBe("q");
	});

	test("batches oversized item lists and stitches the scores back together", async () => {
		const items = Array.from({ length: RANK_BATCH_ITEMS + 20 }, (_, i) => `item-${i}`);
		const calls: FetchCall[] = [];
		stubFetch(
			wireReply([
				Array.from({ length: RANK_BATCH_ITEMS }, (_, i) => [i, 0.5] as [number, number]),
				Array.from({ length: 20 }, (_, i) => [i, 1] as [number, number]),
			]),
			calls,
		);
		const reply = await new RerankRanker({ ensureServer: async () => stubHandle() }).rank(makeRequest(items));
		expect(calls).toHaveLength(2);
		expect(calls[0]!.body.documents).toEqual(items.slice(0, RANK_BATCH_ITEMS));
		expect(calls[1]!.body.documents).toEqual(items.slice(RANK_BATCH_ITEMS));
		expect(reply.scores.line).toEqual([
			...Array.from({ length: RANK_BATCH_ITEMS }, () => 0.5),
			...Array.from({ length: 20 }, () => 1),
		]);
	});

	test("a short reply fails the ranking as bad_reply", async () => {
		stubFetch(wireReply([[[0, 0.9]]]));
		const error = await new RerankRanker({ ensureServer: async () => stubHandle() })
			.rank(makeRequest(["a", "b"]))
			.then(
				() => null,
				err => err,
			);
		expect(error).toBeInstanceOf(SpotlightError);
		expect((error as SpotlightError).code).toBe("bad_reply");
	});

	test("a non-finite score fails the ranking as bad_reply", async () => {
		stubFetch(
			wireReply([
				[
					[0, Number.NaN],
					[1, 0.5],
				],
			]),
		);
		const error = await new RerankRanker({ ensureServer: async () => stubHandle() })
			.rank(makeRequest(["a", "b"]))
			.then(
				() => null,
				err => err,
			);
		expect(error).toBeInstanceOf(SpotlightError);
		expect((error as SpotlightError).code).toBe("bad_reply");
	});

	test("an HTTP error passes status and the wire error code through", async () => {
		stubFetch([{ status: 500, body: { error: { type: "server_error", message: "boom" } } }]);
		const error = await new RerankRanker({ ensureServer: async () => stubHandle() }).rank(makeRequest(["a"])).then(
			() => null,
			err => err,
		);
		expect(error).toBeInstanceOf(SpotlightError);
		expect((error as SpotlightError).status).toBe(500);
		expect((error as SpotlightError).code).toBe("server_error");
		expect(String(error)).toContain("boom");
	});

	// The timeout path is the production deadline itself (AbortSignal.timeout), which fake timers cannot drive;
	// this exercises the real platform clock with a short budget.
	test("a request failure past the budget fails as timeout, one before it as transport", async () => {
		const ranker = new RerankRanker({ ensureServer: async () => stubHandle(), timeoutMs: 20 });
		stubFetch([], [], () => {
			const { promise, reject } = Promise.withResolvers<never>();
			setTimeout(() => reject(new DOMException("aborted", "AbortError")), 40);
			return promise;
		});
		const timeout = await ranker.rank(makeRequest(["a"])).then(
			() => null,
			err => err,
		);
		expect(timeout).toBeInstanceOf(SpotlightError);
		expect((timeout as SpotlightError).code).toBe("timeout");
		expect((timeout as SpotlightError).status).toBe(0);

		const immediate = new RerankRanker({ ensureServer: async () => stubHandle() });
		stubFetch([], [], () => new TypeError("fetch failed"));
		const transport = await immediate.rank(makeRequest(["a"])).then(
			() => null,
			err => err,
		);
		expect(transport).toBeInstanceOf(SpotlightError);
		expect((transport as SpotlightError).code).toBe("transport");
		expect((transport as SpotlightError).status).toBe(0);
	});

	test("a transport failure marks each failed pass's handle dead; an aborted request is not retried", async () => {
		const markDeadCalls: number[] = [];
		const ranker = new RerankRanker({ ensureServer: async () => stubHandle([], markDeadCalls) });

		stubFetch([], [], () => Promise.reject(new TypeError("fetch failed")));
		const transport = await ranker.rank(makeRequest(["a"])).then(
			() => null,
			err => err,
		);
		expect(transport).toBeInstanceOf(SpotlightError);
		expect((transport as SpotlightError).code).toBe("transport");
		expect((transport as SpotlightError).status).toBe(0);
		// Both passes fail the same way, so each marks its own handle dead.
		expect(markDeadCalls).toHaveLength(2);

		const controller = new AbortController();
		stubFetch([], [], () => {
			controller.abort();
			return Promise.reject(new DOMException("aborted", "AbortError"));
		});
		const aborted = await ranker.rank(makeRequest(["a"]), controller.signal).then(
			() => null,
			err => err,
		);
		expect(aborted).toBeInstanceOf(SpotlightError);
		expect((aborted as SpotlightError).code).toBe("transport");
		expect((aborted as SpotlightError).status).toBe(0);
		// The aborted pass is not retried and never marked dead.
		expect(markDeadCalls).toHaveLength(2);
	});

	test("a disabled policy gate refuses before any request", async () => {
		const calls: FetchCall[] = [];
		stubFetch(wireReply([[[0, 1]]]), calls);
		const error = await new RerankRanker({ ensureServer: async () => stubHandle(), allowRequest: () => false })
			.rank(makeRequest(["a"]))
			.then(
				() => null,
				err => err,
			);
		expect(error).toBeInstanceOf(SpotlightError);
		expect((error as SpotlightError).code).toBe("policy");
		expect(calls).toHaveLength(0);
	});

	test("a fault outside the server's transport fails the ranking as transport, without a retry", async () => {
		stubFetch([]);
		let ensures = 0;
		const error = await new RerankRanker({
			ensureServer: async () => {
				ensures++;
				// An install fault (digest, extraction): nothing a second start would change.
				throw new Error("spotlight: llama-server download digest does not match the pin");
			},
		})
			.rank(makeRequest(["a"]))
			.then(
				() => null,
				err => err,
			);
		expect(error).toBeInstanceOf(SpotlightError);
		expect((error as SpotlightError).code).toBe("transport");
		expect(ensures).toBe(1);
	});

	test("a start that loses the VRAM race once is retried and the ranking completes", async () => {
		const calls: FetchCall[] = [];
		stubFetch(wireReply([[[0, 1]]]), calls);
		let ensures = 0;
		const ranker = new RerankRanker({
			ensureServer: async () => {
				if (++ensures === 1) {
					throw Object.assign(new Error("spotlight: llama-server exited with 1"), {
						code: "transport",
						status: 0,
					});
				}
				return stubHandle();
			},
		});
		const ranked = await ranker.rank(makeRequest(["a"]));
		expect(ranked.scores.line).toEqual([1]);
		expect(ensures).toBe(2);
		expect(calls).toHaveLength(1);
	});

	test("a server that vanishes mid-ranking is re-ensured once and the ranking completes", async () => {
		const calls: FetchCall[] = [];
		const reply = wireReply([
			[
				[0, 0.9],
				[1, 0.1],
			],
		])[0]!;
		stubFetch([], calls, () =>
			calls.length === 1
				? Promise.reject(new TypeError("ECONNREFUSED: Unable to connect"))
				: Promise.resolve(new Response(JSON.stringify(reply.body), { status: 200 })),
		);
		const firstDead: number[] = [];
		const secondDead: number[] = [];
		let ensures = 0;
		const ranker = new RerankRanker({
			ensureServer: async () => (++ensures === 1 ? stubHandle([], firstDead) : stubHandle([], secondDead)),
		});
		const ranked = await ranker.rank(makeRequest(["a", "b"]));
		expect(ranked.scores.line).toEqual([0.9, 0.1]);
		expect(ranked.inputTokens).toBe(500);
		expect(ensures).toBe(2);
		expect(firstDead).toHaveLength(1);
		expect(secondDead).toHaveLength(0);
	});

	test("a second transport failure ends the ranking as transport, with no third pass", async () => {
		const calls: FetchCall[] = [];
		stubFetch([], calls, () => Promise.reject(new TypeError("ECONNREFUSED: Unable to connect")));
		let ensures = 0;
		const ranker = new RerankRanker({
			ensureServer: async () => {
				ensures++;
				return stubHandle();
			},
		});
		const error = await ranker.rank(makeRequest(["a"])).then(
			() => null,
			err => err,
		);
		expect(error).toBeInstanceOf(SpotlightError);
		expect((error as SpotlightError).code).toBe("transport");
		expect(ensures).toBe(2);
		expect(calls).toHaveLength(2);
	});
});
