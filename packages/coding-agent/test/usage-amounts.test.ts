import { describe, expect, it } from "bun:test";
import type { UsageLimit } from "@oh-my-pi/pi-ai/usage";
import { formatRemainingOnlyTotal, isRemainingOnlyAbsoluteAmount } from "../src/slash-commands/helpers/usage-amounts";

const remainingOnly = (unit: UsageLimit["amount"]["unit"], remaining: number): UsageLimit => ({
	id: "test:limit",
	label: "Balance",
	scope: { provider: "test" },
	amount: { remaining, unit },
	status: "ok",
});

describe("usage-amounts remaining-only formatting", () => {
	it("formats unitless balances as a bare number so currency lives in the label", () => {
		const limit = remainingOnly("unknown", 9.61);
		expect(isRemainingOnlyAbsoluteAmount(limit)).toBe(true);
		expect(formatRemainingOnlyTotal([limit])).toBe("9.61 left");
	});

	it("keeps usd and named-unit rendering unchanged", () => {
		expect(formatRemainingOnlyTotal([remainingOnly("usd", 12.5)])).toBe("$12.50 left");
		expect(formatRemainingOnlyTotal([remainingOnly("credits", 40)])).toBe("40 credits left");
	});

	it("still rejects percent and fraction-carrying amounts", () => {
		const percent: UsageLimit = {
			...remainingOnly("percent", 40),
			amount: { used: 60, limit: 100, remaining: 40, usedFraction: 0.6, remainingFraction: 0.4, unit: "percent" },
		};
		expect(isRemainingOnlyAbsoluteAmount(percent)).toBe(false);
		expect(formatRemainingOnlyTotal([percent])).toBeUndefined();
	});
});
