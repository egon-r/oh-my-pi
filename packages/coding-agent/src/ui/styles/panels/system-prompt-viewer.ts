/**
 * Terminal painter for the `/systemprompt` overlay (`omp.systemprompt`): the
 * section list (meter, chips, wide/narrow columns, detail strip), one
 * section's full text, and the whole prompt — all reading the pre-wrapped,
 * cached bodies of {@link SystemPromptViewerModel}, so key presses repaint
 * without re-deriving anything.
 */
import { type Block, defineRolePainter, EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { padTo, truncate, wrap } from "@oh-my-pi/pi-tui/text/width";
import { formatNumber } from "@oh-my-pi/pi-utils";
import {
	gateDisplay,
	kindPresentation,
	type SystemPromptViewerModel,
} from "../../overlays/panels/system-prompt-viewer";
import type { SystemPromptViewRow } from "../../../session/system-prompt-view";
import { bindingGlyph, boxRows, selectNavGlyphs, termOf } from "./common";

const WIDE_MIN = 100;
const DETAIL_MIN_ROWS = 24;

/** `▏▎▍▌▋▊▉█` bar of `width` cells for `tokens` against `max`; tiny values keep one glyph. */
function tokenBar(theme: Theme, tokens: number, max: number, width: number, color: string): string {
	if (max <= 0 || tokens <= 0) return theme.fg("track", "▏".repeat(Math.max(1, Math.min(width, 1))));
	const exact = (tokens / max) * width;
	const cells = Math.max(1, Math.min(width, Math.floor(exact)));
	const fraction = exact - cells;
	const bar = theme.fg(
		color,
		"█".repeat(cells) +
			(fraction > 0.02 && cells < width ? BAR_CELLS[Math.min(7, Math.max(0, Math.round(fraction * 8)))]! : ""),
	);
	return bar;
}

const BAR_CELLS = "▏▎▍▌▋▊▉█";

/** The chips row: sort/group/filter/search state and the filtered subtotal. */
function chips(model: SystemPromptViewerModel): string {
	const search = model.searching ? `typing "${model.searchDraft}▏"` : model.query ? `"${model.query}"` : "—";
	return `Sort: ${model.sort} · Group: ${model.grouped ? "kind" : "off"} · Filter: ${model.filter} · Search: ${search}`;
}

/** Stacked one-line meter: one segment per visible row in its kind color, remainder on `track`. */
function meterLine(theme: Theme, model: SystemPromptViewerModel, width: number): string | undefined {
	const rows = model.visibleRows();
	const total = model.data.totalTokens;
	if (rows.length === 0 || !total) return undefined;
	const cells = Math.max(10, Math.min(80, width));
	const parts: string[] = [];
	let used = 0;
	for (const [index, row] of rows.entries()) {
		const presentation = kindPresentation(row.section.kind);
		const exact = ((row.tokens ?? 0) / total) * cells;
		const isLast = index === rows.length - 1;
		let take = Math.floor(exact);
		if (isLast) take = cells - used;
		else take = Math.min(Math.max(take, 1), cells - used - (rows.length - index - 1));
		if (take <= 0) continue;
		used += take;
		parts.push(theme.fg(presentation.color, "█".repeat(take)));
	}
	if (used < cells) parts.push(theme.fg("track", "░".repeat(cells - used)));
	return parts.join("");
}

interface ColumnWidths {
	readonly index: number;
	readonly label: number;
	readonly kind: number;
	readonly origin: number;
	readonly gate: number;
	readonly tokens: number;
	readonly share: number;
	readonly bar: number;
}

/** Wide columns sized so the whole row fits the box: bar first, then label/origin/gate split the rest. */
function columns(width: number): ColumnWidths {
	const bar = Math.max(4, Math.min(12, width - 92));
	const fixed = 1 + 1 + 3 + 9 + 7 + 6 + bar + 8;
	const flexible = Math.max(24, width - fixed);
	const label = Math.max(12, Math.floor(flexible * 0.32));
	const origin = Math.max(12, Math.floor(flexible * 0.38));
	const gate = Math.max(10, flexible - label - origin);
	return { index: 3, label, kind: 9, origin, gate, tokens: 7, share: 6, bar };
}

function groupHeader(theme: Theme, kind: string, rows: { tokens?: number }[]): string {
	const tokens = rows.reduce((sum, row) => sum + (row.tokens ?? 0), 0);
	const presentation = kindPresentation(kind);
	return (
		theme.style("strong", theme.fg(presentation.color, `${presentation.word} (${rows.length})`)) +
		theme.fg("dim", ` · ${formatNumber(tokens)} tok`)
	);
}

/** One list row: wide columns, or the collapsed narrow form with the cursor glyph. */
function rowLine(
	theme: Theme,
	model: SystemPromptViewerModel,
	row: SystemPromptViewRow,
	selected: boolean,
	width: number,
): string {
	const presentation = kindPresentation(row.section.kind);
	const cols = columns(width);
	const cursor = selected ? theme.fg("accent", "▸") : " ";
	const index = theme.fg("dim", String(row.index).padStart(3));
	const label = selected
		? theme.style("strong", theme.fg("accent", truncate(row.section.label, cols.label)))
		: theme.fg("text", truncate(row.section.label, cols.label));
	if (width < WIDE_MIN) {
		const tokens = row.tokens === undefined ? "—" : formatNumber(row.tokens);
		const line = `${cursor} ${index} ${label}  ${theme.fg(presentation.color, presentation.letter)} ${theme.fg("text", tokens)} ${theme.fg("dim", shareOf(row, model))}`;
		if (!selected) return line;
		const origin = truncate(row.section.origin ?? "—", Math.max(8, width - 10));
		return `${line}\n    ${theme.fg("dim", origin)} · ${theme.fg("dim", gateDisplay(row.section.enabledBy).text)}`;
	}
	const gate = gateDisplay(row.section.enabledBy);
	const max = Math.max(...model.visibleRows().map(candidate => candidate.tokens ?? 0), 1);
	const labelText = truncate(row.section.label, cols.label).padEnd(cols.label);
	const originText = padTo(truncate(row.section.origin ?? "—", cols.origin), cols.origin);
	const kindText = padTo(truncate(presentation.word, cols.kind), cols.kind);
	const gateText = padTo(truncate(gate.text, cols.gate), cols.gate);
	return [
		cursor,
		index,
		selected ? theme.style("strong", theme.fg("accent", labelText)) : theme.fg("text", labelText),
		theme.fg(presentation.color, kindText),
		theme.fg("dim", originText),
		gate.switch ? theme.fg("accent", gateText) : theme.fg("dim", gateText),
		theme.fg(selected ? presentation.color : "text", tokensOf(row).padStart(cols.tokens)),
		theme.fg("dim", shareOf(row, model).padStart(cols.share)),
		tokenBar(theme, row.tokens ?? 0, max, cols.bar, presentation.color),
	].join(" ");
}

function tokensOf(row: { tokens?: number }): string {
	return row.tokens === undefined ? "—" : formatNumber(row.tokens);
}

function shareOf(row: { tokens?: number }, model: SystemPromptViewerModel): string {
	if (row.tokens === undefined || !model.data.totalTokens) return "—";
	return `${((row.tokens / model.data.totalTokens) * 100).toFixed(1)}%`;
}

/** Selected-row detail strip: full origin, gate, range, and a two-line preview. */
function detailStrip(theme: Theme, model: SystemPromptViewerModel, width: number): string[] {
	const row = model.selected();
	if (!row) return [];
	const gate = gateDisplay(row.section.enabledBy);
	const preview = row.text
		.split("\n")
		.slice(0, 2)
		.map(line => truncate(line, width - 4));
	return [
		theme.fg("dim", `origin     ${truncate(row.section.origin ?? "—", width - 14)}`),
		theme.fg(gate.switch ? "accent" : "dim", `enabled by ${truncate(gate.text, width - 14)}`),
		theme.fg(
			"dim",
			`block ${row.section.block + 1} · chars ${formatNumber(row.section.start)}–${formatNumber(row.section.end)} · ${formatNumber(row.text.length)} chars`,
		),
		...preview.map(line => theme.fg("dim", line)),
	];
}

function listBody(theme: Theme, model: SystemPromptViewerModel, width: number, height: number): string[] {
	const rows = model.visibleRows();
	if (rows.length === 0) {
		const message = `No sections match "${model.query}"`;
		const pad = Math.max(0, Math.floor((width - message.length) / 2));
		return ["", theme.fg("dim", `${" ".repeat(pad)}${message}`)];
	}
	const wide = width >= WIDE_MIN;
	const lines: string[] = [];
	const meter = meterLine(theme, model, width);
	if (meter) lines.push(truncate(meter, width));
	if (wide) {
		lines.push(truncate(theme.fg("dim", chips(model)), width));
		const cols = columns(width);
		lines.push(
			theme.fg(
				"dim",
				[
					"  #".padEnd(cols.index + 2),
					"Section".padEnd(cols.label),
					"Kind".padEnd(cols.kind),
					"Origin".padEnd(cols.origin),
					"Enabled by".padEnd(cols.gate),
					"Tokens".padStart(cols.tokens),
					"Share".padStart(cols.share + 1),
				].join(" "),
			),
		);
	}
	const grouped = model.grouped
		? [...rows].sort((a, b) => a.section.kind.localeCompare(b.section.kind) || a.index - b.index)
		: rows;
	let lastKind: string | undefined;
	const windowAt = model.selectedId
		? Math.max(
				0,
				grouped.findIndex(row => row.section.id === model.selectedId),
			)
		: 0;
	const visibleCount = Math.max(1, height - lines.length - (wide && height >= DETAIL_MIN_ROWS ? 6 : 0));
	const start = Math.max(0, Math.min(windowAt - Math.floor(visibleCount / 2), grouped.length - visibleCount));
	const end = Math.min(grouped.length, start + visibleCount);
	if (start > 0) lines.push(theme.fg("dim", `  ↑ ${start} more`));
	for (const [position, row] of grouped.entries()) {
		if (position < start || position >= end) continue;
		if (model.grouped && row.section.kind !== lastKind) {
			lastKind = row.section.kind;
			lines.push(
				groupHeader(
					theme,
					row.section.kind,
					grouped.filter(candidate => candidate.section.kind === row.section.kind),
				),
			);
		}
		lines.push(rowLine(theme, model, row, model.selectedId === row.section.id, width));
	}
	if (end < grouped.length) lines.push(theme.fg("dim", `  ↓ ${grouped.length - end} more`));
	if (wide && height >= DETAIL_MIN_ROWS) lines.push("", ...detailStrip(theme, model, width));
	return lines.slice(0, height);
}

/** Highlight one already-styled line's query hits: plain text split, hits in warning. */
function highlight(theme: Theme, line: string, query: string): string {
	if (!query) return line;
	const plain = line.replace(/\[[0-9;]*m/g, "");
	if (!plain.toLowerCase().includes(query.toLowerCase())) return line;
	const parts: string[] = [];
	let rest = plain;
	while (rest) {
		const at = rest.toLowerCase().indexOf(query.toLowerCase());
		if (at < 0) {
			parts.push(theme.fg("dim", rest));
			break;
		}
		if (at > 0) parts.push(theme.fg("dim", rest.slice(0, at)));
		parts.push(theme.style("strong", theme.fg("warning", rest.slice(at, at + query.length))));
		rest = rest.slice(at + query.length);
	}
	return parts.join("");
}

/** Body lines for the section/full states with metadata header and scrollbar. */
function textBody(
	theme: Theme,
	model: SystemPromptViewerModel,
	width: number,
	height: number,
	full: boolean,
): string[] {
	const row = model.selected();
	const contentWidth = Math.max(8, width - 1);
	const lines: string[] = [];
	if (!full && row) {
		const gate = gateDisplay(row.section.enabledBy);
		const presentation = kindPresentation(row.section.kind);
		lines.push(
			truncate(
				`${theme.style("strong", theme.fg(presentation.color, row.section.label))}  ${theme.fg(presentation.color, presentation.word)}`,
				contentWidth,
			),
			theme.fg("dim", `origin     ${truncate(row.section.origin ?? "—", contentWidth)}`),
			theme.fg(gate.switch ? "accent" : "dim", `gate       ${truncate(gate.text, contentWidth)}`),
			theme.fg(
				"dim",
				`range      block ${row.section.block + 1} · chars ${formatNumber(row.section.start)}–${formatNumber(row.section.end)} · ${formatNumber(row.text.length)} chars`,
			),
			"",
		);
		for (const item of row.items) {
			const itemTokens = item.tokens === undefined ? "—" : formatNumber(item.tokens);
			lines.push(
				theme.fg(
					"dim",
					`· ${truncate(item.label, Math.max(8, contentWidth - 30))} (${item.kind}, ${itemTokens} tok)`,
				),
			);
		}
		if (row.items.length > 0) lines.push("");
	}
	const body = model.bodyLines(width).map(line => highlight(theme, line, model.query));
	// Scroll keys leave the tree unbuilt: this read is what repaints on scroll.
	void model.nativeScroll;
	const total = lines.length + body.length;
	model.textOffset = Math.max(0, Math.min(model.textOffset, Math.max(0, total - height)));
	const window = body.slice(
		Math.max(0, model.textOffset - lines.length),
		Math.max(0, model.textOffset - lines.length) + height,
	);
	return [...lines.slice(0, height), ...window].slice(0, height);
}

function hints(model: SystemPromptViewerModel): string {
	const movement = model.state === "list" ? "select" : "scroll";
	const base = [
		`${selectNavGlyphs()} ${movement}`,
		model.state === "list" && `${bindingGlyph("tui.select.confirm", "enter")} open`,
		model.state !== "list" && "[ ] section · n/N match",
		"/ search · s sort · g group · k kind · f full · y copy · Y report · e export",
		"? more",
		model.state !== "list" && `${bindingGlyph("tui.select.cancel", "escape")} back`,
		model.state === "list" && `${bindingGlyph("tui.select.cancel", "escape")} close`,
	].filter(Boolean);
	if (model.expandedHints) return base.join(" · ");
	return base.slice(0, 5).join(" · ");
}

defineRolePainter("col", "omp.systemprompt", (node, cx): Block => {
	const theme = cx.theme;
	const model = termOf<{ model: SystemPromptViewerModel }>(node).model;
	if (!model || cx.width < 6) return EMPTY_BLOCK;
	const width = cx.width - 4;
	const terminalRows = Math.max(1, model.terminalRows());
	let content: string[];
	if (model.error) {
		content = [
			wrap(theme.fg("error", `System prompt view failed: ${model.error}`), width).join("\n"),
			"",
			theme.fg("dim", "The failure was logged; esc closes."),
		];
	} else {
		const body =
			model.state === "list"
				? listBody(theme, model, width, Math.max(1, model.bodyRows()))
				: textBody(theme, model, width, Math.max(1, model.bodyRows()), model.state === "full");
		content = [...body, "\u0000", truncate(theme.fg("dim", hints(model)), width)];
	}
	const rows = boxRows(theme, model.head(), content, cx.width);
	const box = theme.symbols.box;
	const ruleAt = rows.findIndex(row => row.includes("\u0000"));
	rows[ruleAt] = theme.fg("border", `${box.teeRight}${box.horizontal.repeat(cx.width - 2)}${box.teeLeft}`);
	if (terminalRows >= 4) return { rows };
	if (terminalRows === 3) return { rows: [rows[0]!, rows.at(-2)!, rows.at(-1)!] };
	return { rows: terminalRows === 2 ? [rows[0]!, rows.at(-1)!] : [rows.at(-1)!] };
});
