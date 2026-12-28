/** Fork: the `/usage` view re-reads the reports on a timer while it is open. */
import { register, type ScopeLike } from "../config/registry";

const INTERVALS = ["off", "5m", "10m", "15m", "30m"] as const;

const INTERVAL_MS = { off: null, "5m": 300_000, "10m": 600_000, "15m": 900_000, "30m": 1_800_000 } as const;

export const cfgUsageAutoRefresh = register({
	id: "usage.autoRefresh",
	type: "enum",
	values: INTERVALS,
	default: "15m",
	ui: {
		tab: "appearance",
		group: "Display",
		label: "Usage View Auto Refresh",
		description: "How often an open /usage view fetches the reports again (a in the view cycles it)",
		options: [
			{ value: "off", label: "Off" },
			{ value: "5m", label: "5 minutes" },
			{ value: "10m", label: "10 minutes" },
			{ value: "15m", label: "15 minutes" },
			{ value: "30m", label: "30 minutes" },
		],
	},
});

/** `usage.autoRefresh` in milliseconds; `null` when off. */
export function usageAutoRefreshMs(settings: ScopeLike): number | null {
	return INTERVAL_MS[cfgUsageAutoRefresh.get(settings)];
}

/** Store the interval after the current one, wrapping to off. */
export function cycleUsageAutoRefresh(settings: ScopeLike): void {
	const at = INTERVALS.indexOf(cfgUsageAutoRefresh.get(settings));
	cfgUsageAutoRefresh.set(settings, INTERVALS[(at + 1) % INTERVALS.length]);
}
