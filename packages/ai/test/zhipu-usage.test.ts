import { describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import type { UsageFetchContext, UsageFetchParams, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { defaultRankingStrategy, defaultUsageProvider } from "@oh-my-pi/pi-ai/usage/registry";
import { zhipuUsageProvider } from "@oh-my-pi/pi-ai/usage/zai";

const API_KEY: UsageFetchParams["credential"] = { type: "api_key", apiKey: "zhipu-test-key.id-secret" };

/** Fetch recording the quota URL and Authorization header, serving `payload` for the quota route. */
function makeCtx(payload: unknown, sink: { url?: string; authorization?: string } = {}): UsageFetchContext {
	const fetch: FetchImpl = async (input, init) => {
		const modelUsage = String(input).includes("/api/monitor/usage/model-usage");
		if (!modelUsage) {
			sink.url = String(input);
			sink.authorization = new Headers(init?.headers).get("Authorization") ?? undefined;
		}
		return Response.json(modelUsage ? { success: true, data: {} } : payload);
	};
	return { fetch };
}

async function fetchZhipu(
	payload: unknown,
	sink?: { url?: string; authorization?: string },
): Promise<UsageReport | null> {
	return zhipuUsageProvider.fetchUsage!(
		{ provider: "zhipu-coding-plan", credential: API_KEY, signal: undefined },
		makeCtx(payload, sink),
	);
}

describe("zhipu-coding-plan usage provider", () => {
	it("is registered with a ranking strategy for zhipu-coding-plan", () => {
		expect(defaultUsageProvider("zhipu-coding-plan")?.id).toBe("zhipu-coding-plan");
		expect(defaultRankingStrategy("zhipu-coding-plan")?.healsGlobalBlocks).toBe(true);
		expect(
			zhipuUsageProvider.supports!({ provider: "zhipu-coding-plan", credential: API_KEY, signal: undefined }),
		).toBe(true);
		expect(zhipuUsageProvider.supports!({ provider: "zai", credential: API_KEY, signal: undefined })).toBe(false);
	});

	it("parses GLM Coding Plan credit windows from open.bigmodel.cn with the raw key as auth header", async () => {
		// Shape captured live from open.bigmodel.cn /api/monitor/usage/quota/limit (2026-12).
		const sink: { url?: string; authorization?: string } = {};
		const report = await fetchZhipu(
			{
				code: 200,
				msg: "操作成功",
				success: true,
				data: {
					limits: [
						{
							type: "CREDIT_LIMIT",
							unit: 3,
							number: 5,
							usage: 12000,
							currentValue: 0,
							remaining: 12000,
							percentage: 0,
						},
						{
							type: "CREDIT_LIMIT",
							unit: 6,
							number: 1,
							usage: 60000,
							currentValue: 34067,
							remaining: 25932,
							percentage: 56,
							nextResetTime: 1797752573984,
						},
					],
					level: "pro",
				},
			},
			sink,
		);
		expect(sink.url).toBe("https://open.bigmodel.cn/api/monitor/usage/quota/limit");
		expect(sink.authorization).toBe("zhipu-test-key.id-secret");
		expect(report?.provider).toBe("zhipu-coding-plan");
		expect(report?.limits.map(limit => [limit.id, limit.label, limit.amount.unit])).toEqual([
			["zai:credits:5h", "ZAI 5 Hours Credit Quota", "credits"],
			["zai:credits:1w", "ZAI Weekly Credit Quota", "credits"],
		]);
		expect(report?.limits[0]?.status).toBe("ok");
		expect(report?.limits[1]?.window?.resetsAt).toBe(1797752573984);
		expect(report?.metadata?.planType).toBe("pro");
	});

	it("maps exhausted credits to the exhausted status", async () => {
		const report = await fetchZhipu({
			code: 200,
			msg: "操作成功",
			success: true,
			data: {
				limits: [
					{
						type: "CREDIT_LIMIT",
						unit: 6,
						number: 1,
						usage: 60000,
						currentValue: 60000,
						remaining: 0,
						percentage: 100,
					},
				],
			},
		});
		expect(report?.limits[0]?.status).toBe("exhausted");
	});

	it("returns null for an account without a coding plan instead of failing", async () => {
		const report = await fetchZhipu({ code: 500, msg: "当前用户不存在coding plan", success: false });
		expect(report).toBeNull();
	});

	it("returns null for an auth-rejected key", async () => {
		const report = await fetchZhipu({ code: 1000, msg: "身份验证失败。", success: false });
		expect(report).toBeNull();
	});
});
