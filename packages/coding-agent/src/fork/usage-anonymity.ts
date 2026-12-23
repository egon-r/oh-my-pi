/**
 * Fork feature: `/usage` that can be shared. Replaces everything that names a
 * provider or an account before any view sees it, so the dashboard, its
 * details and the text reports need no rules of their own.
 */
import type { UsageHistoryEntry, UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { register } from "../config/registry";
import { collapseSharedUsageReports } from "../session/usage-display";

export const cfgUsageAnonymize = register({
	id: "usage.anonymize",
	type: "boolean",
	default: false,
	ui: {
		tab: "providers",
		// A group the fork hides from the panel until one of its settings is configured.
		group: "Privacy",
		label: "Anonymize Usage",
		description:
			"Show Provider A, B, … in /usage and the omp usage report instead of provider, account, plan, limit and model names. --json, --history, clients and accounts keep the real names",
	},
});

interface UsageAccountRow {
	readonly provider: string;
	readonly label: string;
}

export interface UsageData<A extends UsageAccountRow = UsageAccountRow> {
	readonly reports: readonly UsageReport[];
	readonly unavailableAccounts?: readonly A[];
	readonly history?: readonly UsageHistoryEntry[];
}

const HOUR = 3_600_000;

function letters(index: number): string {
	const last = String.fromCharCode(65 + (index % 26));
	return index < 26 ? last : letters(Math.floor(index / 26) - 1) + last;
}

/** `5 Hour limit`, `7 Day limit (model)`, or `Balance` for a limit without a window. */
function limitLabel({ window, scope }: UsageLimit): string {
	if (!window) return "Balance";
	const hours = (window.durationMs ?? 0) / HOUR;
	const span =
		hours <= 0
			? "Quota"
			: hours >= 28 * 24
				? "Monthly"
				: hours >= 24
					? `${Math.round(hours / 24)} Day`
					: `${Math.round(hours)} Hour`;
	return `${span} limit${scope.tier || scope.modelId ? " (model)" : ""}`;
}

function anonymousLimit(limit: UsageLimit, provider: string): UsageLimit {
	const label = limitLabel(limit);
	const { id, window, amount, status, scope } = limit;
	return {
		id,
		label,
		amount,
		status,
		window: window && { ...window, label },
		scope: {
			provider,
			windowId: scope.windowId,
			shared: scope.shared,
			sharedGroup: scope.sharedGroup,
			// Pacing skips model-scoped limits; the label already says "(model)".
			tier: scope.tier || scope.modelId ? "model" : undefined,
		},
	};
}

/**
 * `data` with providers as `Provider A…` and accounts as `account 1…`, both
 * numbered per call over sorted provider ids. Plans, notes, model shares,
 * saved resets and sign-in errors are left out. History keeps matching the
 * reports it belongs to.
 */
export function anonymizeUsage(data: UsageData): {
	reports: UsageReport[];
	unavailableAccounts: UsageAccountRow[];
	history: UsageHistoryEntry[];
} {
	// Collapsing reads the identities this drops.
	const reports = collapseSharedUsageReports([...data.reports]);
	const unavailable = data.unavailableAccounts ?? [];
	const ids = [...new Set([...reports, ...unavailable].map(entry => entry.provider))].sort();
	const aliases = new Map<string, string>(ids.map((id, index) => [id, `Provider ${letters(index)}`]));
	const counts = new Map<string, number>();
	const nextAccount = (provider: string): string => {
		const count = (counts.get(provider) ?? 0) + 1;
		counts.set(provider, count);
		return `account ${count}`;
	};
	/** `<provider>\n<email or account id>` → account alias. */
	const accounts = new Map<string, string>();
	/** `<provider>\n<limit id>\n<window label>` → limit alias: pacing joins history on both. */
	const windows = new Map<string, string>();
	const anonymousReports = reports.map((report): UsageReport => {
		const provider = aliases.get(report.provider)!;
		const account = nextAccount(provider);
		for (const identity of [report.metadata?.email, report.metadata?.accountId]) {
			if (typeof identity === "string" && identity) accounts.set(`${report.provider}\n${identity}`, account);
		}
		for (const limit of report.limits) {
			windows.set(`${report.provider}\n${limit.id}\n${limit.window?.label}`, limitLabel(limit));
		}
		return {
			provider,
			fetchedAt: report.fetchedAt,
			limits: report.limits.map(limit => anonymousLimit(limit, provider)),
			metadata: { email: account },
		};
	});
	const history = (data.history ?? []).flatMap((entry): UsageHistoryEntry[] => {
		const provider = aliases.get(entry.provider);
		if (!provider) return [];
		const account =
			accounts.get(`${entry.provider}\n${entry.email}`) ?? accounts.get(`${entry.provider}\n${entry.accountId}`);
		const label = windows.get(`${entry.provider}\n${entry.limitId}\n${entry.windowLabel}`);
		if (!label) return [];
		return [
			{
				...entry,
				provider,
				label,
				windowLabel: label,
				accountKey: account ?? "",
				email: account,
				accountId: undefined,
			},
		];
	});
	return {
		reports: anonymousReports,
		unavailableAccounts: unavailable.map(entry => {
			const provider = aliases.get(entry.provider)!;
			return { provider, label: nextAccount(provider) };
		}),
		history,
	};
}
