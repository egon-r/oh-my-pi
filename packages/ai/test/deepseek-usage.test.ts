import { describe, expect, it } from "bun:test";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import type { UsageFetchContext, UsageFetchParams, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { defaultUsageProvider } from "@oh-my-pi/pi-ai/usage/registry";
import { deepseekUsageProvider } from "@oh-my-pi/pi-ai/usage/deepseek";

const API_KEY: UsageFetchParams["credential"] = { type: "api_key", apiKey: "sk-deepseek-test" };

/** Fetch recording the balance URL and Authorization header, serving `payload`. */
function makeCtx(
	payload: unknown,
	status = 200,
	sink: { url?: string; authorization?: string } = {},
): UsageFetchContext {
	const fetch: FetchImpl = async (input, init) => {
		sink.url = String(input);
		sink.authorization = new Headers(init?.headers).get("Authorization") ?? undefined;
		return new Response(JSON.stringify(payload), { status });
	};
	return { fetch };
}

async function fetchDeepSeek(
	payload: unknown,
	status = 200,
	sink?: { url?: string; authorization?: string },
): Promise<UsageReport | null> {
	return deepseekUsageProvider.fetchUsage!(
		{ provider: "deepseek", credential: API_KEY, signal: undefined },
		makeCtx(payload, status, sink),
	);
}

describe("deepseek usage provider", () => {
	it("is registered for deepseek and rejects other providers", () => {
		expect(defaultUsageProvider("deepseek")?.id).toBe("deepseek");
		expect(deepseekUsageProvider.supports!({ provider: "deepseek", credential: API_KEY, signal: undefined })).toBe(
			true,
		);
		expect(deepseekUsageProvider.supports!({ provider: "zai", credential: API_KEY, signal: undefined })).toBe(false);
	});

	it("parses per-currency balances with granted/topped-up metadata", async () => {
		// Shape captured live from api.deepseek.com /user/balance (2026-12).
		const sink: { url?: string; authorization?: string } = {};
		const report = await fetchDeepSeek(
			{
				is_available: true,
				balance_infos: [
					{ currency: "USD", total_balance: "0.00", granted_balance: "0.00", topped_up_balance: "0.00" },
					{ currency: "CNY", total_balance: "9.61", granted_balance: "0.00", topped_up_balance: "9.61" },
				],
			},
			200,
			sink,
		);
		expect(sink.url).toBe("https://api.deepseek.com/user/balance");
		expect(sink.authorization).toBe("Bearer sk-deepseek-test");
		expect(report?.limits.map(limit => [limit.id, limit.label, limit.amount.remaining, limit.status])).toEqual([
			["deepseek:balance:USD", "USD balance", 0, "ok"],
			["deepseek:balance:CNY", "CNY balance", 9.61, "ok"],
		]);
		expect(report?.metadata?.["CNY.granted"]).toBe(0);
		expect(report?.metadata?.["CNY.toppedUp"]).toBe(9.61);
	});

	it("reports exhausted when the account cannot make further requests", async () => {
		const report = await fetchDeepSeek({
			is_available: false,
			balance_infos: [
				{ currency: "CNY", total_balance: "1.00", granted_balance: "0.00", topped_up_balance: "1.00" },
			],
		});
		expect(report?.limits[0]?.status).toBe("exhausted");
	});

	it("throws ProviderHttpError on 401 so the credential is flagged bad", async () => {
		let thrown: unknown;
		try {
			await fetchDeepSeek({ error: { message: "bad key" } }, 401);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(ProviderHttpError);
	});

	it("returns null when no balance entries parse", async () => {
		expect(await fetchDeepSeek({ is_available: true, balance_infos: [] })).toBeNull();
		expect(await fetchDeepSeek({ is_available: true })).toBeNull();
	});
});
