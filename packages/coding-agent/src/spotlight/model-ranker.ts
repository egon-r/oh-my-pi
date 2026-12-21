/**
 * Spotlight ranking through the `spotlight` model role instead of Stencil Cloud: each item is scored by the
 * judgment chain (`resolveJudge`) as one score question, in batches, so shaping, `find`, compaction and `omp spot`
 * keep their call sites. Selected by {@link createSpotlightClient} when the role is assigned.
 */
import {
	type JudgmentRequest,
	type JudgmentResult,
	judgeQuestions,
	type JsonValue,
	type Model,
	renderQuestion,
} from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import { resolveJudge, type JudgmentUsage } from "../judgment";
import questionFile from "../prompts/judge/spotlight.json" with { type: "json" };
import { SpotlightError, type SpotlightReply, type SpotlightRequest } from "./client";
import type { RankingClient } from "./types";

/** The model role that ranks when assigned; `@judge` or a `provider/id:thinking` selector both work. */
export const SPOTLIGHT_ROLE = "spotlight";

const QUESTIONS = judgeQuestions(questionFile);
/** Score levels of {@link QUESTIONS.rank}; an answer's level index is scaled to [0, 1] by one less. */
const LEVEL_SPAN = QUESTIONS.rank.criteria.length - 1;

/** Items per judgment request. More items share the state's prompt tokens but lengthen each reply. */
export const RANK_BATCH_ITEMS = 40;
/** Characters of items per judgment request; the longest single item still goes alone. */
export const RANK_BATCH_CHARS = 12_000;
/** Judgment requests in flight for one ranking. */
const CONCURRENCY = 4;

/** What {@link ModelRanker} needs of a judgment chain; `ChainJudge` satisfies it. */
export interface RankingJudge {
	judge(request: JudgmentRequest, options?: { signal?: AbortSignal }): Promise<JudgmentResult>;
	/** Model of the role chain's first candidate; undefined when none resolves. */
	primaryModel(): Model | undefined;
}

/** The `spotlight` role's selector, when one is assigned. */
export function spotlightModelRole(settings: Settings): string | undefined {
	const selector = settings.getModelRole(SPOTLIGHT_ROLE)?.trim();
	return selector || undefined;
}

export interface ModelRankerOptions {
	settings: Settings;
	registry: ModelRegistry;
	sessionId?: string;
	/** Labels each billed attempt (`purpose` in the judgment ledger). */
	onUsage?: (usage: JudgmentUsage) => void;
	/** The auxiliary-model policy gate; omitted allows every request. */
	allowRequest?: () => boolean;
	/** Default budget of one ranking; omitted ranks under 60 s. */
	timeoutMs?: number;
}

/** A {@link ModelRanker} over the `spotlight` role chain resolved from `settings` and `registry`. */
export function createModelRanker(options: ModelRankerOptions): ModelRanker {
	const judge = resolveJudge({
		settings: options.settings,
		registry: options.registry,
		sessionId: options.sessionId,
		purpose: SPOTLIGHT_ROLE,
		role: SPOTLIGHT_ROLE,
		onUsage: options.onUsage,
	});
	return new ModelRanker({
		judge,
		selector: options.settings.getModelRole(SPOTLIGHT_ROLE) ?? SPOTLIGHT_ROLE,
		allowRequest: options.allowRequest,
		defaultTimeoutMs: options.timeoutMs,
	});
}

export class ModelRanker implements RankingClient {
	readonly url: string;
	readonly model: string;
	/** The judgment chain that scores; its candidates follow the role's fallbacks and rejections. */
	readonly judge: RankingJudge;
	readonly #allowRequest: () => boolean;
	readonly #defaultTimeoutMs: number;

	constructor(options: {
		/** The judgment chain that scores; its candidates follow the role's fallbacks and rejections. */
		judge: RankingJudge;
		/** The `spotlight` role's selector, as `url` reports it. */
		selector: string;
		/** The auxiliary-model policy gate; omitted allows every request. */
		allowRequest?: () => boolean;
		/** Default budget of one ranking; omitted ranks under 60 s. */
		defaultTimeoutMs?: number;
	}) {
		this.judge = options.judge;
		this.url = `model:${options.selector}`;
		const primary = options.judge.primaryModel();
		this.model = primary ? `${primary.provider}/${primary.id}` : options.selector;
		this.#allowRequest = options.allowRequest ?? (() => true);
		this.#defaultTimeoutMs = options.defaultTimeoutMs ?? 60_000;
	}

	/**
	 * The ranker owns no credential or store: the judgment chain releases what it opens per attempt. Kept because
	 * callers close a ranker they did not build.
	 */
	close(): void {}

	/** Logs when the role resolves no model; the first ranking then reports `no_credential`. */
	async probeAccess(): Promise<void> {
		if (this.#allowRequest() && !this.judge.primaryModel()) {
			logger.debug("spotlight model role resolves no model", { url: this.url });
		}
	}

	async rank(request: SpotlightRequest, signal?: AbortSignal, timeoutMs?: number): Promise<SpotlightReply> {
		if (!this.#allowRequest()) throw new SpotlightError("spotlight: disabled by model policy", 0, "policy");
		if (this.judge.primaryModel() === undefined) {
			throw new SpotlightError(`spotlight: model role ${this.url} resolves no model`, 0, "no_credential");
		}
		const budget = timeoutMs ?? this.#defaultTimeoutMs;
		const started = performance.now();
		const deadline = AbortSignal.timeout(budget);
		const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
		const { state, source } = request;
		const context: Record<string, JsonValue> = { source };
		for (const field of ["task", "said", "intent"] as const) {
			const value = state[field];
			if (value) context[field] = value;
		}
		if (state.commands?.length) context.commands = state.commands;
		const batches = batchBounds(request.items);
		const scores: Record<string, number[]> = {};
		let inputTokens = 0;
		let costUsd = 0;
		const jobs: { question: string; batch: number }[] = [];
		for (const question of Object.keys(request.questions)) {
			scores[question] = Array.from<number>({ length: request.items.length }).fill(0);
			for (let batch = 0; batch < batches.length; batch++) jobs.push({ question, batch });
		}
		try {
			await runPool(jobs, CONCURRENCY, async ({ question, batch }) => {
				requestSignal.throwIfAborted();
				const [from, to] = batches[batch]!;
				const items: Record<string, string> = {};
				const questions: Record<string, typeof QUESTIONS.rank> = {};
				for (let index = from; index < to; index++) {
					const key = itemKey(index - from);
					items[key] = request.items[index]!;
					questions[key] = renderQuestion(QUESTIONS.rank, { key });
				}
				const judged: JudgmentRequest = {
					state: { ...context, probe: request.questions[question], items },
					questions,
				};
				const result = await this.judge.judge(judged, { signal: requestSignal });
				const answers = result.answers as Record<string, { type: string; score?: number }>;
				for (let index = from; index < to; index++) {
					const answer = answers[itemKey(index - from)];
					if (!answer || answer.type !== "score" || typeof answer.score !== "number") {
						throw new SpotlightError(
							`spotlight: the model left item ${index} of ${question} unscored`,
							0,
							"bad_reply",
						);
					}
					scores[question]![index] = answer.score / LEVEL_SPAN;
				}
				inputTokens += result.usage.input;
				costUsd += result.usage.cost.total;
			});
		} catch (error) {
			if (error instanceof SpotlightError) throw error;
			const timedOut = deadline.aborted && !signal?.aborted;
			throw new SpotlightError(
				timedOut ? `spotlight: no answer within ${budget} ms` : `spotlight: ${String(error)}`,
				0,
				timedOut ? "timeout" : "transport",
			);
		}
		return {
			scores,
			inputTokens,
			costUsd,
			ms: Math.round(performance.now() - started),
			requestId: null,
		};
	}
}

/** Item key of the `i`th item of a batch, as the question and the state's `items` both name it. */
function itemKey(i: number): string {
	return `i${String(i).padStart(3, "0")}`;
}

/** `[from, to)` bounds of item batches, each within {@link RANK_BATCH_CHARS} unless one item exceeds it. */
export function batchBounds(items: readonly string[]): [number, number][] {
	const bounds: [number, number][] = [];
	let from = 0;
	let chars = 0;
	for (let index = 0; index < items.length; index++) {
		const length = items[index]!.length;
		if (index > from && (chars + length > RANK_BATCH_CHARS || index - from >= RANK_BATCH_ITEMS)) {
			bounds.push([from, index]);
			from = index;
			chars = 0;
		}
		chars += length;
	}
	if (from < items.length) bounds.push([from, items.length]);
	return bounds;
}

/** Runs `jobs` with at most `concurrency` in flight; the first failure aborts the rest and is rethrown. */
export async function runPool<T>(
	jobs: readonly T[],
	concurrency: number,
	run: (job: T) => Promise<void>,
): Promise<void> {
	const failure = Promise.withResolvers<never>();
	const settled = Promise.withResolvers<void>();
	let next = 0;
	let running = 0;
	const launch = (): void => {
		if (next >= jobs.length) {
			if (running === 0) settled.resolve();
			return;
		}
		const job = jobs[next++]!;
		running++;
		run(job)
			.catch(error => failure.reject(error))
			.finally(() => {
				running--;
				launch();
			});
	};
	for (let worker = 0; worker < concurrency; worker++) launch();
	await Promise.race([settled.promise, failure.promise]);
}
