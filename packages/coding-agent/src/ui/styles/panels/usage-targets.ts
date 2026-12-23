/**
 * "Weekly targets" of `/usage` in the terminal: one block per weekly quota,
 * side by side when they fit. The `│` on a bar is where an even pace to 100%
 * at the reset would be now.
 */
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { WeeklyPace } from "../../../session/quota-pace";
import { targetText } from "../../overlays/panels/usage-targets";

const BLOCK_MIN_WIDTH = 64;
const BLOCK_GUTTER = 3;
const MIN_BAR_WIDTH = 12;
/** Room for the name beside the verdict; with less the verdict goes below. */
const MIN_NAME_WIDTH = 24;

function blockLines(theme: Theme, pace: WeeklyPace, nowMs: number, width: number): string[] {
	const text = targetText(pace, nowMs);
	const verdict = theme.fg(text.tone, text.verdict);
	const lines: string[] = [];
	const nameRoom = width - visibleWidth(text.verdict) - 2;
	if (nameRoom >= MIN_NAME_WIDTH) {
		const name = truncate(text.name, nameRoom);
		const gap = " ".repeat(nameRoom + 2 - visibleWidth(name));
		lines.push(`${theme.style("strong", name)}${gap}${verdict}`);
	} else {
		lines.push(theme.style("strong", truncate(text.name, width)), truncate(verdict, width));
	}
	const content = Math.max(1, width - 2);
	const inline = content - visibleWidth(text.used) - 2;
	const barWidth = inline >= MIN_BAR_WIDTH ? inline : content;
	const filled = Math.round(Math.min(Math.max(pace.used, 0), 1) * barWidth);
	const mark = Math.min(barWidth - 1, Math.floor(pace.elapsed * barWidth));
	const track = (from: number, to: number) => {
		const full = Math.min(Math.max(filled - from, 0), to - from);
		return `${theme.fg(text.tone, "█".repeat(full))}${theme.fg("dim", "░".repeat(to - from - full))}`;
	};
	const bar = `${track(0, mark)}${theme.fg("text", "│")}${track(mark + 1, barWidth)}`;
	const used = theme.fg("dim", truncate(text.used, content));
	if (barWidth === inline) lines.push(`  ${bar}  ${used}`);
	else lines.push(`  ${bar}`, `  ${used}`);
	for (const fact of text.plan) for (const line of wrap(fact, content)) lines.push(`  ${theme.fg("muted", line)}`);
	return lines;
}

/** The section, ending in a blank line; empty without weekly quotas. */
export function weeklyTargetLines(theme: Theme, paces: readonly WeeklyPace[], nowMs: number, inner: number): string[] {
	if (paces.length === 0) return [];
	const title = theme.style("strong", theme.fg("accent", "Weekly targets"));
	const lines = [truncate(`${title} ${theme.fg("dim", "│ marks an even pace to 100%")}`, inner), ""];
	const fit = Math.max(1, Math.floor((inner + BLOCK_GUTTER) / (BLOCK_MIN_WIDTH + BLOCK_GUTTER)));
	const columns = Math.min(fit, paces.length);
	const width = Math.floor((inner - (columns - 1) * BLOCK_GUTTER) / columns);
	for (let start = 0; start < paces.length; start += columns) {
		const blocks = paces.slice(start, start + columns).map(pace => blockLines(theme, pace, nowMs, width));
		const height = Math.max(...blocks.map(block => block.length));
		for (let line = 0; line < height; line++) {
			const segments = blocks.map(block => {
				const segment = block[line] ?? "";
				return segment + " ".repeat(Math.max(0, width - visibleWidth(segment)));
			});
			lines.push(segments.join(" ".repeat(BLOCK_GUTTER)).trimEnd());
		}
		lines.push("");
	}
	return lines;
}
