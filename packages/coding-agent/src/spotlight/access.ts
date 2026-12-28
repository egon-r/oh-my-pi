/**
 * Who may call Spotlight, in one place: the auxiliary-model policy gate, clients built on it, and what is known of a
 * session's access without the network. Shaping, `find`, compaction, and `omp spot` all go through these.
 */
import { stencilCloudUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { getAgentDbPath } from "@oh-my-pi/pi-utils";
import { cfgNoSpotlight, cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import type { JudgmentUsage } from "../judgment";
import type { AuthStorage } from "../session/auth-storage";
import { peekStencilAuth, type StencilCredential } from "../stencil/credential";
import { RerankRanker, rerankRoleModel } from "./rerank-ranker";
import { clearSpotlightDenial, SpotlightClient, spotlightAccess } from "./client";
import { createModelRanker, spotlightModelRole } from "./model-ranker";
import { cfgSpotlightExperimentEnabled, cfgSpotlightModel, cfgSpotlightTimeoutMs, cfgSpotlightUrl } from "./settings";
import type { RankingClient } from "./types";

/**
 * Whether settings permit Spotlight requests to `url`. Nothing calls Spotlight unless `spotlight.experiment.enabled`;
 * `models.noSpotlight` / `models.offline` forbid it too, except to the default endpoint for a session whose model
 * Stencil itself serves (`sessionProvider` is `stencil`).
 */
export function spotlightAllowed(
	settings: Settings,
	sessionProvider?: string,
	url = cfgSpotlightUrl.get(settings),
): boolean {
	return (
		cfgSpotlightExperimentEnabled.get(settings) &&
		((!cfgNoSpotlight.get(settings) && !cfgOffline.get(settings)) ||
			(url === stencilCloudUrl("/v1/spotlight") && sessionProvider === "stencil"))
	);
}

/** Options for {@link createSpotlightClient}. */
export interface CreateSpotlightClientOptions {
	/** Provider of the session's model, read per request; omitted outside a session. */
	sessionProvider?: () => string | undefined;
	/** The agent session id, read per request; omitted outside a session. */
	sessionId?: () => string | undefined;
	/**
	 * The model registry, needed to rank through the `spotlight` model role; omitted, the role cannot resolve and
	 * ranking goes to Stencil Cloud (or reports `no_credential` without a login).
	 */
	registry?: ModelRegistry;
	/** Labels each model role ranking in the session's usage ledger. */
	onUsage?: (usage: JudgmentUsage) => void;
	/** Defaults to a {@link StencilCredential} on the stored stencil.so login. */
	credential?: StencilCredential;
	/** Defaults to `spotlight.timeoutMs`. */
	timeoutMs?: number;
}

/**
 * A {@link SpotlightClient} on `settings`' endpoint and model, gated per request by {@link spotlightAllowed}, sharing
 * access verdicts with every omp process through agent.db.
 */
export function createSpotlightClient(settings: Settings, options: CreateSpotlightClientOptions = {}): RankingClient {
	const url = cfgSpotlightUrl.get(settings);
	const storage = settings.getStorage();
	const role = spotlightModelRole(settings);
	const rerankModel = role ? rerankRoleModel(role) : undefined;
	if (rerankModel) {
		return new RerankRanker({
			model: rerankModel,
			allowRequest: () => spotlightAllowed(settings, options.sessionProvider?.(), url),
			timeoutMs: options.timeoutMs ?? cfgSpotlightTimeoutMs.get(settings),
		});
	}
	if (role && options.registry) {
		return createModelRanker({
			settings,
			registry: options.registry,
			sessionId: options.sessionId?.(),
			onUsage: options.onUsage,
			allowRequest: () => spotlightAllowed(settings, options.sessionProvider?.(), url),
			timeoutMs: options.timeoutMs ?? cfgSpotlightTimeoutMs.get(settings),
		});
	}
	return new SpotlightClient({
		url,
		model: cfgSpotlightModel.get(settings),
		timeoutMs: options.timeoutMs ?? cfgSpotlightTimeoutMs.get(settings),
		credential: options.credential,
		allowRequest: () => spotlightAllowed(settings, options.sessionProvider?.(), url),
		sessionId: options.sessionId,
		storage,
		...(storage && { probeLockPath: `${getAgentDbPath(settings.getAgentDir())}.spotlight-access` }),
	});
}

/** Forgets a cached refusal of the session's account: the user asked for Spotlight by name and may have access since. */
export function forgetSpotlightDenial(settings: Settings, authStorage: AuthStorage): void {
	const auth = peekStencilAuth(authStorage);
	if (auth.status !== "present" || !auth.token) return;
	clearSpotlightDenial(cfgSpotlightUrl.get(settings), auth.token, settings.getStorage());
}

/** What is known, without the network, of whether Spotlight serves a session; see {@link spotlightSessionAccess}. */
export type SpotlightSessionAccess = "granted" | "unknown" | "unavailable";

/**
 * What is known, without hitting the network, of whether Spotlight serves this session:
 * - `unavailable`: {@link spotlightAllowed} forbids it, no Stencil credential exists (`STENCIL_API_KEY`,
 *   `authStorage`, or Tern), or Cloud refused the account (403 `waitlisted`/`forbidden`, or a 402).
 * - `granted`: permitted, and the account's verdict ({@link spotlightAccess}, shared through agent.db) grants it.
 * - `unknown`: permitted and credentialed, but no verdict for the account stands.
 */
export function spotlightSessionAccess(
	settings: Settings,
	authStorage?: AuthStorage,
	sessionProvider?: string,
	env: Record<string, string | undefined> = process.env,
): SpotlightSessionAccess {
	const url = cfgSpotlightUrl.get(settings);
	if (!spotlightAllowed(settings, sessionProvider, url)) return "unavailable";
	if (spotlightModelRole(settings)) return "granted";
	const auth = peekStencilAuth(authStorage, env);
	if (auth.status === "missing") return "unavailable";
	if (auth.status === "unknown" || !auth.token) return "unknown";
	const access = spotlightAccess(url, auth.token, settings.getStorage());
	return access === "denied" ? "unavailable" : access;
}
