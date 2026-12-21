import { describe, expect, test } from "bun:test";
import type { JudgmentRequest, JudgmentResult, Model, ScoreAnswer } from "@oh-my-pi/pi-ai";
import { SpotlightError, type SpotlightRequest } from "../../src/spotlight/client";
import {
	batchBounds,
	ModelRanker,
	type RankingJudge,
	RANK_BATCH_CHARS,
	RANK_BATCH_ITEMS,
} from "../../src/spotlight/model-ranker";

/** A judgment chain stub that answers every score question from `scoreQueue` (one array per request). */
function stubJudge(scoreQueue: number[][]): RankingJudge & { requests: JudgmentRequest[] } {
	const requests: JudgmentRequest[] = [];
	let served = 0;
	return {
		requests,
		primaryModel: () => ({ provider: "local", id: "stub" }) as unknown as Model,
		judge: async (request: JudgmentRequest) => {
			requests.push(request);
			const scores = scoreQueue[served++];
			if (!scores) throw new Error("stub judge ran dry");
			const answers: Record<string, ScoreAnswer> = {};
			for (const key of Object.keys(request.questions)) {
				answers[key] = {
					type: "score",
					score: scores[Number(key.slice(1))] ?? 0,
					probabilities: { "0": 1 },
					confidence: 1,
				};
			}
			return judgment(answers);
		},
	};
}

/** A `JudgmentResult` carrying `answers` over a zero-cost usage record. */
function judgment(answers: Record<string, ScoreAnswer>): JudgmentResult {
	return {
		api: "openai-completions",
		provider: "local",
		model: "stub",
		answers,
		usage: {
			input: 100,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 110,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

/** The items a stub request carried, in batch-local key order. */
function itemsOf(request: JudgmentRequest): string[] {
	const state = request.state as { items: Record<string, string> };
	return Object.keys(state.items)
		.sort()
		.map(key => state.items[key]!);
}

function makeRequest(
	items: readonly string[],
	questions: Record<string, string> = { line: "probe" },
): SpotlightRequest {
	return { state: { task: "task", intent: "intent" }, source: "bash cmd", items, questions, thinking: "low" };
}

describe("ModelRanker", () => {
	test("scores every item in order, rescaled from levels to [0, 1]", async () => {
		const judge = stubJudge([[0, 2, 1]]);
		const ranker = new ModelRanker({ judge, selector: "local-judge/qwen3.5:9b:off" });
		const reply = await ranker.rank(makeRequest(["alpha", "beta", "gamma"]));
		expect(reply.scores.line).toEqual([0, 1, 0.5]);
		expect(judge.requests).toHaveLength(1);
		expect(reply.inputTokens).toBe(100);
		expect(ranker.model).toBe("local/stub");
		expect(ranker.url).toBe("model:local-judge/qwen3.5:9b:off");
	});

	test("answers each question from its own request", async () => {
		const judge = stubJudge([
			[2, 0],
			[1, 1],
		]);
		const reply = await new ModelRanker({ judge, selector: "s" }).rank(
			makeRequest(["a", "b"], { line: "probe", grep: "other probe" }),
		);
		expect(reply.scores.line).toEqual([1, 0]);
		expect(reply.scores.grep).toEqual([0.5, 0.5]);
		expect(judge.requests).toHaveLength(2);
	});

	test("splits long item lists into ordered batches", async () => {
		const items = Array.from({ length: RANK_BATCH_ITEMS + 20 }, (_, i) => `item-${i}`);
		const batches = Math.ceil(items.length / RANK_BATCH_ITEMS);
		const queue = Array.from({ length: batches }, (_, b) =>
			Array.from({ length: Math.min(RANK_BATCH_ITEMS, items.length - b * RANK_BATCH_ITEMS) }, () => 1),
		);
		const judge = stubJudge(queue);
		const reply = await new ModelRanker({ judge, selector: "s" }).rank(makeRequest(items));
		expect(judge.requests).toHaveLength(batches);
		expect(reply.scores.line).toEqual(items.map(() => 0.5));
		// Batches partition the items in order.
		const seen: string[] = [];
		for (const request of judge.requests) seen.push(...itemsOf(request));
		expect(seen).toEqual(items);
	});

	test("an unscored item fails the ranking as bad_reply", async () => {
		const judge: RankingJudge = {
			primaryModel: () => ({ provider: "local", id: "stub" }) as unknown as Model,
			judge: async (request: JudgmentRequest) => {
				const keys = Object.keys(request.questions);
				const answers: Record<string, ScoreAnswer> = {};
				for (const key of keys.slice(0, -1)) {
					answers[key] = { type: "score", score: 1, probabilities: { "0": 1 }, confidence: 1 };
				}
				return judgment(answers);
			},
		};
		const error = await new ModelRanker({ judge, selector: "s" })
			.rank(makeRequest(["only"], { line: "p", other: "q" }))
			.then(
				() => null,
				err => err,
			);
		expect(error).toBeInstanceOf(SpotlightError);
		expect((error as SpotlightError).code).toBe("bad_reply");
	});

	test("a role that resolves no model reports no_credential", async () => {
		const ghost = new ModelRanker({
			judge: { primaryModel: () => undefined, judge: async () => judgment({}) },
			selector: "unset-role",
		});
		const error = await ghost.rank(makeRequest(["x"])).then(
			() => null,
			err => err,
		);
		expect(error).toBeInstanceOf(SpotlightError);
		expect((error as SpotlightError).code).toBe("no_credential");
	});

	test("a disabled policy gate refuses before any request", async () => {
		const judge = stubJudge([[1]]);
		const blocked = new ModelRanker({ judge, selector: "s", allowRequest: () => false });
		const error = await blocked.rank(makeRequest(["x"])).then(
			() => null,
			err => err,
		);
		expect(error).toBeInstanceOf(SpotlightError);
		expect((error as SpotlightError).code).toBe("policy");
		expect(judge.requests).toHaveLength(0);
	});

	test("batchBounds caps items per batch and lets one oversized item go alone", () => {
		const big = "x".repeat(RANK_BATCH_CHARS + 1);
		const bounds = batchBounds([big, "a", "b", big, "c"]);
		expect(bounds).toEqual([
			[0, 1],
			[1, 3],
			[3, 4],
			[4, 5],
		]);
		const exact = batchBounds(Array.from({ length: RANK_BATCH_ITEMS }, (_, i) => String(i)));
		expect(exact).toEqual([[0, RANK_BATCH_ITEMS]]);
	});
});
