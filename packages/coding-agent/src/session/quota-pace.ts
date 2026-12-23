/**
 * Weekly quota pacing: whether a weekly quota is on course to be fully used by
 * its reset, and how many full short (5h) windows — and how much time — the
 * rest of it takes. What a full short window costs in weekly quota is measured
 * from recorded usage history, never assumed.
 */
import { resolveUsedFraction, type UsageHistoryEntry, type UsageLimit, type UsageReport } from "@oh-my-pi/pi-ai";
import { collapseSharedUsageReports, formatLimitTitle } from "./usage-display";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** History the measurement reads. */
export const PACE_HISTORY_MS = 28 * DAY;
/** Provider reset times jitter by minutes between reports of one window. */
const SAME_WINDOW_MS = HOUR / 2;
/** Full short windows of history that settle the cost; older samples are ignored, so changed limits age out. */
const COST_SAMPLE_WINDOWS = 3;
/** Below this many full short windows of history the cost is too noisy to state. */
const COST_MIN_WINDOWS = 0.5;
/** Share of the week that must pass before its pace says anything. */
const EARLY_FRACTION = 0.05;
/** Projected use at the reset that counts as on target. */
const ON_TARGET_MIN = 0.9;
const ON_TARGET_MAX = 1.1;

export type PaceVerdict = "early" | "behind" | "on-target" | "ahead" | "used-up";

/** What reaching 100% of a weekly quota takes, in full short windows. */
export interface WindowPlan {
	/** Length of the short window (ms). */
	readonly windowMs: number;
	/** Full windows left to use. */
	readonly needed: number;
	/** Full windows that still fit before the weekly reset, the rest of the running one included. */
	readonly available: number;
	/** Time from now until 100% when every window is used up back to back. */
	readonly finishMs: number;
	readonly neededPerDay: number;
	/** Full windows a day used so far this week. */
	readonly averagePerDay: number;
	/** Highest weekly use (0..1) still possible by the reset. */
	readonly reachable: number;
}

export interface WeeklyPace {
	readonly provider: string;
	readonly label: string;
	/** Set when the provider reports several accounts. */
	readonly account?: string;
	readonly used: number;
	/** Share of the week gone (0..1): where an even pace would be. */
	readonly elapsed: number;
	readonly resetMs: number;
	readonly verdict: PaceVerdict;
	/** Use at the reset if the week continues as it went; undefined early in the week. */
	readonly projected?: number;
	/** Time until 100% at this pace, when that comes before the reset. */
	readonly runsOutMs?: number;
	/** Undefined without a short window, without enough history, or when used up. */
	readonly plan?: WindowPlan;
}

/** An account-wide limit: model- and feature-scoped caps are not a budget to use up. */
function isAccountWide(limit: UsageLimit): boolean {
	return limit.scope.tier === undefined && limit.scope.modelId === undefined;
}

function isWeekly(limit: UsageLimit): boolean {
	const duration = limit.window?.durationMs ?? 0;
	return isAccountWide(limit) && duration >= 6 * DAY && duration <= 8 * DAY;
}

function isShort(limit: UsageLimit): boolean {
	const duration = limit.window?.durationMs ?? 0;
	return isAccountWide(limit) && duration > 0 && duration <= 6 * HOUR;
}

/** Rows of `limit`; a limit id can change its window over time (Codex `primary`), so the window must match too. */
function isRowOf(entry: UsageHistoryEntry, limit: UsageLimit): boolean {
	return entry.limitId === limit.id && entry.windowLabel === limit.window?.label;
}

function sameReset(a: number | undefined, b: number | undefined): boolean {
	return a !== undefined && b !== undefined && Math.abs(a - b) < SAME_WINDOW_MS;
}

/**
 * Weekly fraction one full short window costs: weekly growth over short-window
 * growth between consecutive snapshots of the same windows, newest first.
 * `entries` ascend by time and may mix accounts.
 */
function measureWindowCost(
	entries: readonly UsageHistoryEntry[],
	weekly: UsageLimit,
	short: UsageLimit,
): number | undefined {
	interface Snapshot {
		weekly?: UsageHistoryEntry;
		short?: UsageHistoryEntry;
	}
	// One report's limits share `recordedAt`; accounts keep separate series.
	const series = new Map<string, Map<number, Snapshot>>();
	for (const entry of entries) {
		const kind = isRowOf(entry, weekly) ? "weekly" : isRowOf(entry, short) ? "short" : undefined;
		if (!kind || entry.usedFraction === undefined) continue;
		let snapshots = series.get(entry.accountKey);
		if (!snapshots) series.set(entry.accountKey, (snapshots = new Map()));
		let snapshot = snapshots.get(entry.recordedAt);
		if (!snapshot) snapshots.set(entry.recordedAt, (snapshot = {}));
		snapshot[kind] = entry;
	}
	const steps: { at: number; weekly: number; short: number }[] = [];
	for (const snapshots of series.values()) {
		let previous: Required<Snapshot> | undefined;
		for (const { weekly: week, short: window } of snapshots.values()) {
			if (!week || !window) continue;
			const before = previous;
			previous = { weekly: week, short: window };
			if (!before || !sameReset(before.weekly.resetsAt, week.resetsAt)) continue;
			// A window opened since an untouched snapshot counts from zero, unless another could have run in between.
			const opened =
				before.short.usedFraction === 0 &&
				window.resetsAt !== undefined &&
				week.recordedAt - before.weekly.recordedAt <= short.window!.durationMs!;
			if (!opened && !sameReset(before.short.resetsAt, window.resetsAt)) continue;
			const weeklyGrowth = week.usedFraction! - before.weekly.usedFraction!;
			const shortGrowth = window.usedFraction! - before.short.usedFraction!;
			// Use only falls inside a window when a saved reset was redeemed.
			if (weeklyGrowth < 0 || shortGrowth < 0) continue;
			steps.push({ at: week.recordedAt, weekly: weeklyGrowth, short: shortGrowth });
		}
	}
	steps.sort((a, b) => b.at - a.at);
	let weeklySum = 0;
	let shortSum = 0;
	for (const step of steps) {
		weeklySum += step.weekly;
		shortSum += step.short;
		if (shortSum >= COST_SAMPLE_WINDOWS) break;
	}
	return shortSum >= COST_MIN_WINDOWS && weeklySum > 0 ? weeklySum / shortSum : undefined;
}

function planWindows(
	used: number,
	elapsedMs: number,
	resetMs: number,
	short: UsageLimit,
	cost: number,
	nowMs: number,
): WindowPlan {
	const windowMs = short.window!.durationMs!;
	const resetsAt = short.window!.resetsAt;
	// Without a running window the next one starts, whole, with the next request.
	const runningMs = resetsAt !== undefined && resetsAt > nowMs ? resetsAt - nowMs : 0;
	const running = runningMs > 0 ? Math.max(0, 1 - (resolveUsedFraction(short) ?? 0)) : 0;
	const needed = (1 - used) / cost;
	const available =
		resetMs <= runningMs ? (running * resetMs) / runningMs : running + (resetMs - runningMs) / windowMs;
	return {
		windowMs,
		needed,
		available,
		finishMs: needed <= running ? (runningMs * needed) / running : runningMs + (needed - running) * windowMs,
		neededPerDay: needed / (resetMs / DAY),
		averagePerDay: elapsedMs > 0 ? used / cost / (elapsedMs / DAY) : 0,
		reachable: Math.min(1, used + available * cost),
	};
}

function identity(report: UsageReport): { email?: string; accountId?: string } {
	const pick = (value: unknown) => (typeof value === "string" && value ? value : undefined);
	return {
		email: pick(report.metadata?.email),
		accountId: pick(report.metadata?.accountId) ?? report.limits[0]?.scope.accountId,
	};
}

/** One pace per account and account-wide weekly quota with a running week, in report order. */
export function weeklyPaces(
	reports: readonly UsageReport[],
	history: readonly UsageHistoryEntry[],
	nowMs: number,
): WeeklyPace[] {
	const collapsed = collapseSharedUsageReports([...reports]);
	const paces: WeeklyPace[] = [];
	for (const report of collapsed) {
		const peers = collapsed.filter(other => other.provider === report.provider);
		const { email, accountId } = identity(report);
		const short = report.limits.find(isShort);
		for (const limit of report.limits) {
			if (!isWeekly(limit)) continue;
			const used = resolveUsedFraction(limit);
			const resetsAt = limit.window!.resetsAt;
			if (used === undefined || resetsAt === undefined || resetsAt <= nowMs) continue;
			const durationMs = limit.window!.durationMs!;
			const resetMs = Math.min(resetsAt - nowMs, durationMs);
			const elapsedMs = durationMs - resetMs;
			const elapsed = elapsedMs / durationMs;
			const usedUp = used >= 1;
			const projected = usedUp || elapsed < EARLY_FRACTION ? undefined : used / elapsed;
			const verdict: PaceVerdict = usedUp
				? "used-up"
				: projected === undefined
					? "early"
					: projected < ON_TARGET_MIN
						? "behind"
						: projected > ON_TARGET_MAX
							? "ahead"
							: "on-target";
			let cost: number | undefined;
			if (short && !usedUp) {
				const rows = history.filter(entry => entry.provider === report.provider);
				const own = rows.filter(
					entry =>
						(email !== undefined && entry.email === email) ||
						(accountId !== undefined && entry.accountId === accountId),
				);
				cost = measureWindowCost(own, limit, short) ?? measureWindowCost(rows, limit, short);
			}
			paces.push({
				provider: report.provider,
				label: formatLimitTitle(limit),
				account: peers.length > 1 ? (email ?? accountId ?? `account ${peers.indexOf(report) + 1}`) : undefined,
				used,
				elapsed,
				resetMs,
				verdict,
				projected,
				runsOutMs: projected !== undefined && projected > 1 ? ((1 - used) * elapsedMs) / used : undefined,
				plan: cost === undefined ? undefined : planWindows(used, elapsedMs, resetMs, short!, cost, nowMs),
			});
		}
	}
	return paces;
}
