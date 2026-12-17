/**
 * Assembles the per-section provenance view for `/systemprompt`: the built
 * sections (partitioning each block), the instruction-file/skill sources
 * nested inside them, and per-section token counts from the live tokenizer.
 */
import type { Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	claimPromptSources,
	type SystemPromptSection,
	type SystemPromptSource,
	type SystemPromptSources,
} from "./context-usage";

/** One instruction-file/skill fragment nested inside a section. */
export interface SystemPromptSectionItem {
	readonly source: SystemPromptSource;
	readonly text: string;
	readonly tokens: number;
}

/** One prompt section with its text and token count. */
export interface SystemPromptSectionView {
	readonly section: SystemPromptSection;
	readonly text: string;
	readonly tokens: number;
	readonly items: readonly SystemPromptSectionItem[];
}

/** A block that carries no sections (prompt built before section tracking, or replaced by a callback). */
export interface SystemPromptUnsectionedBlock {
	readonly block: number;
	readonly tokens: number;
}

export interface SystemPromptProvenanceView {
	readonly sections: readonly SystemPromptSectionView[];
	readonly unsectioned: readonly SystemPromptUnsectionedBlock[];
	readonly totalTokens: number;
	/** Instruction-file and skill claims whose block changed after the build; not shown inside sections. */
	readonly leftItems: readonly SystemPromptSource[];
}

/**
 * Build the provenance view over the effective prompt blocks. Blocks whose
 * text changed after the build keep their sections (positions refer to the
 * built text); the /context viewer's block-change notice covers that case.
 */
export function buildSystemPromptProvenance(
	blocks: readonly (string | undefined)[],
	metadata: SystemPromptSources | undefined,
	tokenizer: Tokenizer,
): SystemPromptProvenanceView {
	const { byBlock, left } = claimPromptSources(blocks, metadata);
	const sections: SystemPromptSectionView[] = [];
	const unsectioned: SystemPromptUnsectionedBlock[] = [];
	let totalTokens = 0;
	for (const [index, block] of blocks.entries()) {
		const text = block ?? "";
		const blockSections = [...(metadata?.sections ?? [])]
			.filter(section => section.block === index)
			.sort((a, b) => a.start - b.start);
		const blockItems = byBlock.get(index) ?? [];
		if (blockSections.length === 0) {
			if (text) {
				const tokens = tokenizer.countTokens(text);
				unsectioned.push({ block: index, tokens });
				totalTokens += tokens;
			}
			continue;
		}
		for (const section of blockSections) {
			const sectionText = text.slice(section.start, section.end);
			const items = blockItems
				.filter(item => item.start >= section.start && item.end <= section.end)
				.map(item => {
					const itemText = text.slice(item.start, item.end);
					return { source: item, text: itemText, tokens: tokenizer.countTokens(itemText) };
				});
			const tokens = tokenizer.countTokens(sectionText);
			sections.push({ section, text: sectionText, tokens, items });
			totalTokens += tokens;
		}
	}
	return { sections, unsectioned, totalTokens, leftItems: left };
}
