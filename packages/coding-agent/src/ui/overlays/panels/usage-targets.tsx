/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * "Weekly targets" of `/usage`: per weekly quota, the used share against an
 * even pace, the verdict, and the full 5h windows and time 100% takes. The
 * wording is shared with the terminal look (`styles/panels/usage-targets.ts`).
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { formatDuration } from "@oh-my-pi/pi-utils";
import type { TspTone } from "@oh-my-pi/pi-wire";
import { providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import { sanitizeDisplayLine } from "../../../extensibility/inventory/display-text";
import type { PaceVerdict, WeeklyPace } from "../../../session/quota-pace";

const HALF_HOUR = 1_800_000;

const VERDICT_TONES: Readonly<Record<PaceVerdict, "muted" | "warning" | "success" | "error">> = {
	early: "muted",
	behind: "warning",
	"on-target": "success",
	ahead: "error",
	"used-up": "success",
};

export interface TargetText {
	readonly name: string;
	/** `Behind · on pace for 54%`. */
	readonly verdict: string;
	readonly tone: "muted" | "warning" | "success" | "error";
	/** `39% used · even pace 73%`. */
	readonly used: string;
	/** What 100% takes, one fact per line. */
	readonly plan: readonly string[];
}

const percent = (fraction: number) => `${Math.round(fraction * 100)}%`;
/** Estimates to the half hour. */
const rough = (ms: number) => formatDuration(Math.max(HALF_HOUR, Math.round(ms / HALF_HOUR) * HALF_HOUR));

/** `Fri 02:30`: every shown time falls within the running week. */
function clock(ms: number): string {
	const at = new Date(Math.round(ms / HALF_HOUR) * HALF_HOUR);
	const weekday = at.toLocaleDateString("en-US", { weekday: "short" });
	return `${weekday} ${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
}

function verdictText(pace: WeeklyPace): string {
	const ends = pace.projected === undefined ? "" : `on pace for ${percent(pace.projected)}`;
	switch (pace.verdict) {
		case "early":
			return "Week just started";
		case "behind":
			return `Behind · ${ends}`;
		case "on-target":
			return `On target · ${ends}`;
		case "ahead":
			return `Ahead · runs out ${rough(pace.resetMs - pace.runsOutMs!)} early`;
		case "used-up":
			return `Used up · resets in ${formatDuration(pace.resetMs)}`;
	}
}

function planText(pace: WeeklyPace, nowMs: number): string[] {
	if (pace.verdict === "used-up") return [];
	const { plan } = pace;
	if (!plan) return [`${percent(1 - pace.used)} to go in ${formatDuration(pace.resetMs)}`];
	const span = formatDuration(plan.windowMs);
	const needed = plan.needed.toFixed(1);
	const lines = [
		`100% takes ~${needed} full ${span} windows; ~${plan.available.toFixed(1)} fit before the reset in ${formatDuration(pace.resetMs)}`,
	];
	if (plan.needed > plan.available) {
		lines.push(`Out of reach: ${percent(plan.reachable)} at most with every window used up`);
	} else {
		lines.push(
			`Back to back: ~${rough(plan.finishMs)}, done ${clock(nowMs + plan.finishMs)}; or fill ${percent(plan.needed / plan.available)} of each window`,
		);
	}
	lines.push(
		`Needs ${plan.neededPerDay.toFixed(1)} full windows a day; ${plan.averagePerDay.toFixed(1)} a day so far this week`,
	);
	return lines;
}

export function targetText(pace: WeeklyPace, nowMs: number): TargetText {
	const provider = providerDisplayName(pace.provider);
	return {
		name: sanitizeDisplayLine([provider, pace.account, pace.label].filter(Boolean).join(" · ")),
		verdict: verdictText(pace),
		tone: VERDICT_TONES[pace.verdict],
		used: `${percent(pace.used)} used · even pace ${percent(pace.elapsed)}`,
		plan: planText(pace, nowMs),
	};
}

export function WeeklyTargets(props: { readonly paces: readonly WeeklyPace[]; readonly nowMs: number }): JSXNode {
	return props.paces.map((pace, index) => {
		const text = targetText(pace, props.nowMs);
		const tone: TspTone = text.tone;
		return (
			<col key={`target${index}`} role="omp.usage.target" gap="xs">
				<row key="head" gap="md" align="baseline">
					<text role="omp.usage.provider.name" spans={[{ t: text.name }]} truncate="end" title={text.name} />
					<spacer grow={1} />
					<text spans={[{ s: text.tone, t: text.verdict }]} />
				</row>
				<row key="bar" gap="md" align="center">
					<meter
						value={Math.min(Math.max(pace.used, 0), 1)}
						style="bar"
						size="md"
						tone={tone}
						marks={[{ at: pace.elapsed, title: `Even pace: ${percent(pace.elapsed)}` }]}
					/>
					<text spans={[{ s: "dim", t: text.used }]} />
				</row>
				{text.plan.map(line => (
					<text spans={[{ s: "muted", t: line }]} wrap="word" />
				))}
			</col>
		);
	});
}
