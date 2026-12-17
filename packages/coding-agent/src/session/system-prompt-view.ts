/**
 * `/systemprompt` display view: adapts the built prompt's provenance (see
 * `system-prompt-provenance.ts`) into display rows with sanitized text and
 * token counts, and renders the plain-text report shared by ACP/RPC runs and
 * the overlay's copy/export actions.
 */
import type { Tokenizer } from "@oh-my-pi/pi-agent-core";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { shortenEmbeddedPaths, shortenPath } from "../utils/render-utils";
import { replaceTabs } from "../utils/text-width";
import type { AgentSession } from "./agent-session";
import { claimPromptSources, type SystemPromptSection } from "./context-usage";

/** One instruction-file/skill source nested inside a section. */
export interface SystemPromptViewItem {
	readonly label: string;
	readonly path?: string;
	readonly kind: string;
	readonly tokens?: number;
}

/** One display row: a section with its sanitized text and token count. */
export interface SystemPromptViewRow {
	/** 1-based position in document order. */
	readonly index: number;
	readonly section: SystemPromptSection;
	/** Section text, tabs replaced and control characters sanitized. */
	readonly text: string;
	readonly tokens: number | undefined;
	readonly items: readonly SystemPromptViewItem[];
}

export interface SystemPromptView {
	readonly modelLabel: string;
	readonly rows: readonly SystemPromptViewRow[];
	/** `undefined` when a token count failed; rows then show `—` instead of numbers. */
	readonly totalTokens: number | undefined;
	readonly totalChars: number;
	readonly blockCount: number;
	/** Blocks without provenance (pre-built prompts), with their token counts. */
	readonly unsectioned: readonly { readonly block: number; readonly tokens?: number }[];
	readonly notices: readonly string[];
	/** Whole prompt, sanitized; blocks joined with a blank line. */
	readonly promptText: string;
}

/** Sanitize once at view-build time; nothing downstream re-cleans prompt text. */
function sanitizePromptText(text: string): string {
	return shortenEmbeddedPaths(replaceTabs(sanitizeText(text.replace(/\r\n?/g, "\n"))));
}

function countSafe(tokenizer: Tokenizer, text: string): number | undefined {
	try {
		return tokenizer.countTokens(text);
	} catch {
		return undefined;
	}
}

/** Build the display view over the session's effective prompt. Never throws for absent data. */
export function buildSystemPromptView(session: AgentSession): SystemPromptView {
	const blocks = session.systemPrompt ?? [];
	const tokenizer = session.agent.tokenizer;
	const modelLabel = shortenPath(session.model?.name ?? session.model?.id ?? "no model");
	const { byBlock, left } = claimPromptSources(blocks, session.systemPromptSources);
	const notices: string[] = [];
	const rows: SystemPromptViewRow[] = [];
	const unsectioned: { block: number; tokens?: number }[] = [];
	let totalTokens = 0;
	let tokensFailed = false;
	const sections = [...(session.systemPromptSources?.sections ?? [])].sort(
		(a, b) => a.block - b.block || a.start - b.start,
	);
	for (const section of sections) {
		const raw = blocks[section.block] ?? "";
		const text = sanitizePromptText(raw.slice(section.start, section.end));
		const tokens = countSafe(tokenizer, text);
		if (tokens === undefined) tokensFailed = true;
		else totalTokens += tokens;
		const blockItems = byBlock.get(section.block) ?? [];
		const items = blockItems
			.filter(item => item.start >= section.start && item.end <= section.end)
			.map(item => {
				const itemText = sanitizePromptText(raw.slice(item.start, item.end));
				return {
					label: shortenPath(item.path ?? item.label),
					path: item.path,
					kind: item.kind,
					tokens: countSafe(tokenizer, itemText),
				};
			});
		rows.push({ index: rows.length + 1, section, text, tokens, items });
	}
	const promptText = sanitizePromptText(blocks.map(block => block ?? "").join("\n\n"));
	for (const [index, block] of blocks.entries()) {
		const text = block ?? "";
		if (!text) continue;
		if (sections.some(section => section.block === index)) continue;
		const tokens = countSafe(tokenizer, text);
		if (tokens === undefined) tokensFailed = true;
		else if (sections.length === 0) totalTokens += tokens;
		unsectioned.push({ block: index, tokens });
	}
	if (sections.length === 0 && blocks.length > 0) {
		notices.push("Provenance unavailable: the prompt was supplied pre-built (--system-prompt override or SDK).");
	}
	if (tokensFailed) notices.push("Token counting failed for at least one section; those counts show as —.");
	if (left.length > 0) {
		notices.push(
			`${left.length} instruction-file/skill source${left.length === 1 ? "" : "s"} left unattributed: the prompt changed after it was built.`,
		);
	}
	return {
		modelLabel,
		rows,
		totalTokens: tokensFailed ? undefined : totalTokens,
		totalChars: promptText.length,
		blockCount: blocks.length,
		unsectioned,
		notices,
		promptText,
	};
}

export interface SystemPromptReportOptions {
	/** Append every section's full text under a `=== <n> <label> … ===` header. */
	readonly full?: boolean;
	/** Only print section `n` (1-based). */
	readonly section?: number;
}

/** A gate string naming a switch the user can turn off (`setting:key`, `flag:--x`, `tool:name`). */
function gateSwitch(enabledBy: string | undefined): string | undefined {
	if (!enabledBy) return undefined;
	const setting = enabledBy.match(/^setting:([a-zA-Z0-9._,-]+)/);
	if (setting) return setting[1]!;
	const flag = enabledBy.match(/^flag:(--?[a-zA-Z0-9-]+)/);
	if (flag) return `omit ${flag[1]!}`;
	const tool = enabledBy.match(/^tool:([a-zA-Z0-9_-]+)/);
	if (tool) return `disable the ${tool[1]!} tool`;
	return undefined;
}

/** Human sentence for a section's gate, for the Disable hints block. */
function gateHint(enabledBy: string | undefined): string {
	if (!enabledBy || enabledBy === "always on") return "always on";
	if (enabledBy === "setting:personality") return "set personality=none";
	const setting = enabledBy.match(/^setting:([a-zA-Z0-9._,-]+)/);
	if (setting) {
		const keys = setting[1]!.split(",");
		return `set ${keys.join("=false or ")}=false`;
	}
	const gate = gateSwitch(enabledBy);
	return gate ?? enabledBy;
}

/**
 * The fixed-width plain-text report (§9): header totals, one padded row per
 * section, optional per-section full text (`full`), or a single section
 * (`section`).
 */
export function buildSystemPromptReportText(view: SystemPromptView, options: SystemPromptReportOptions = {}): string {
	const lines: string[] = [];
	const tokensLabel = view.totalTokens === undefined ? "—" : view.totalTokens.toLocaleString("en-US");
	if (options.section !== undefined) {
		const row = view.rows.find(candidate => candidate.index === options.section);
		if (!row) return `No section ${options.section}. Sections: ${view.rows.length}.`;
		return sectionReport(row, view);
	}
	lines.push(
		`System prompt — model ${view.modelLabel} · ${view.rows.length} section${view.rows.length === 1 ? "" : "s"} · ${tokensLabel} tokens · ${view.totalChars.toLocaleString("en-US")} chars · ${view.blockCount} block${view.blockCount === 1 ? "" : "s"}`,
	);
	if (view.rows.length === 0) {
		lines.push("", ...(view.notices.length > 0 ? view.notices : ["No provenance available for this prompt."]));
		for (const block of view.unsectioned) {
			lines.push(
				` -   ${block.tokens === undefined ? "—" : block.tokens.toLocaleString("en-US")} tokens (block ${block.block + 1}, no per-section provenance)`,
			);
		}
		return lines.join("\n");
	}
	lines.push("");
	lines.push(tableHeader());
	for (const row of view.rows) lines.push(tableRow(row, view));
	for (const block of view.unsectioned) {
		lines.push(
			` -   ${block.tokens === undefined ? "—" : block.tokens.toLocaleString("en-US")} tokens (block ${block.block + 1}, no per-section provenance)`,
		);
	}
	const hinted = view.rows.filter(row => gateSwitch(row.section.enabledBy) !== undefined);
	if (hinted.length > 0) {
		lines.push("", "Disable hints:");
		for (const row of hinted) {
			lines.push(
				`- ${row.section.label} (${row.tokens === undefined ? "—" : row.tokens.toLocaleString("en-US")} tok): ${gateHint(row.section.enabledBy)}`,
			);
		}
	}
	if (view.notices.length > 0) lines.push("", ...view.notices);
	if (options.full) {
		for (const row of view.rows) {
			lines.push("", sectionHeader(row), row.text);
		}
	}
	return lines.join("\n");
}

function sectionHeader(row: SystemPromptViewRow): string {
	const { section } = row;
	const tokens = row.tokens === undefined ? "—" : row.tokens.toLocaleString("en-US");
	return `=== ${row.index} ${section.label} [${section.kind}] block ${section.block + 1} chars ${section.start}-${section.end} · ${tokens} tokens ===`;
}

function sectionReport(row: SystemPromptViewRow, view: SystemPromptView): string {
	const lines = [sectionHeader(row)];
	if (row.section.origin) lines.push(`origin     ${row.section.origin}`);
	lines.push(`enabled-by ${row.section.enabledBy ?? "—"}`);
	for (const item of row.items) {
		lines.push(
			`  · ${item.label} [${item.kind}] ${item.tokens === undefined ? "—" : `${item.tokens.toLocaleString("en-US")} tokens`}`,
		);
	}
	lines.push("", ...view.notices, "", row.text);
	return lines.join("\n");
}

function tableHeader(): string {
	return [
		"#".padStart(2),
		"tokens".padStart(8),
		"share".padStart(8),
		"kind".padEnd(17),
		"section".padEnd(28),
		"origin".padEnd(34),
		"enabled-by",
	].join("  ");
}

function tableRow(row: SystemPromptViewRow, view: SystemPromptView): string {
	const { section } = row;
	const tokens = row.tokens === undefined ? "—" : row.tokens.toLocaleString("en-US");
	const share =
		row.tokens === undefined || view.totalTokens === undefined || view.totalTokens === 0
			? "—"
			: `${((row.tokens / view.totalTokens) * 100).toFixed(1)}%`;
	return [
		String(row.index).padStart(2),
		tokens.padStart(8),
		share.padStart(8),
		section.kind.padEnd(17),
		shortenEmbeddedPaths(section.label).slice(0, 28).padEnd(28),
		(section.origin ? shortenEmbeddedPaths(section.origin) : "-").slice(0, 34).padEnd(34),
		section.enabledBy ?? "-",
	].join("  ");
}
