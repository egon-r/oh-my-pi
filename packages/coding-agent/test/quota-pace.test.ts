import { describe, expect, it } from "bun:test";
import type { UsageHistoryEntry, UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { type WeeklyPace, weeklyPaces } from "../src/session/quota-pace";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 24);

interface Use {
	weekly: number;
	/** Time until the weekly reset. */
	left: number;
	short?: number;
	shortLeft?: number;
	email?: string;
}

function limit(id: string, label: string, durationMs: number, used: number, resetIn: number | undefined): UsageLimit {
	return {
		id,
		label,
		scope: { provider: "anthropic" },
		window: { id, label, durationMs, ...(resetIn === undefined ? {} : { resetsAt: NOW + resetIn }) },
		amount: { usedFraction: used, unit: "percent" },
	};
}

function report(use: Use): UsageReport {
	return {
		provider: "anthropic",
		fetchedAt: NOW,
		limits: [
			limit("5h", "5 Hour", 5 * HOUR, use.short ?? 0, use.shortLeft),
			limit("7d", "7 Day", 7 * DAY, use.weekly, use.left),
		],
		metadata: { email: use.email ?? "a@test" },
	};
}

/** One hourly report's rows; reset times are absolute offsets from NOW. */
function snapshot(
	at: number,
	short: number,
	shortReset: number | undefined,
	weekly: number,
	weeklyReset: number,
	over: Partial<UsageHistoryEntry> = {},
): UsageHistoryEntry[] {
	const row = { recordedAt: NOW + at, provider: "anthropic", accountKey: "a", email: "a@test", label: "", ...over };
	return [
		{
			...row,
			limitId: "5h",
			windowLabel: "5 Hour",
			usedFraction: short,
			resetsAt: shortReset === undefined ? undefined : NOW + shortReset,
		},
		{ ...row, limitId: "7d", windowLabel: "7 Day", usedFraction: weekly, resetsAt: NOW + weeklyReset },
	];
}

/** A full 5h window costing `cost` of the weekly quota. */
const measured = (cost: number, over?: Partial<UsageHistoryEntry>) => [
	...snapshot(-20 * HOUR, 0, undefined, 0.1, DAY, over),
	...snapshot(-18 * HOUR, 0.6, -16 * HOUR, 0.1 + cost * 0.6, DAY, over),
	...snapshot(-17 * HOUR, 1, -16 * HOUR, 0.1 + cost, DAY, over),
];

function paceOf(use: Use, history: UsageHistoryEntry[] = []): WeeklyPace {
	const [pace] = weeklyPaces([report(use)], history, NOW);
	return pace!;
}

describe("weekly quota pace", () => {
	it("judges the projected use at the reset against 100%", () => {
		const behind = paceOf({ weekly: 0.25, left: 3.5 * DAY });
		expect(behind).toMatchObject({ verdict: "behind", projected: 0.5, runsOutMs: undefined });
		expect(paceOf({ weekly: 0.48, left: 3.5 * DAY }).verdict).toBe("on-target");
		const ahead = paceOf({ weekly: 0.75, left: 3.5 * DAY });
		expect(ahead.verdict).toBe("ahead");
		expect(ahead.runsOutMs! / HOUR).toBeCloseTo(28, 6);
		expect(paceOf({ weekly: 0.03, left: 6.9 * DAY })).toMatchObject({ verdict: "early", projected: undefined });
		expect(paceOf({ weekly: 1, left: DAY }, measured(0.2))).toMatchObject({ verdict: "used-up", plan: undefined });
	});

	it("counts the running window's rest, then whole windows, up to the weekly reset", () => {
		const { plan } = paceOf({ weekly: 0.5, left: 2 * DAY, short: 0.5, shortLeft: 3 * HOUR }, measured(0.2));
		expect(plan!.needed).toBeCloseTo(2.5, 6);
		expect(plan!.available).toBeCloseTo(0.5 + 45 / 5, 6);
		expect(plan!.finishMs / HOUR).toBeCloseTo(3 + 2 * 5, 6);
		expect(plan!.neededPerDay).toBeCloseTo(1.25, 6);
		expect(plan!.averagePerDay).toBeCloseTo(0.5, 6);
		expect(plan!.reachable).toBe(1);
	});

	it("finishes inside the running window when its rest is enough", () => {
		const { plan } = paceOf({ weekly: 0.9, left: DAY, short: 0, shortLeft: 4 * HOUR }, measured(0.2));
		expect(plan!.finishMs / HOUR).toBeCloseTo(2, 6);
	});

	it("reports the most still reachable when 100% no longer fits", () => {
		const { plan } = paceOf({ weekly: 0.2, left: 10 * HOUR }, measured(0.2));
		expect(plan!.needed).toBeGreaterThan(plan!.available);
		expect(plan!.reachable).toBeCloseTo(0.6, 6);
	});

	it("caps the running window at a weekly reset that comes first", () => {
		const { plan } = paceOf({ weekly: 0.5, left: HOUR, short: 0, shortLeft: 4 * HOUR }, measured(0.2));
		expect(plan!.available).toBeCloseTo(0.25, 6);
	});

	it("measures the window cost only within one weekly and one 5h window", () => {
		const history = [
			...measured(0.2),
			// The next 5h window, the next week, and a redeemed reset say nothing about the cost.
			...snapshot(-15 * HOUR, 0.1, -11 * HOUR, 0.5, DAY),
			...snapshot(-10 * HOUR, 0, undefined, 0, 6 * DAY),
			...snapshot(-9 * HOUR, 0.9, -5 * HOUR, 0.18, 6 * DAY),
			...snapshot(-8 * HOUR, 0, -5 * HOUR, 0, 6 * DAY),
			// Unseen windows ran during this gap.
			...snapshot(-HOUR, 0.1, 3 * HOUR, 0.6, 6 * DAY),
		];
		expect(paceOf({ weekly: 0.5, left: 2 * DAY }, history).plan!.needed).toBeCloseTo(2.5, 6);
	});

	it("gives no plan without enough history, or when the limit id had another window", () => {
		const use = { weekly: 0.5, left: 2 * DAY };
		expect(paceOf(use).plan).toBeUndefined();
		const little = [...snapshot(-3 * HOUR, 0, undefined, 0.1, DAY), ...snapshot(-2 * HOUR, 0.1, HOUR, 0.12, DAY)];
		expect(paceOf(use, little).plan).toBeUndefined();
		expect(
			paceOf(
				use,
				measured(0.2, { windowLabel: undefined }).map(row => ({ ...row, windowLabel: "30 days" })),
			).plan,
		).toBeUndefined();
	});

	it("paces accounts separately, measuring each from its own history", () => {
		const paces = weeklyPaces(
			[report({ weekly: 0.5, left: 2 * DAY }), report({ weekly: 0.5, left: 2 * DAY, email: "b@test" })],
			[...measured(0.2), ...measured(0.1, { accountKey: "b", email: "b@test" })],
			NOW,
		);
		expect(paces.map(pace => pace.account)).toEqual(["a@test", "b@test"]);
		expect(paces[0]!.plan!.needed).toBeCloseTo(2.5, 6);
		expect(paces[1]!.plan!.needed).toBeCloseTo(5, 6);
	});

	it("skips model-scoped weekly caps and weeks that already reset", () => {
		const scoped = report({ weekly: 0.5, left: DAY });
		scoped.limits[1]!.scope.tier = "opus";
		expect(weeklyPaces([scoped, report({ weekly: 0.5, left: -HOUR })], [], NOW)).toEqual([]);
	});
});
