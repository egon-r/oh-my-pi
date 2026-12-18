import { toNumber } from "@oh-my-pi/pi-catalog/utils";
import { ProviderHttpError } from "../error";
import type { UsageFetchContext, UsageFetchParams, UsageLimit, UsageProvider, UsageReport } from "../usage";
import { isRecord } from "../utils";

const DEFAULT_BASE_URL = "https://api.deepseek.com";
const BALANCE_PATH = "/user/balance";

interface DeepSeekBalanceInfo {
	currency?: string;
	total_balance?: string;
	granted_balance?: string;
	topped_up_balance?: string;
}

/**
 * DeepSeek is pay-as-you-go, so usage is the prepaid balance. There is no
 * API-key-authenticated usage-history endpoint; `/usage` renders each balance
 * as a remaining-only absolute amount (see usage-amounts.ts).
 */
async function fetchDeepSeekUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	if (params.provider !== "deepseek") return null;
	const credential = params.credential;
	if (credential.type !== "api_key" || !credential.apiKey) return null;

	const baseUrl = (params.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
	const url = `${baseUrl}${BALANCE_PATH}`;
	let payload: unknown;
	try {
		const response = await ctx.fetch(url, {
			headers: { Authorization: `Bearer ${credential.apiKey}`, Accept: "application/json" },
			signal: params.signal,
		});
		if (response.status === 401 || response.status === 403) {
			throw new ProviderHttpError(`DeepSeek balance endpoint returned ${response.status}`, response.status);
		}
		if (!response.ok) return null;
		payload = await response.json();
	} catch (error) {
		if (error instanceof ProviderHttpError) throw error;
		ctx.logger?.warn("DeepSeek usage fetch error", { url, error: String(error) });
		return null;
	}
	if (!isRecord(payload) || !Array.isArray(payload.balance_infos)) return null;

	const status = payload.is_available === false ? "exhausted" : "ok";
	const limits: UsageLimit[] = [];
	for (const raw of payload.balance_infos) {
		if (!isRecord(raw)) continue;
		const info = raw as DeepSeekBalanceInfo;
		const remaining = toNumber(info.total_balance);
		if (remaining === undefined) continue;
		const currency = typeof info.currency === "string" && info.currency ? info.currency : "balance";
		limits.push({
			id: `deepseek:balance:${currency}`,
			label: `${currency} balance`,
			scope: { provider: "deepseek" },
			// No matching UsageUnit for arbitrary currencies; the label carries it
			// and rendering treats "unknown" as a plain remaining-only number.
			amount: { remaining, unit: "unknown" },
			status,
		});
	}

	if (limits.length === 0) return null;

	const metadata: Record<string, unknown> = { endpoint: url };
	for (const limit of limits) {
		const currency = limit.id.slice("deepseek:balance:".length);
		const info = (payload.balance_infos as DeepSeekBalanceInfo[]).find(entry => entry.currency === currency);
		const granted = toNumber(info?.granted_balance);
		const toppedUp = toNumber(info?.topped_up_balance);
		if (granted !== undefined) metadata[`${currency}.granted`] = granted;
		if (toppedUp !== undefined) metadata[`${currency}.toppedUp`] = toppedUp;
	}

	return {
		provider: params.provider,
		fetchedAt: Date.now(),
		limits,
		metadata,
		raw: payload,
	};
}

export const deepseekUsageProvider: UsageProvider = {
	id: "deepseek",
	fetchUsage: fetchDeepSeekUsage,
	supports: params => params.provider === "deepseek" && params.credential.type === "api_key",
	validatesCredentials: true,
};
