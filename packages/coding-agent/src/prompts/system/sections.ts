/**
 * Per-section provenance for the system prompt.
 *
 * The bundled templates embed render-time section markers (`{{sec.<id>}}`)
 * inline at each section's first line. They render as zero-impact sentinel
 * text; {@link stripSystemPromptSectionMarkers} removes them right after the
 * render, so the built prompt is byte-identical to a marker-free render, and
 * the marker positions give an exact, gap-free partition of every block.
 * User-authored templates carry no markers, so their whole prompt falls back
 * to one opaque `custom-template` section.
 */
import { prompt } from "@oh-my-pi/pi-utils";
import type { SystemPromptAppendPart, SystemPromptSection, SystemPromptSourceKind } from "../../session/context-usage";

/** Sentinel text a section marker renders to. NUL bytes never occur in prompt text. */
const SECTION_MARKER_PREFIX = "\u0000spsec:";
const SECTION_MARKER_SUFFIX = "\u0000";

const SECTION_MARKER_PATTERN = /\u0000spsec:([a-zA-Z0-9]+)\u0000/g;

/** The marker the template interpolates for one section id. */
export function systemPromptSectionMarker(id: string): string {
	return `${SECTION_MARKER_PREFIX}${id}${SECTION_MARKER_SUFFIX}`;
}

/** `sec` template data: one marker per known section id, interpolatable as `{{sec.<id>}}`. */
export function systemPromptSectionMarkers(): Record<string, string> {
	const markers: Record<string, string> = {};
	for (const id of SYSTEM_PROMPT_SECTION_IDS) markers[id] = systemPromptSectionMarker(id);
	return markers;
}

/** Every section id the bundled templates can emit, in block-0 order (wrapper and project ids appended). */
const SYSTEM_PROMPT_SECTION_IDS: readonly string[] = [
	"identity",
	"engineering",
	"visuals",
	"reactions",
	"personality",
	"skillsHeading",
	"skillsListing",
	"genericRules",
	"domainRules",
	"internalUrls",
	"toolInventory",
	"toolCommands",
	"scratchpad",
	"toolPolicy",
	"toolIo",
	"intentTracing",
	"secretsNote",
	"resultShaping",
	"specializedTools",
	"editBashCritical",
	"autoQa",
	"exploration",
	"separateCheckouts",
	"delegation",
	"workflow",
	"verify",
	"handoff",
	"cleanup",
	"delivery",
	"critical",
	// custom-system-prompt.md (the bundled wrapper around a literal custom prompt)
	"wrapperSystemMd",
	"wrapperCustomPrompt",
	"wrapperSkills",
	"wrapperSkillUriNote",
	"wrapperGenericRules",
	"wrapperDomainRules",
	"wrapperSecrets",
	"wrapperResultShaping",
	// project-prompt.md (the trailing project-context block)
	"projectContext",
	"workstation",
	"repoRules",
	"dirContext",
	"autoLoadNotice",
	"workspaceTree",
	"workspaceRoots",
	"activeRepoContext",
	"closingCritical",
];

/** Static facts the section labels and gate notes are derived from. */
export interface SystemPromptSectionFacts {
	/** Whether the prompt lists tool names instead of an inline catalog. */
	toolListMode: boolean;
	/** Delegation tier the Delegation section renders. */
	delegationTier: string;
	eagerTasks: boolean;
	eagerTasksAlways: boolean;
	taskBatch: boolean;
	scoutAvailable: boolean;
	intentTracing: boolean;
	secretsEnabled: boolean;
	resultShaping: boolean;
	ovnfs: boolean;
	autoQaEnabled: boolean;
	subagent: boolean;
	includeWorkspaceTree: boolean;
	/** Personality preset in use ("none" renders no block). */
	personality: string;
	/** PERSONALITY.md path when the user-level override won, else undefined. */
	personalityOverridePath?: string;
	skillsCount: number;
	alwaysApplyRulesCount: number;
	rulesCount: number;
	/** Render-feature settings that are on (visuals gate, reaction badge). */
	renderFeatures: readonly string[];
	reactions: boolean;
	/** Where the selected template came from ("bundled template" or a file path / input name). */
	templateOrigin: string;
	/** Whether the selected template is the bundled default (and therefore carries markers). */
	templateIsBundled: boolean;
	/** Provenance of a literal custom prompt (the wrapper template embeds it). */
	customPromptOrigin?: string;
	/** Provenance of SYSTEM.md customization text embedded in a template. */
	customizationOrigin?: string;
}

/** Kind, label, origin, and gate note for one section id. */
export interface SystemPromptSectionMeta {
	readonly kind: SystemPromptSourceKind;
	readonly label: string;
	readonly origin?: string;
	readonly enabledBy?: string;
}

const BUNDLED_BLOCK0_ORIGIN = "system-prompt.md";
const WRAPPER_ORIGIN = "custom-system-prompt.md (bundled wrapper)";
const PROJECT_ORIGIN = "project-prompt.md";

function sectionMeta(id: string, facts: SystemPromptSectionFacts): SystemPromptSectionMeta | undefined {
	switch (id) {
		case "identity":
			return { kind: "template-section", label: "Identity", origin: BUNDLED_BLOCK0_ORIGIN };
		case "engineering":
			return { kind: "template-section", label: "Engineering", origin: BUNDLED_BLOCK0_ORIGIN };
		case "visuals":
			return {
				kind: "template-section",
				label: "Visual rendering",
				origin: BUNDLED_BLOCK0_ORIGIN,
				enabledBy: facts.renderFeatures.length > 0 ? `setting:${facts.renderFeatures.join(",")}` : undefined,
			};
		case "reactions":
			return {
				kind: "template-section",
				label: "Reaction badge",
				origin: BUNDLED_BLOCK0_ORIGIN,
				enabledBy: facts.reactions ? "setting:reactions" : undefined,
			};
		case "personality":
			return facts.personalityOverridePath
				? {
						kind: "template-section",
						label: "Personality",
						origin: facts.personalityOverridePath,
						enabledBy: "PERSONALITY.md override",
					}
				: {
						kind: "template-section",
						label: "Personality",
						origin:
							facts.personality === "none" ? BUNDLED_BLOCK0_ORIGIN : `setting:personality=${facts.personality}`,
						enabledBy: facts.personality === "none" ? undefined : "setting:personality",
					};
		case "skillsHeading":
			return {
				kind: "template-section",
				label: "Skills & rules heading",
				origin: BUNDLED_BLOCK0_ORIGIN,
				enabledBy: "skills, always-apply rules, or rules present",
			};
		case "skillsListing":
			return {
				kind: "template-section",
				label: "Skills listing",
				origin: BUNDLED_BLOCK0_ORIGIN,
				enabledBy:
					facts.skillsCount > 0 ? `skills listed (${facts.skillsCount}); skill:// reader present` : undefined,
			};
		case "genericRules":
		case "wrapperGenericRules":
			return {
				kind: "template-section",
				label: "Generic rules (always-apply)",
				origin: id.startsWith("wrapper") ? WRAPPER_ORIGIN : BUNDLED_BLOCK0_ORIGIN,
				enabledBy:
					facts.alwaysApplyRulesCount > 0 ? `alwaysApply rules (${facts.alwaysApplyRulesCount})` : undefined,
			};
		case "domainRules":
		case "wrapperDomainRules":
			return {
				kind: "template-section",
				label: "Domain rules",
				origin: id.startsWith("wrapper") ? WRAPPER_ORIGIN : BUNDLED_BLOCK0_ORIGIN,
				enabledBy: facts.rulesCount > 0 ? `rules (${facts.rulesCount})` : undefined,
			};
		case "internalUrls":
			return { kind: "template-section", label: "Internal URLs", origin: "internal-urls router" };
		case "toolInventory":
			return {
				kind: "tools",
				label: facts.toolListMode ? "Tool inventory (name list)" : "Tool inventory (inline catalog)",
				origin: "tool definitions",
				enabledBy: facts.toolListMode ? "tools present" : "inline descriptors or non-native dialect",
			};
		case "toolCommands":
			return {
				kind: "tool-commands",
				label: "Tool commands catalog",
				origin: "mounted tool commands",
				enabledBy: "mounted tool commands present",
			};
		case "scratchpad":
			return {
				kind: "template-section",
				label: "Scratchpad (think)",
				origin: BUNDLED_BLOCK0_ORIGIN,
				enabledBy: "tool:think",
			};
		case "toolPolicy":
			return { kind: "template-section", label: "Tool policy — general", origin: BUNDLED_BLOCK0_ORIGIN };
		case "toolIo":
			return { kind: "template-section", label: "Tool I/O", origin: BUNDLED_BLOCK0_ORIGIN };
		case "intentTracing":
			return {
				kind: "template-section",
				label: "Intent tracing guidance",
				origin: BUNDLED_BLOCK0_ORIGIN,
				enabledBy: facts.intentTracing ? "intent tracing" : undefined,
			};
		case "secretsNote":
		case "wrapperSecrets":
			return {
				kind: "template-section",
				label: "Secrets placeholders",
				origin: id.startsWith("wrapper") ? WRAPPER_ORIGIN : BUNDLED_BLOCK0_ORIGIN,
				enabledBy: facts.secretsEnabled ? "setting:secrets.enabled" : undefined,
			};
		case "resultShaping":
			return {
				kind: "guidelines",
				label: "Result shaping (Spotlight)",
				origin: "Spotlight SHAPE_RULE",
				enabledBy: facts.resultShaping ? "Spotlight" : undefined,
			};
		case "wrapperResultShaping":
			return {
				kind: "guidelines",
				label: "Result shaping (Spotlight)",
				origin: WRAPPER_ORIGIN,
				enabledBy: facts.resultShaping ? "Spotlight" : undefined,
			};
		case "specializedTools":
			return {
				kind: "template-section",
				label: "Specialized tools",
				origin: BUNDLED_BLOCK0_ORIGIN,
				enabledBy: "tools: read/write/lsp/find",
			};
		case "editBashCritical":
			return {
				kind: "template-section",
				label: "Edit-tool critical note",
				origin: BUNDLED_BLOCK0_ORIGIN,
				enabledBy: "tool:edit,bash",
			};
		case "autoQa":
			return {
				kind: "guidelines",
				label: "Automated QA reporting",
				origin: BUNDLED_BLOCK0_ORIGIN,
				enabledBy: facts.autoQaEnabled ? "auto QA" : undefined,
			};
		case "exploration":
			return { kind: "template-section", label: "Exploration", origin: BUNDLED_BLOCK0_ORIGIN };
		case "separateCheckouts":
			return {
				kind: "template-section",
				label: "Separate checkouts (ovnfs)",
				origin: BUNDLED_BLOCK0_ORIGIN,
				enabledBy: facts.ovnfs ? "ovnfs binary found" : undefined,
			};
		case "delegation": {
			const gates = [
				`delegationTier=${facts.delegationTier}`,
				facts.eagerTasks ? (facts.eagerTasksAlways ? "task.eager=always" : "task.eager=on") : undefined,
				facts.taskBatch ? "task.batch" : undefined,
				facts.scoutAvailable ? "scout spawnable" : undefined,
			].filter(Boolean);
			return {
				kind: "template-section",
				label: "Delegation",
				origin: BUNDLED_BLOCK0_ORIGIN,
				enabledBy: `tool:task; ${gates.join(", ")}`,
			};
		}
		case "workflow":
			return { kind: "template-section", label: "Workflow — before editing", origin: BUNDLED_BLOCK0_ORIGIN };
		case "verify":
			return {
				kind: "template-section",
				label: "Workflow — verify",
				origin: BUNDLED_BLOCK0_ORIGIN,
				enabledBy: facts.subagent ? undefined : "main agent",
			};
		case "handoff":
			return {
				kind: "template-section",
				label: "Workflow — hand-off",
				origin: BUNDLED_BLOCK0_ORIGIN,
				enabledBy: "subagent session",
			};
		case "cleanup":
			return { kind: "template-section", label: "Workflow — cleanup", origin: BUNDLED_BLOCK0_ORIGIN };
		case "delivery":
			return { kind: "template-section", label: "Delivery", origin: BUNDLED_BLOCK0_ORIGIN };
		case "critical":
			return { kind: "template-section", label: "Critical", origin: BUNDLED_BLOCK0_ORIGIN };
		case "wrapperSystemMd":
			return {
				kind: "template-section",
				label: "SYSTEM.md customization",
				origin: facts.customizationOrigin ?? "SYSTEM.md",
				enabledBy: "SYSTEM.md present",
			};
		case "wrapperCustomPrompt":
			return {
				kind: "custom-template",
				label: "Custom system prompt",
				origin: facts.customPromptOrigin ?? "customPrompt input",
			};
		case "wrapperSkills":
			return {
				kind: "template-section",
				label: "Skills listing",
				origin: WRAPPER_ORIGIN,
				enabledBy: facts.skillsCount > 0 ? `skills listed (${facts.skillsCount})` : undefined,
			};
		case "wrapperSkillUriNote":
			return {
				kind: "template-section",
				label: "Skill URI note",
				origin: WRAPPER_ORIGIN,
				enabledBy: "skill:// reader present",
			};
		case "projectContext":
			return { kind: "template-section", label: "Project context block", origin: PROJECT_ORIGIN };
		case "workstation":
			return { kind: "env", label: "Workstation", origin: "platform info", enabledBy: "always" };
		case "repoRules":
			return {
				kind: "template-section",
				label: "Repo rules header",
				origin: PROJECT_ORIGIN,
				enabledBy: "context files present",
			};
		case "dirContext":
			return {
				kind: "template-section",
				label: "Directory context list",
				origin: PROJECT_ORIGIN,
				enabledBy: "nested AGENTS.md files found",
			};
		case "autoLoadNotice":
			return {
				kind: "template-section",
				label: "Auto-load notice",
				origin: PROJECT_ORIGIN,
				enabledBy: "context files or AGENTS.md present",
			};
		case "workspaceTree":
			return {
				kind: "template-section",
				label: "Workspace tree",
				origin: PROJECT_ORIGIN,
				enabledBy: facts.includeWorkspaceTree ? "setting:includeWorkspaceTree" : undefined,
			};
		case "workspaceRoots":
			return {
				kind: "template-section",
				label: "Workspace roots",
				origin: PROJECT_ORIGIN,
				enabledBy: "additional workspace roots (/add-dir)",
			};
		case "activeRepoContext":
			return {
				kind: "template-section",
				label: "Active repo context",
				origin: PROJECT_ORIGIN,
				enabledBy: "sibling-repo cwd layout",
			};
		case "closingCritical":
			return { kind: "template-section", label: "Closing critical", origin: PROJECT_ORIGIN };
		case "append":
			return {
				kind: "append",
				label: "Append",
				origin: "append prompt",
				enabledBy: "user --append-system-prompt or session append parts",
			};
		default:
			return undefined;
	}
}

/** A rendered block's text with its section markers removed. */
export interface StrippedSystemPromptRender {
	readonly text: string;
	/** Item ranges from the input render, shifted for the removed markers. */
	readonly ranges: readonly (readonly prompt.ItemRange[])[];
	/** First occurrence of each marker id, in the stripped text. */
	readonly sectionStarts: ReadonlyMap<string, number>;
}

/** Total length of the removed markers strictly before `position`. */
function markersRemovedBefore(matches: readonly RegExpExecArray[], position: number): number {
	let removed = 0;
	for (const match of matches) {
		if (match.index >= position) break;
		if (match.index + match[0].length <= position) removed += match[0].length;
	}
	return removed;
}

/**
 * Remove the section markers a render emitted. The stripped text equals the
 * marker-free render byte for byte (markers are interpolations that add no
 * other text), and item ranges shift by the removed marker lengths.
 */
export function stripSystemPromptSectionMarkers(rendered: prompt.TrackedRender): StrippedSystemPromptRender {
	const { text, ranges } = rendered;
	const matches = [...text.matchAll(SECTION_MARKER_PATTERN)];
	if (matches.length === 0) return { text, ranges, sectionStarts: new Map() };
	const execMatches = matches as RegExpExecArray[];
	const pieces: string[] = [];
	const sectionStarts = new Map<string, number>();
	let read = 0;
	for (const match of execMatches) {
		pieces.push(text.slice(read, match.index));
		const id = match[1]!;
		if (!sectionStarts.has(id)) sectionStarts.set(id, match.index - markersRemovedBefore(execMatches, match.index));
		read = match.index + match[0].length;
	}
	pieces.push(text.slice(read));
	return {
		text: pieces.join(""),
		ranges: ranges.map(group =>
			group.map(range => ({
				start: range.start - markersRemovedBefore(execMatches, range.start),
				end: range.end - markersRemovedBefore(execMatches, range.end),
			})),
		),
		sectionStarts,
	};
}

/**
 * One `SystemPromptSection` per rendered section marker: section `i` spans from
 * its marker to the next marker's (or the block's end), so the sections
 * partition `[lead, totalLength)` without gaps or overlaps. Markers at or past
 * `totalLength` (trimmed trailing whitespace) drop, and a dropped zero-length
 * span merges into its neighbor.
 */
export function systemPromptSectionSources(
	stripped: StrippedSystemPromptRender,
	block: number,
	totalLength: number,
	lead: number,
	facts: SystemPromptSectionFacts,
): SystemPromptSection[] {
	const starts = [...stripped.sectionStarts.entries()]
		.map(([id, start]) => ({ id, start: start - lead }))
		.filter(entry => entry.start >= lead && entry.start < totalLength)
		.sort((a, b) => a.start - b.start);
	const sections: SystemPromptSection[] = [];
	for (let index = 0; index < starts.length; index += 1) {
		const { id, start } = starts[index]!;
		const end = index + 1 < starts.length ? starts[index + 1]!.start : totalLength;
		if (end <= start) continue;
		const meta = sectionMeta(id, facts);
		if (!meta) continue;
		sections.push({
			id: `section-${id}`,
			kind: meta.kind,
			label: meta.label,
			origin: meta.origin,
			enabledBy: meta.enabledBy,
			block,
			start,
			end,
		});
	}
	return sections;
}

/** Single opaque section covering a whole block: a user-authored prompt or template. */
export function opaqueSystemPromptSection(
	block: number,
	totalLength: number,
	label: string,
	origin: string,
): SystemPromptSection {
	return {
		id: `section-custom-${block}`,
		kind: "custom-template",
		label,
		origin,
		block,
		start: 0,
		end: totalLength,
	};
}

/** Structured append input the session passes alongside the composed append text. */
export interface SystemPromptAppendPartInput {
	readonly text: string;
	readonly kind: SystemPromptSourceKind;
	readonly label: string;
	readonly origin?: string;
	readonly enabledBy?: string;
}

/**
 * Locate each structured append part in the composed append text by sequential
 * search, so the append section can attribute memory / auto-learn / MCP /
 * user chunks inside itself. Unlocatable parts (the caller composed the text
 * differently) are skipped; the append section still covers its whole span.
 */
export function locateAppendParts(
	appendText: string,
	parts: readonly SystemPromptAppendPartInput[] | undefined,
): readonly SystemPromptAppendPart[] {
	if (!parts?.length || !appendText) return [];
	const located: SystemPromptAppendPart[] = [];
	let cursor = 0;
	for (const [index, part] of parts.entries()) {
		const start = appendText.indexOf(part.text, cursor);
		if (start < 0) continue;
		const end = start + part.text.length;
		located.push({
			id: `append-part-${index}`,
			kind: part.kind,
			label: part.label,
			origin: part.origin,
			enabledBy: part.enabledBy,
			start,
			end,
		});
		cursor = end;
	}
	// The user's own append text follows the generated parts (after the
	// "## User Instructions" wrapper header) and owns the rest of the section.
	const userHeader = appendText.indexOf("## User Instructions", cursor);
	const userStart = userHeader >= 0 ? userHeader : cursor;
	if (userStart < appendText.length) {
		located.push({
			id: "append-part-user",
			kind: "append",
			label: "User append prompt",
			origin: "--append-system-prompt",
			start: userStart,
			end: appendText.length,
		});
	}
	return located;
}
