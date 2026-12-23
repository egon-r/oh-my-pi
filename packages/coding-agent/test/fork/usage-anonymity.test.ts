import { describe, expect, it } from "bun:test";
import type { UsageHistoryEntry, UsageReport } from "@oh-my-pi/pi-ai";
import { formatUsageBreakdown } from "@oh-my-pi/pi-coding-agent/cli/usage-cli";
import { anonymizeUsage } from "@oh-my-pi/pi-coding-agent/fork/usage-anonymity";
import { type WeeklyPace, weeklyPaces } from "@oh-my-pi/pi-coding-agent/session/quota-pace";
import { buildProviderCards } from "@oh-my-pi/pi-coding-agent/ui/overlays/panels/usage-dashboard-model";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-06-10T00:00:00Z");
const SECRET = /anthropic|claude|sonnet|zhipu|zai|deepseek|max 20x|example\.com|acct-|observed|redeem|cny/i;

function limit(provider: string, name: string, hours: number, usedFraction: number, tier?: string) {
	return {
		id: `${provider}:${hours}h${tier ?? ""}`,
		label: `${name} ${hours} Hour`,
		scope: { provider, tier, accountId: "acct-1" },
		window: { id: `${hours}h`, label: name, durationMs: hours * HOUR, resetsAt: NOW + (hours / 2) * HOUR },
		amount: { unit: "percent" as const, usedFraction },
		modelUsages: [],
		notes: ["Claude overage"],
	};
}

const reports: UsageReport[] = [
	{
		provider: "zhipu-coding-plan",
		fetchedAt: NOW,
		limits: [limit("zhipu-coding-plan", "ZAI", 5, 0.1), limit("zhipu-coding-plan", "ZAI", 168, 0.35)],
		metadata: { email: "z@example.com" },
	},
	{
		provider: "anthropic",
		fetchedAt: NOW,
		limits: [
			limit("anthropic", "Claude", 5, 0.2),
			limit("anthropic", "Claude", 168, 0.3),
			limit("anthropic", "Claude", 168, 0.6, "sonnet"),
		],
		metadata: { email: "a@example.com", accountId: "acct-1", subscriptionPlan: "Max 20x" },
		notes: ["OMP-observed spend"],
		resetCredits: { availableCount: 1, credits: [], unavailableReason: "redeem at claude" } as never,
	},
];
/** One 5h window, 0 → 100%, that moved the weekly quota by 20%. */
const history: UsageHistoryEntry[] = [0, 1, 2, 3, 4].flatMap(step =>
	([5, 168] as const).map(hours => ({
		recordedAt: NOW - (30 - step) * HOUR,
		provider: "anthropic",
		accountKey: "a@example.com",
		email: "a@example.com",
		limitId: `anthropic:${hours}h`,
		label: "Claude",
		windowLabel: "Claude",
		usedFraction: hours === 5 ? step / 4 : 0.05 + step * 0.05,
		resetsAt: hours === 5 ? NOW - 25 * HOUR : NOW + 84 * HOUR,
	})),
);
const unavailableAccounts = [{ provider: "deepseek", label: "sk-x@example.com — re-login" }];

describe("anonymizeUsage", () => {
	const anonymous = anonymizeUsage({ reports, unavailableAccounts, history });

	it("leaves nothing identifying in the cards, the weekly targets or the text report", () => {
		const cards = buildProviderCards(anonymous.reports, NOW, anonymous.unavailableAccounts);
		const paces = weeklyPaces(anonymous.reports, anonymous.history, NOW);
		const text = formatUsageBreakdown(anonymous.reports, [], NOW);
		for (const shown of [JSON.stringify(cards), JSON.stringify(paces), text]) {
			// Limit ids are internal join keys, never drawn.
			expect(shown.replace(/"id":"[^"]*"/g, "")).not.toMatch(SECRET);
		}
		expect(cards.map(card => card.name).sort()).toEqual(["Provider A", "Provider B", "Provider C"]);
		expect(cards.find(card => card.name === "Provider A")!.windows.map(window => window.label)).toEqual([
			"5 Hour limit",
			"7 Day limit",
			"7 Day limit (model)",
		]);
	});

	it("keeps every number of the weekly targets", () => {
		const numbers = (paces: WeeklyPace[]) =>
			paces.map(({ used, elapsed, verdict, projected, plan }) => ({ used, elapsed, verdict, projected, plan }));
		const real = weeklyPaces(reports, history, NOW);
		expect(real.some(pace => pace.plan !== undefined)).toBeTrue();
		expect(numbers(weeklyPaces(anonymous.reports, anonymous.history, NOW))).toEqual(numbers(real));
	});
});
