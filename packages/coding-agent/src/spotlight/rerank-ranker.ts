/**
 * Spotlight ranking through a local Qwen3-Reranker cross-encoder served by {@link ensureRerankServer}: each
 * question is one `/v1/rerank` query per item batch, and the reply's `relevance_score`s are already in [0, 1],
 * so they go through unchanged. Selected by {@link createSpotlightClient} through a `rerank:<model>` value in
 * the `spotlight` role.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { SpotlightError, type SpotlightReply, type SpotlightRequest } from "./client";
import { batchBounds, runPool } from "./model-ranker";
import { RERANKER_MODEL_NAME, ensureRerankServer, type RerankServerHandle } from "./rerank-server";
import type { RankingClient } from "./types";

/** Canonical prefix of a `spotlight` role value that selects the local reranker. */
export const RERANK_ROLE_PREFIX = "rerank:";

/**
 * The model a role value selects from the local reranker, or undefined when the value is not a rerank one:
 * `rerank:qwen3-reranker-0.6b` selects {@link RERANKER_MODEL_NAME} under the default port.
 */
export function rerankRoleModel(role: string): string | undefined {
	const value = role.trim();
	if (!value.startsWith(RERANK_ROLE_PREFIX)) return undefined;
	return value.slice(RERANK_ROLE_PREFIX.length).trim() || undefined;
}

export interface RerankRankerOptions {
	/** The model name requests carry; defaults to {@link RERANKER_MODEL_NAME}. */
	model?: string;
	/** The auxiliary-model policy gate; omitted allows every request. */
	allowRequest?: () => boolean;
	/** Default budget of one ranking; omitted ranks under 60 s. */
	timeoutMs?: number;
	/** Where the reranking server comes from; defaults to the managed {@link ensureRerankServer}. */
	ensureServer?: () => Promise<RerankServerHandle>;
}

/** Items of one `/v1/rerank` request in flight for one ranking. */
const CONCURRENCY = 4;

/** One reply item of llama-server's Cohere-style `/v1/rerank`. */
interface RerankWireItem {
	index: number;
	relevance_score: number;
}

/** llama-server's `/v1/rerank` reply, in the shape probed live on the pinned build. */
interface RerankWireReply {
	usage?: { prompt_tokens?: unknown; total_tokens?: unknown };
	results?: RerankWireItem[];
}

export class RerankRanker implements RankingClient {
	readonly url: string;
	readonly model: string;
	readonly #allowRequest: () => boolean;
	readonly #defaultTimeoutMs: number;
	readonly #ensureServer: () => Promise<RerankServerHandle>;

	constructor(options: RerankRankerOptions) {
		this.model = options.model ?? RERANKER_MODEL_NAME;
		this.url = `${RERANK_ROLE_PREFIX}${this.model}`;
		this.#allowRequest = options.allowRequest ?? (() => true);
		this.#defaultTimeoutMs = options.timeoutMs ?? 60_000;
		this.#ensureServer = options.ensureServer ?? ensureRerankServer;
	}

	/** The ranker owns no server: the managed one shuts down by itself. Kept because callers close a ranker they did not build. */
	close(): void {}

	/** The server is probed by the first ranking, not here; nothing to know up front. */
	async probeAccess(): Promise<void> {}

	async rank(request: SpotlightRequest, signal?: AbortSignal, timeoutMs?: number): Promise<SpotlightReply> {
		if (!this.#allowRequest()) throw new SpotlightError("spotlight: disabled by model policy", 0, "policy");
		const budget = timeoutMs ?? this.#defaultTimeoutMs;
		const started = performance.now();
		const deadline = AbortSignal.timeout(budget);
		const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
		let scores: Record<string, number[]>;
		let inputTokens: number;
		try {
			try {
				({ scores, inputTokens } = await this.#rankPass(request, requestSignal));
			} catch (error) {
				// A transport failure is the server vanishing under the ranking (its owner exited, an idle timer
				// fired) or losing a free-VRAM race at start: one re-ensure and a fresh pass keeps the ranking off
				// the no-score fallback, and the 0.6 B model reloads in about a second.
				if (requestSignal.aborted || !isTransportFailure(error)) throw error;
				({ scores, inputTokens } = await this.#rankPass(request, requestSignal));
			}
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
			costUsd: 0,
			ms: Math.round(performance.now() - started),
			requestId: null,
		};
	}

	/**
	 * One pass over the request: ensure the server, then every batch of every question, into fresh scores. A pass
	 * that fails midway is discarded whole; {@link RerankRanker.rank} decides whether another one runs.
	 */
	async #rankPass(
		request: SpotlightRequest,
		requestSignal: AbortSignal,
	): Promise<Pick<SpotlightReply, "scores" | "inputTokens">> {
		const batches = batchBounds(request.items);
		const scores: Record<string, number[]> = {};
		const jobs: { question: string; batch: number }[] = [];
		for (const question of Object.keys(request.questions)) {
			scores[question] = Array.from<number>({ length: request.items.length }).fill(0);
			for (let batch = 0; batch < batches.length; batch++) jobs.push({ question, batch });
		}
		// Deliberately outside `requestSignal`: a timed-out ranking must still leave the server warming for the next.
		const handle = await this.#ensureServer();
		requestSignal.throwIfAborted();
		let inputTokens = 0;
		await runPool(jobs, CONCURRENCY, async ({ question, batch }) => {
			requestSignal.throwIfAborted();
			handle.noteUsage();
			const [from, to] = batches[batch]!;
			const documents = request.items.slice(from, to);
			const reply = await rerank(handle, request.questions[question]!, documents, requestSignal);
			for (const { index, relevance_score } of reply.results) {
				if (!Number.isInteger(index) || index < 0 || index >= to - from || !Number.isFinite(relevance_score)) {
					throw new SpotlightError(
						`spotlight: rerank answer for item ${index} of ${question} is not a score`,
						0,
						"bad_reply",
					);
				}
				scores[question]![from + index] = relevance_score;
			}
			if (reply.results.length !== to - from) {
				throw new SpotlightError(
					`spotlight: rerank left ${to - from - reply.results.length} items of ${question} unscored`,
					0,
					"bad_reply",
				);
			}
			inputTokens += reply.tokens;
		});
		return { scores, inputTokens };
	}
}

/**
 * Whether a failed pass is worth a second: the server's own transport, in either shape it fails in (`rerank`'s
 * `SpotlightError`, or the starter's raw error, which carries the same code). An install fault has no such code.
 */
function isTransportFailure(error: unknown): boolean {
	if (error instanceof SpotlightError) return error.code === "transport";
	return error instanceof Error && "code" in error && error.code === "transport";
}

/** One `/v1/rerank` call: `documents` scored against `query`, every item covered exactly once. */
async function rerank(
	handle: RerankServerHandle,
	query: string,
	documents: readonly string[],
	signal: AbortSignal,
): Promise<{ results: RerankWireItem[]; tokens: number }> {
	let response: Response;
	try {
		response = await fetch(`${handle.baseUrl}/v1/rerank`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: handle.model, query, documents, top_n: documents.length }),
			signal,
		});
	} catch (error) {
		if (signal?.aborted) throw error;
		handle.markDead();
		logger.debug("spotlight: rerank request failed", { url: handle.baseUrl, error: String(error) });
		throw new SpotlightError(`spotlight: rerank request failed: ${String(error)}`, 0, "transport");
	}
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		let detail = "";
		let code: string | null = null;
		try {
			const parsed = JSON.parse(body) as { error?: { message?: unknown; type?: unknown; code?: unknown } };
			detail = typeof parsed.error?.message === "string" ? `: ${parsed.error.message}` : "";
			code =
				typeof parsed.error?.type === "string"
					? parsed.error.type
					: typeof parsed.error?.code === "string"
						? parsed.error.code
						: null;
		} catch {
			// Non-JSON failure body: the status line carries the diagnosis.
		}
		throw new SpotlightError(`spotlight: rerank server answered ${response.status}${detail}`, response.status, code);
	}
	let wire: RerankWireReply;
	try {
		wire = (await response.json()) as RerankWireReply;
	} catch (error) {
		throw new SpotlightError(`spotlight: rerank reply is not JSON: ${String(error)}`, 0, "bad_reply");
	}
	const results = Array.isArray(wire.results) ? wire.results : [];
	const tokens =
		typeof wire.usage?.prompt_tokens === "number"
			? wire.usage.prompt_tokens
			: typeof wire.usage?.total_tokens === "number"
				? wire.usage.total_tokens
				: 0;
	return { results, tokens };
}
