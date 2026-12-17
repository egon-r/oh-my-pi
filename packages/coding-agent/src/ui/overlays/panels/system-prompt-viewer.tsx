/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `/systemprompt`: the built system prompt's provenance. Three states — a
 * section list (index, kind, origin, enabled-by, tokens, share + bar, with a
 * stacked meter on top), one section's full text, and the whole prompt (`f`).
 * Sort (`s`), group by kind (`g`), kind filter (`k`), search (`/`, n/N),
 * prev/next section (`[` `]`), copy (`y`/`Y`), export (`e`).
 *
 * {@link SystemPromptViewerModel} holds the navigation; all display text is
 * pre-sanitized and pre-wrapped in cached bodies, so key handlers only move
 * offsets. A terminal painter (`ui/styles/panels/system-prompt-viewer.ts`)
 * renders the same model natively.
 */
import { type Accessor, type JSXNode, type ScrollRequest, signal, untrack } from "@oh-my-pi/pi-tui";
import { wrap } from "@oh-my-pi/pi-tui/text/width";
import { formatNumber } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { listKeyId } from "../../../config/keybindings/matchers";
import {
	type SystemPromptReportOptions,
	type SystemPromptView,
	type SystemPromptViewRow,
	buildSystemPromptReportText,
} from "../../../session/system-prompt-view";
import { ActionButton } from "./common";
import { bindingGlyph, selectNavGlyphs } from "../../styles/panels/common";

// ─── Presentation ───────────────────────────────────────────────────────────

/** Kind color and compact labels; letters for the narrow layout. */
export const SYSTEM_PROMPT_KIND: Readonly<
	Record<string, { readonly color: string; readonly letter: string; readonly word: string }>
> = {
	"template-section": { color: "accent", letter: "T", word: "template" },
	"instruction-files": { color: "muted", letter: "F", word: "files" },
	skills: { color: "success", letter: "S", word: "skills" },
	append: { color: "customMessageLabel", letter: "A", word: "append" },
	"mcp-instructions": { color: "warning", letter: "M", word: "mcp" },
	memory: { color: "userMessageText", letter: "Y", word: "memory" },
	tools: { color: "warning", letter: "O", word: "tools" },
	"tool-commands": { color: "warning", letter: "O", word: "commands" },
	env: { color: "dim", letter: "E", word: "env" },
	guidelines: { color: "dim", letter: "G", word: "notice" },
	"custom-template": { color: "customMessageLabel", letter: "C", word: "custom" },
};

/** Kind color and compact labels; letters for the narrow layout. */
export function kindPresentation(kind: string): { color: string; letter: string; word: string } {
	return SYSTEM_PROMPT_KIND[kind] ?? { color: "dim", letter: "?", word: kind };
}

/** The gate as the user reads it: actionable switches in accent, prose dim, absent `—`. */
export function gateDisplay(enabledBy: string | undefined): { readonly text: string; readonly switch: boolean } {
	if (!enabledBy) return { text: "—", switch: false };
	if (enabledBy === "always") return { text: "always on", switch: false };
	if (enabledBy.startsWith("setting:") || enabledBy.startsWith("flag:") || enabledBy.startsWith("tool:")) {
		return { text: enabledBy, switch: true };
	}
	return { text: enabledBy, switch: false };
}

/** Copy/export/report sink the controller injects; the model only produces text. */
export interface SystemPromptViewerIo {
	readonly onCopy?: (text: string, label: string) => void;
	readonly onExport?: (text: string) => void;
}

export interface SystemPromptViewerTerminal {
	columns?: Accessor<number | undefined>;
}

// ─── Model ──────────────────────────────────────────────────────────────────

const SEARCHABLE = /^[a-zA-Z0-9 ._:/\\-]$/;
/** Keys that only scroll an open body: repaint comes from the scroll signal, not `touch()`. */
const SCROLL_KEYS: Readonly<Record<string, true>> = {
	up: true,
	down: true,
	pageUp: true,
	pageDown: true,
	home: true,
	end: true,
	n: true,
	N: true,
};

/** Whole-prompt export payload: provenance report followed by the full text. */
function exportPayload(view: SystemPromptView): string {
	return `${buildSystemPromptReportText(view)}\n\n# Full prompt\n\n${view.promptText}`;
}

export class SystemPromptViewerModel {
	readonly rev = signal(0);
	state: "list" | "section" | "full" = "list";
	/** Set when the view data could not be built; the UI shows it with Close only. */
	readonly error: string | undefined;
	selectedId: string | undefined;
	textOffset = 0;
	filter: string | "all" = "all";
	query = "";
	searching = false;
	searchDraft = "";
	sort: "order" | "tokens" = "order";
	grouped = false;
	expandedHints = false;
	readonly #nativeScroll = signal<ScrollRequest>({ by: "start", n: 0 });
	/** Pre-wrapped body lines, cached per (state, section id, width): key handlers never re-wrap. */
	readonly #lines = new Map<string, readonly string[]>();

	constructor(
		readonly data: SystemPromptView,
		readonly terminalRows: Accessor<number>,
		readonly onClose: () => void,
		readonly terminal: SystemPromptViewerTerminal = {},
		readonly io: SystemPromptViewerIo = {},
		error?: string,
	) {
		this.error = error;
		this.selectedId = this.data.rows[0]?.section.id;
	}

	/** An error-only model: body shows `error`, keys just close. */
	static forError(
		error: string,
		terminalRows: Accessor<number>,
		onClose: () => void,
		terminal: SystemPromptViewerTerminal = {},
	): SystemPromptViewerModel {
		return new SystemPromptViewerModel(
			{
				modelLabel: "—",
				rows: [],
				totalTokens: undefined,
				totalChars: 0,
				blockCount: 0,
				unsectioned: [],
				notices: [],
				promptText: "",
			},
			terminalRows,
			onClose,
			terminal,
			{},
			error,
		);
	}

	touch(): void {
		this.rev.set(untrack(this.rev) + 1);
	}

	get nativeScroll(): ScrollRequest {
		return this.#nativeScroll();
	}

	#scroll(by: ScrollRequest["by"]): void {
		this.#nativeScroll.update(previous => ({ by, n: previous.n + 1 }));
	}

	/** Rows for the list, filter and sort applied; document order preserved within a sort tier. */
	visibleRows(): readonly SystemPromptViewRow[] {
		const query = this.query.toLowerCase();
		const rows = this.data.rows.filter(row => {
			if (this.filter !== "all" && row.section.kind !== this.filter) return false;
			if (!query) return true;
			const { kind } = row.section;
			return (
				row.section.label.toLowerCase().includes(query) ||
				kind.toLowerCase().includes(query) ||
				(row.section.origin ?? "").toLowerCase().includes(query) ||
				(row.section.enabledBy ?? "").toLowerCase().includes(query) ||
				row.text.toLowerCase().includes(query)
			);
		});
		if (this.sort === "tokens") {
			return [...rows].sort((a, b) => (b.tokens ?? 0) - (a.tokens ?? 0) || a.index - b.index);
		}
		return rows;
	}

	selected(): SystemPromptViewRow | undefined {
		const rows = this.visibleRows();
		return rows.find(row => row.section.id === this.selectedId) ?? rows[0];
	}

	filteredTokens(): number | undefined {
		if (this.data.totalTokens === undefined) return undefined;
		let tokens = 0;
		for (const row of this.visibleRows()) tokens += row.tokens ?? 0;
		return tokens;
	}

	/** Body rows for the current terminal height (list and text share the budget). */
	bodyRows(): number {
		return Math.max(1, this.terminalRows() - 6);
	}

	/** Pre-wrapped lines for the open body. `width` from the painter; the cache absorbs reflows. */
	bodyLines(width: number): readonly string[] {
		const key =
			this.state === "full"
				? `full:${width}`
				: this.state === "section"
					? `section:${this.selectedId}:${width}`
					: "";
		if (!key) return [];
		const cached = this.#lines.get(key);
		if (cached) return cached;
		const lines = this.state === "full" ? this.#fullLines(width) : this.#sectionLines(this.selected()!, width);
		this.#lines.set(key, lines);
		return lines;
	}

	#wrapBody(text: string, width: number): string[] {
		return text.split("\n").flatMap(line => (line ? wrap(line, width) : [""]));
	}

	#sectionLines(row: SystemPromptViewRow, width: number): readonly string[] {
		const contentWidth = Math.max(8, width - 2);
		return this.#wrapBody(row.text, contentWidth);
	}

	#fullLines(width: number): readonly string[] {
		const contentWidth = Math.max(8, width - 4);
		const lines: string[] = [];
		let lastBlock = -1;
		for (const row of this.data.rows) {
			if (row.section.block !== lastBlock) {
				lastBlock = row.section.block;
				lines.push(`══ block ${lastBlock + 1}/${this.data.blockCount} ══`, "");
			}
			const tokens = row.tokens === undefined ? "—" : `${formatNumber(row.tokens)} tok`;
			lines.push(`── ${row.index} ${row.section.label} · ${tokens} ──`);
			lines.push(...this.#wrapBody(row.text, contentWidth));
			lines.push("");
		}
		for (const block of this.data.unsectioned) {
			lines.push(`══ block ${block.block + 1}/${this.data.blockCount} (no provenance) ══`, "");
		}
		return lines;
	}

	/** Line indexes of search matches in the open body (section/full only). */
	matchLines(): readonly number[] {
		const query = this.query.toLowerCase();
		if (!query || this.state === "list") return [];
		return this.bodyLines(this.#paintWidth()).reduce<number[]>((matches, line, index) => {
			if (line.toLowerCase().includes(query)) matches.push(index);
			return matches;
		}, []);
	}

	#paintWidth(): number {
		return Math.max(8, (this.terminal.columns?.() ?? 120) - 4);
	}

	activate(): void {
		if (this.state !== "list") return;
		const selected = this.selected();
		if (!selected) return;
		this.selectedId = selected.section.id;
		this.textOffset = 0;
		this.state = "section";
		this.#scroll("start");
	}

	openFull(): void {
		if (this.state !== "list") return;
		this.textOffset = 0;
		this.state = "full";
		this.#scroll("start");
	}

	back(): void {
		if (this.searching) {
			this.cancelSearch();
			return;
		}
		// Escape clears an active search first, then closes (§11).
		if (this.query) {
			this.query = "";
			this.touch();
			return;
		}
		if (this.state !== "list") {
			this.state = "list";
			return;
		}
		this.onClose();
	}

	/** Jump to the previous/next section in document order (also switches the section view). */
	jumpSection(delta: -1 | 1): void {
		if (this.state === "list") return;
		const rows = this.data.rows;
		const at = rows.findIndex(row => row.section.id === this.selectedId);
		const next = rows[at + delta] ?? (delta < 0 ? rows[0] : rows.at(-1));
		if (!next) return;
		this.selectedId = next.section.id;
		this.textOffset = 0;
		this.state = "section";
		this.#scroll("start");
	}

	navigate(delta: -1 | 1): void {
		if (this.state !== "list") {
			this.textOffset = Math.max(0, this.textOffset + delta);
			this.#scroll(delta > 0 ? "line-down" : "line-up");
			return;
		}
		const rows = this.visibleRows();
		if (rows.length === 0) return;
		const at = rows.findIndex(row => row.section.id === this.selectedId);
		const next = rows[at + delta] ?? (delta < 0 ? rows[0] : rows.at(-1));
		if (next) this.selectedId = next.section.id;
	}

	jumpMatch(direction: -1 | 1): void {
		const query = this.query.toLowerCase();
		if (!query) return;
		if (this.state === "list") {
			const rows = this.visibleRows();
			if (rows.length === 0) return;
			const at = rows.findIndex(row => row.section.id === this.selectedId);
			for (let step = 1; step <= rows.length; step += 1) {
				const row = rows[(at + direction * step + step * rows.length) % rows.length];
				if (row && this.#rowMatches(row)) {
					this.selectedId = row.section.id;
					break;
				}
			}
			return;
		}
		const matches = this.matchLines();
		if (matches.length === 0) return;
		const at = matches.findIndex(line => line >= this.textOffset);
		const next =
			direction > 0
				? (matches.find(line => line > this.textOffset) ?? matches[0]!)
				: (matches[at - 1] ?? matches.at(-1)!);
		this.textOffset = Math.max(0, next);
		this.#scroll(direction > 0 ? "line-down" : "line-up");
	}

	#rowMatches(row: SystemPromptViewRow): boolean {
		const query = this.query.toLowerCase();
		if (!query) return true;
		return (
			row.section.label.toLowerCase().includes(query) ||
			row.section.kind.toLowerCase().includes(query) ||
			(row.section.origin ?? "").toLowerCase().includes(query) ||
			(row.section.enabledBy ?? "").toLowerCase().includes(query) ||
			row.text.toLowerCase().includes(query)
		);
	}

	page(direction: -1 | 1): void {
		if (this.state === "list") return;
		this.textOffset = Math.max(0, this.textOffset + direction * Math.max(1, this.bodyRows() - 1));
		this.#scroll(direction > 0 ? "page-down" : "page-up");
	}

	jumpEdge(edge: "start" | "end"): void {
		if (this.state !== "list") {
			const total = this.bodyLines(this.#paintWidth()).length;
			this.textOffset = edge === "start" ? 0 : Math.max(0, total - this.bodyRows());
			this.#scroll(edge === "start" ? "start" : "end");
			return;
		}
		const rows = this.visibleRows();
		if (rows.length === 0) return;
		this.selectedId = (edge === "start" ? rows[0] : rows.at(-1))!.section.id;
	}

	startSearch(): void {
		this.searching = true;
		this.searchDraft = this.query;
	}

	cancelSearch(): void {
		this.searching = false;
		this.searchDraft = "";
	}

	commitSearch(): void {
		this.query = this.searchDraft.trim();
		this.searching = false;
		this.searchDraft = "";
		if (this.query) this.jumpMatch(1);
	}

	/** Append one character to the draft search; false when `id` is not a search character. */
	typeSearch(id: string): boolean {
		if (id === "backspace" || id === "delete") {
			this.searchDraft = this.searchDraft.slice(0, -1);
			return true;
		}
		if (!SEARCHABLE.test(id) || id.length !== 1) return false;
		this.searchDraft += id;
		return true;
	}

	cycleKind(): void {
		const kinds = ["all", ...new Set(this.data.rows.map(row => row.section.kind))];
		const at = kinds.indexOf(this.filter);
		this.filter = kinds[(at + 1) % kinds.length]!;
		if (this.filter !== "all" && !this.visibleRows().some(row => row.section.id === this.selectedId)) {
			this.selectedId = this.visibleRows()[0]?.section.id;
		}
	}

	toggleSort(): void {
		this.sort = this.sort === "order" ? "tokens" : "order";
	}

	toggleGroup(): void {
		this.grouped = !this.grouped;
	}

	/** Text a `y` press copies: whole prompt on list/full, the open section on section. */
	copyText(): string {
		if (this.state === "section") return this.selected()?.text ?? this.data.promptText;
		return this.data.promptText;
	}

	provenanceText(options: SystemPromptReportOptions = {}): string {
		return buildSystemPromptReportText(this.data, options);
	}

	/** Text an `e` press exports: the provenance report followed by the full prompt. */
	exportText(): string {
		return exportPayload(this.data);
	}

	head(): string {
		if (this.error) return "System prompt · error";
		if (this.state === "section") {
			const row = this.selected();
			const tokens = row?.tokens === undefined ? "—" : formatNumber(row.tokens);
			const share = this.#share(row);
			return `${row?.index ?? "?"} ${row?.section.label ?? ""} · ${row?.section.kind ?? ""} · ${tokens} tokens${share}`;
		}
		const tokens = this.data.totalTokens === undefined ? "—" : formatNumber(this.data.totalTokens);
		return this.state === "full"
			? `Full prompt · ${this.data.modelLabel} · ${tokens} tokens`
			: `System prompt · ${this.data.modelLabel} · ${this.data.rows.length} sections · ${tokens} tokens`;
	}

	#share(row: SystemPromptViewRow | undefined): string {
		if (!row || row.tokens === undefined || !this.data.totalTokens) return "";
		return ` · ${((row.tokens / this.data.totalTokens) * 100).toFixed(1)}%`;
	}

	key(id: string): boolean {
		if (this.error) {
			if (id === "escape" || id === "enter") this.onClose();
			return true;
		}
		const fromState = this.state;
		if (this.searching) {
			if (id === "escape") this.cancelSearch();
			else if (id === "enter") this.commitSearch();
			else if (!this.typeSearch(id)) this.cancelSearch();
			this.touch();
			return true;
		}
		switch (listKeyId(id)) {
			case "escape":
				this.back();
				break;
			case "enter":
				this.activate();
				break;
			case "up":
				this.navigate(-1);
				break;
			case "down":
				this.navigate(1);
				break;
			case "pageUp":
				this.page(-1);
				break;
			case "pageDown":
				this.page(1);
				break;
			case "home":
				this.jumpEdge("start");
				break;
			case "end":
				this.jumpEdge("end");
				break;
			case "backspace":
			case "delete":
				if (this.query) {
					this.query = this.query.slice(0, -1);
					break;
				}
				return true;
			default:
				if (this.#handleLetter(id)) break;
				return true;
		}
		// View changes rebuild the tree; scrolling only moves the offset (the
		// painter and the scroll node read the signal instead). Everything else
		// (sort, filter, group, search, hints) mutates plain fields the painter
		// reads, so it must bump `rev` to repaint.
		const scrollOnly = fromState === this.state && fromState !== "list" && SCROLL_KEYS[listKeyId(id)] === true;
		if (!scrollOnly) this.touch();
		return true;
	}

	#handleLetter(id: string): boolean {
		switch (id) {
			case "/":
				this.startSearch();
				return true;
			case "n":
				this.jumpMatch(1);
				return true;
			case "N":
				this.jumpMatch(-1);
				return true;
			case "s":
				this.toggleSort();
				return true;
			case "g":
				this.toggleGroup();
				return true;
			case "k":
				this.cycleKind();
				return true;
			case "f":
				this.openFull();
				return true;
			case "[":
				this.jumpSection(-1);
				return true;
			case "]":
				this.jumpSection(1);
				return true;
			case "y":
				this.io.onCopy?.(this.copyText(), this.state === "section" ? "Section" : "Prompt");
				return true;
			case "Y":
				this.io.onCopy?.(this.provenanceText(), "Provenance report");
				return true;
			case "e":
				this.io.onExport?.(this.exportText());
				return true;
			case "?":
				this.expandedHints = !this.expandedHints;
				return true;
			default:
				return false;
		}
	}
}

// ─── Native tree ────────────────────────────────────────────────────────────

const NATIVE_COLS = 80;
const WIDE_COLS = 100;

function percentString(tokens: number | undefined, total: number | undefined): string {
	if (tokens === undefined || !total) return "—";
	return `${((tokens / total) * 100).toFixed(1)}%`;
}

function chipsLine(model: SystemPromptViewerModel): string {
	const search = model.searching ? ` typing "${model.searchDraft}"` : model.query ? `"${model.query}"` : "—";
	return `Sort: ${model.sort} · Group: ${model.grouped ? "kind" : "off"} · Filter: ${model.filter} · Search: ${search}`;
}

function ListBody(props: { readonly model: SystemPromptViewerModel }): JSXNode {
	const { model } = props;
	const rows = model.visibleRows();
	const wide = (model.terminal.columns?.() ?? NATIVE_COLS) >= WIDE_COLS;
	const choose = (item: string, activate: boolean): void => {
		if (!rows.find(row => row.section.id === item)) return;
		model.selectedId = item;
		if (activate) model.activate();
		model.touch();
	};
	return (
		<col key="list" grow={1} min={{ h: 0 }}>
			<text wrap="none" spans={[{ s: "dim", t: chipsLine(model) }]} />
			{model.query && rows.length !== model.data.rows.length ? (
				<text
					wrap="none"
					spans={[
						{
							s: "dim",
							t: `showing ${rows.length}/${model.data.rows.length} · ${formatNumber(model.filteredTokens() ?? 0)} tok`,
						},
					]}
				/>
			) : undefined}
			<list
				key="sections"
				actions={{ click: "select", dblclick: "activate" }}
				onSelect={item => choose(item, false)}
				onActivate={item => choose(item, true)}
				selected={model.selectedId ?? null}
				grow={1}
				min={{ h: 0 }}
				max={{ lines: Math.max(1, model.bodyRows()) }}
			>
				{rows.map(row => {
					const presentation = kindPresentation(row.section.kind);
					const selected = model.selectedId === row.section.id;
					const label = `${row.index} ${row.section.label}`;
					const gate = gateDisplay(row.section.enabledBy);
					const value = wide
						? [
								{ s: presentation.color, t: presentation.word.padEnd(9) },
								{ s: "dim", t: (row.section.origin ?? "—").slice(0, 34) },
								{ s: gate.switch ? "accent" : "dim", t: gate.text.slice(0, 28) },
								{ t: formatNumber(row.tokens ?? 0) },
								{ s: "dim", t: `  ${percentString(row.tokens, model.data.totalTokens)}` },
							]
						: [
								{ s: presentation.color, t: presentation.letter },
								{ t: ` ${formatNumber(row.tokens ?? 0)}` },
								{ s: "dim", t: ` ${percentString(row.tokens, model.data.totalTokens)}` },
							];
					return (
						<item
							key={row.section.id}
							label={[
								{ s: presentation.color, t: `${presentation.letter} ` },
								selected ? { s: "accent strong", t: label } : { t: label },
							]}
							value={selected ? [{ s: "accent", t: value.map(span => span.t).join(" ") }] : value}
							reveal={selected ? { at: "nearest", n: 0 } : undefined}
						/>
					);
				})}
			</list>
			{rows.length === 0 && <text wrap="word" spans={[{ s: "dim", t: `No sections match "${model.query}"` }]} />}
			{wide && <DetailStrip model={model} />}
			{model.data.notices.map(notice => (
				<text wrap="word" spans={[{ s: "dim", t: notice }]} />
			))}
		</col>
	);
}

function DetailStrip(props: { readonly model: SystemPromptViewerModel }): JSXNode {
	const { model } = props;
	const row = model.selected();
	if (!row) return undefined;
	const gate = gateDisplay(row.section.enabledBy);
	const preview = row.text.split("\n").slice(0, 2).join(" ⏎ ");
	return (
		<col key="detail" gap="none">
			<text wrap="none" spans={[{ s: "dim", t: `origin    ${row.section.origin ?? "—"}` }]} />
			<text wrap="none" spans={[{ s: "dim", t: `enabled by ${gate.text}` }]} />
			<text
				wrap="none"
				spans={[
					{
						s: "dim",
						t: `block ${row.section.block + 1} · chars ${formatNumber(row.section.start)}–${formatNumber(row.section.end)} · ${formatNumber(row.text.length)} chars`,
					},
				]}
			/>
			<text wrap="none" lines={1} spans={[{ s: "dim", t: preview.slice(0, 160) }]} />
		</col>
	);
}

function TextView(props: { readonly model: SystemPromptViewerModel; readonly full: boolean }): JSXNode {
	const { model, full } = props;
	const row = model.selected();
	const width = Math.max(20, (model.terminal.columns?.() ?? NATIVE_COLS) - 4);
	if (!full && !row) {
		model.state = "list";
		model.touch();
		return <text spans={[{ s: "warning", t: "Section unavailable." }]} />;
	}
	const header: JSXNode[] = [];
	if (!full && row) {
		const gate = gateDisplay(row.section.enabledBy);
		header.push(
			<text wrap="none" spans={[{ s: "dim", t: `origin     ${row.section.origin ?? "—"}` }]} />,
			<text wrap="none" spans={[{ s: gate.switch ? "accent" : "dim", t: `gate      ${gate.text}` }]} />,
			<text
				wrap="none"
				spans={[
					{
						s: "dim",
						t: `range     block ${row.section.block + 1} · chars ${formatNumber(row.section.start)}–${formatNumber(row.section.end)} · ${formatNumber(row.text.length)} chars`,
					},
				]}
			/>,
		);
	}
	// Pre-wrapped lines: no giant unwrapped text node, no per-frame re-wrap.
	const lines = model.bodyLines(width);
	return [
		<col key="meta">{header}</col>,
		<col key={`body-${model.selectedId ?? "full"}`} scroll={() => model.nativeScroll} grow={1} min={{ h: 0 }}>
			<text text={lines.join("\n")} />
		</col>,
	];
}

/** The native sheet's title (Tern styles by role; this is the fallback text). */
export function systemPromptHead(model: SystemPromptViewerModel): TspSpan[] {
	return [
		{ t: "System prompt", s: "strong" },
		{ t: ` · ${model.head()}`, s: "muted" },
	];
}

export interface SystemPromptViewerProps {
	readonly model: SystemPromptViewerModel;
}

function footerHints(model: SystemPromptViewerModel): string {
	const movement = model.state === "list" ? "select" : "scroll";
	const base = [
		`${selectNavGlyphs()} ${movement}`,
		model.state === "list" && `${bindingGlyph("tui.select.confirm", "enter")} open`,
		model.state !== "list" && "[ ] section",
		"/ search · s sort · g group · k kind · f full · y copy · Y report · e export",
		model.state !== "list" && `${bindingGlyph("tui.select.cancel", "escape")} back`,
		model.state === "list" && `${bindingGlyph("tui.select.cancel", "escape")} close`,
	].filter(Boolean);
	if (model.expandedHints) return base.join(" · ");
	return base.slice(0, 4).join(" · ");
}

export function SystemPromptViewer(props: SystemPromptViewerProps): JSXNode {
	const { model } = props;
	return () => {
		model.rev();
		model.terminalRows();
		model.terminal.columns?.();
		return untrack(() => {
			const state = model.state;
			if (model.error) {
				return (
					<col role="omp.systemprompt" gap="sm">
						<text wrap="word" spans={[{ s: "error", t: `System prompt view failed: ${model.error}` }]} />
						<text
							wrap="word"
							spans={[{ s: "dim", t: "The failure was logged; Close returns to the transcript." }]}
						/>
						<row key="actions" role="omp.actions" align="center" gap="sm">
							<spacer grow={1} />
							<ActionButton id="close" label="Close" title="Close" />
						</row>
					</col>
				);
			}
			const body =
				state === "list" ? <ListBody model={model} /> : <TextView model={model} full={state === "full"} />;
			return (
				<col
					role="omp.systemprompt"
					grow={state === "list" ? 1 : undefined}
					min={state === "list" ? { h: 0 } : undefined}
					term={{ model, rev: untrack(model.rev) }}
					onAction={act => {
						if (act === "close") model.onClose();
						else if (act === "back") model.back();
						model.touch();
					}}
				>
					{body}
					<row key="hints" role="omp.overlay.hints">
						<text wrap="none" spans={[{ s: "dim", t: footerHints(model) }]} />
					</row>
					<row key="actions" role="omp.actions" align="center" gap="sm">
						<spacer grow={1} />
						{state !== "list" && <ActionButton id="back" label="Back" title="Back" />}
						<ActionButton id="close" label="Close" title="Close" />
					</row>
				</col>
			);
		});
	};
}
