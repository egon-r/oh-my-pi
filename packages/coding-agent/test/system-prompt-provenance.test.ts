import { describe, expect, it, spyOn } from "bun:test";
import * as os from "node:os";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import { prompt, TempDir } from "@oh-my-pi/pi-utils";
import { composeAppendPrompt, type BuildSystemPromptOptions, buildSystemPrompt } from "../src/system-prompt";
import {
	opaqueSystemPromptSection,
	stripSystemPromptSectionMarkers,
	systemPromptSectionMarkers,
} from "../src/prompts/system/sections";
import { buildSystemPromptProvenance } from "../src/session/system-prompt-provenance";
import type { SystemPromptSection, SystemPromptSources } from "../src/session/context-usage";
import { type SystemPromptView, buildSystemPromptReportText } from "../src/session/system-prompt-view";
import { SystemPromptViewerModel } from "../src/ui/overlays/panels/system-prompt-viewer";

/**
 * Runs `fn` with HOME and the agent dir isolated under a temp root, so no
 * host SYSTEM.md / SYSTEM_TEMPLATE.md / PERSONALITY.md leaks into the build.
 */
async function withIsolatedHome<T>(fn: () => Promise<T>): Promise<T> {
	using tempDir = TempDir.createSync("omp-system-prompt-provenance-");
	const home = tempDir.join("home");
	const homedirSpy = spyOn(os, "homedir").mockReturnValue(home);
	const previous = {
		HOME: process.env.HOME,
		USERPROFILE: process.env.USERPROFILE,
		PI: process.env.PI_CODING_AGENT_DIR,
	};
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	delete process.env.PI_CODING_AGENT_DIR;
	try {
		return await fn();
	} finally {
		homedirSpy.mockRestore();
		process.env.HOME = previous.HOME;
		process.env.USERPROFILE = previous.USERPROFILE;
		if (previous.PI !== undefined) process.env.PI_CODING_AGENT_DIR = previous.PI;
	}
}

const RICH_OPTIONS: Partial<BuildSystemPromptOptions> = {
	contextFiles: [{ path: "AGENTS.md", content: "CONTEXT FILE BODY", depth: 0 }],
	skills: [
		{
			name: "demo-skill",
			description: "DEMO SKILL DESCRIPTION",
			filePath: "/skills/demo/SKILL.md",
			baseDir: "/skills/demo",
			source: "test",
		},
	],
	rules: [{ name: "domain-rule", description: "A domain rule", path: "RULES.md", globs: ["*.ts"] }],
	alwaysApplyRules: [{ name: "always-rule", content: "ALWAYS APPLY RULE BODY", path: "RULES.md" }],
	toolNames: ["read", "bash", "edit", "write", "think", "task", "lsp", "find"],
	intentField: "intent",
	secretsEnabled: true,
	resultShaping: "SHAPE RULE NOTICE",
	autoQaEnabled: true,
	ovnfs: "ovnfs",
	eagerTasks: true,
	includeWorkspaceTree: true,
	workspaceTree: { rootPath: "/proj", rendered: "TREE CONTENT", truncated: true, totalLines: 1, agentsMdFiles: [] },
	additionalWorkspaceRoots: ["/extra/root"],
	mountedCommands: [{ name: "deploy", summary: "Deploy the project" }],
	toolCommandDocs: "TOOL COMMAND DOC BODY",
	evalPreludes: [{ name: "browser", guidance: "BROWSER PRELUDE GUIDANCE" }],
};

async function buildRich(options: Partial<BuildSystemPromptOptions> = {}) {
	return withIsolatedHome(async () => {
		using tempDir = TempDir.createSync("omp-system-prompt-provenance-cwd-");
		const cwd = tempDir.join("proj");
		return await buildSystemPrompt({
			cwd,
			toolNames: RICH_OPTIONS.toolNames,
			...RICH_OPTIONS,
			...options,
		});
	});
}

/** Sections of every block must partition the block text exactly: no gaps, no overlaps. */
function expectSectionsPartition(blocks: readonly string[], sources: SystemPromptSources | undefined): void {
	const sections = sources?.sections ?? [];
	expect(sections.length).toBeGreaterThan(0);
	for (const [index, block] of blocks.entries()) {
		const blockSections = sections.filter(section => section.block === index).sort((a, b) => a.start - b.start);
		expect(blockSections.length, `block ${index} has sections`).toBeGreaterThan(0);
		let cursor = 0;
		for (const section of blockSections) {
			expect(section.start, `section ${section.id} starts where the previous ended`).toBe(cursor);
			expect(section.end, `section ${section.id} ends inside the block`).toBeLessThanOrEqual(block.length);
			cursor = section.end;
		}
		expect(cursor, `block ${index} fully covered`).toBe(block.length);
	}
}

/** Every instruction-file/skill source sits inside one section of its block. */
function expectItemsNested(sources: SystemPromptSources): void {
	const sections = sources.sections ?? [];
	for (const source of sources.sources) {
		const host = sections.find(
			section => section.block === source.block && section.start <= source.start && source.end <= section.end,
		);
		expect(host, `${source.kind} source ${source.id} nests in a section`).toBeDefined();
	}
}

describe("system prompt provenance", () => {
	it("renders byte-identical text after stripping the section markers", () => {
		const template = "{% if extra %}\n{{sec.visuals}}- extra: {{extra}}\n{% endif %}\n{{sec.identity}}body\n";
		const sec = systemPromptSectionMarkers();
		const marked = prompt.renderTracked(template, { sec, extra: "on" }, []);
		const plain = prompt.renderTracked(template, { sec: { ...sec, visuals: "", identity: "" }, extra: "on" }, []);
		const stripped = stripSystemPromptSectionMarkers(marked);
		expect(stripped.text).toBe(plain.text);
		expect(stripped.sectionStarts.get("identity")).toBe(stripped.text.indexOf("body"));
	});

	it("partitions every built block exactly and nests item sources", async () => {
		const result = await buildRich();
		const sources = result.sources!;
		expect(result.systemPrompt.some(block => block.includes("\u0000"))).toBe(false);
		expectSectionsPartition(result.systemPrompt, sources);
		expectItemsNested(sources);
		const labels = (sources.sections ?? []).map(section => section.label);
		expect(labels).toContain("Identity");
		expect(labels).toContain("Tool inventory (name list)");
		expect(labels).toContain("Skills listing");
		expect(labels).toContain("Generic rules (always-apply)");
		expect(labels).toContain("Domain rules");
		expect(labels).toContain("Tool commands catalog");
		expect(labels).toContain("Workspace tree");
		expect(labels).toContain("Eval prelude guidance (browser)");
		// Context-file items land inside the repo-rules section of the project block.
		const projectBlock = result.systemPrompt.length - 1;
		const contextSource = sources.sources.find(source => source.kind === "instruction-files");
		expect(contextSource?.block).toBe(projectBlock);
	});

	it("attributed the append region's parts inside the append section", async () => {
		const memory = "MEMORY INSTRUCTIONS BODY";
		const autoLearn = "AUTO LEARN BODY";
		const user = "USER APPEND BODY";
		const append = composeAppendPrompt([memory, autoLearn], user);
		const result = await buildRich({
			resolvedAppendSystemPrompt: append,
			appendParts: [
				{ text: memory, kind: "memory", label: "Memory instructions", origin: "memory.backend=test" },
				{ text: autoLearn, kind: "auto-learn", label: "Auto-learn guidance" },
			],
		});
		const appendSection = result.sources?.sections?.find(section => section.kind === "append");
		expect(appendSection).toBeDefined();
		const block = result.systemPrompt[appendSection!.block]!;
		const sectionText = block.slice(appendSection!.start, appendSection!.end);
		const parts = appendSection?.parts ?? [];
		expect(parts.length).toBe(3);
		expect(sectionText.slice(parts[0]!.start, parts[0]!.end)).toBe(memory);
		expect(parts[0]!.kind).toBe("memory");
		expect(sectionText.slice(parts[1]!.start, parts[1]!.end)).toBe(autoLearn);
		expect(parts[1]!.kind).toBe("auto-learn");
		const userPart = parts[2]!;
		expect(sectionText.slice(userPart.start, userPart.end)).toContain(user);
		expect(userPart.kind).toBe("append");
	});

	it("falls back to one opaque section for a custom template", async () => {
		const result = await buildRich({ systemPromptTemplate: "CUSTOM TEMPLATE TEXT {{model}}" });
		const sections = result.sources?.sections ?? [];
		const block0 = sections.filter(section => section.block === 0);
		expect(block0.length).toBe(1);
		expect(block0[0]!.kind).toBe("custom-template");
		expect(block0[0]!.origin).toBe("systemPromptTemplate option");
		expect(block0[0]!.start).toBe(0);
		expect(block0[0]!.end).toBe(result.systemPrompt[0]!.length);
	});

	it("attributes the wrapper's custom prompt section", async () => {
		const result = await buildRich({ customPrompt: "MY CUSTOM PROMPT BODY" });
		const sections = result.sources?.sections ?? [];
		expectSectionsPartition(result.systemPrompt, result.sources);
		const custom = sections.find(section => section.kind === "custom-template");
		expect(custom?.label).toBe("Custom system prompt");
		const block = result.systemPrompt[custom!.block]!;
		expect(block.slice(custom!.start, custom!.end)).toContain("MY CUSTOM PROMPT BODY");
	});

	it("counts tokens per section in the provenance view", async () => {
		const result = await buildRich();
		const tokenizer = new Tokenizer();
		const view = buildSystemPromptProvenance(result.systemPrompt, result.sources, tokenizer);
		expect(view.sections.length).toBe((result.sources?.sections ?? []).length);
		expect(view.totalTokens).toBeGreaterThan(0);
		const withItems = view.sections.filter(view => view.items.length > 0);
		expect(withItems.length).toBeGreaterThan(0);
		expect(withItems.flatMap(view => view.items).map(item => item.source.kind)).toEqual(
			expect.arrayContaining(["instruction-files", "skills"]),
		);
	});

	it("opaque section covers a whole block", () => {
		const section = opaqueSystemPromptSection(2, 42, "Custom template", "x");
		expect(section).toMatchObject({ block: 2, start: 0, end: 42, kind: "custom-template" });
	});
});

// ─── Report text ────────────────────────────────────────────────────────────

describe("system prompt report text", () => {
	it("renders the fixed-width table and disable hints", () => {
		const view = testView();
		const report = buildSystemPromptReportText(view);
		expect(report).toContain(
			`System prompt — model test-model · 3 sections · ${view.totalTokens} tokens · ${view.totalChars} chars · 1 block`,
		);
		expect(report).toContain("kind");
		expect(report).toContain("template-section");
		expect(report).toContain("setting:secrets.enabled");
		expect(report).toContain("Disable hints:");
		expect(report).toContain("set secrets.enabled=false");
		expect(report).toContain("disable the task tool");
	});

	it("prints one section with its text for a section argument", () => {
		const report = buildSystemPromptReportText(testView(), { section: 2 });
		expect(report).toContain("=== 2 Secrets note [template-section] block 1 chars 0-12");
		expect(report).toContain("SECRETS TEXT");
	});

	it("appends every section for full", () => {
		const report = buildSystemPromptReportText(testView(), { full: true });
		expect(report.match(/=== \d+ /g)?.length).toBe(3);
		expect(report).toContain("DELEGATION TEXT");
	});

	it("reports unsectioned blocks and the provenance notice", () => {
		const view = {
			...testView(),
			rows: [],
			totalTokens: 5,
			unsectioned: [{ block: 0, tokens: 5 }],
			notices: ["Provenance unavailable: the prompt was supplied pre-built (--system-prompt override or SDK)."],
		};
		const report = buildSystemPromptReportText(view);
		expect(report).toContain("no per-section provenance");
		expect(report).toContain("Provenance unavailable");
	});
});

/** A small deterministic view for model tests. */
function testView(): SystemPromptView {
	const section = (
		id: string,
		label: string,
		kind: string,
		text: string,
		enabledBy?: string,
	): SystemPromptSection => ({
		id,
		kind: kind as SystemPromptSection["kind"],
		label,
		origin: "system-prompt.md",
		enabledBy,
		block: 0,
		start: 0,
		end: text.length,
	});
	const rows = [
		{ section: section("a", "Identity", "template-section", "IDENTITY TEXT"), text: "IDENTITY TEXT" },
		{
			section: section("b", "Secrets note", "template-section", "SECRETS TEXT", "setting:secrets.enabled"),
			text: "SECRETS TEXT",
		},
		{
			section: section("c", "Delegation", "template-section", "DELEGATION TEXT", "tool:task"),
			text: "DELEGATION TEXT",
		},
	].map((row, index) => ({ ...row, index: index + 1, tokens: row.text.length, items: [] }));
	const totalTokens = rows.reduce((sum, row) => sum + (row.tokens ?? 0), 0);
	const promptText = rows.map(row => row.text).join("\n\n");
	return {
		modelLabel: "test-model",
		rows,
		totalTokens,
		totalChars: promptText.length,
		blockCount: 1,
		unsectioned: [],
		notices: [],
		promptText,
	};
}

interface TestModel {
	readonly model: SystemPromptViewerModel;
	closes: () => number;
}

function testModel(view: SystemPromptView = testView()): TestModel {
	let closed = 0;
	const model = new SystemPromptViewerModel(
		view,
		() => 30,
		() => {
			closed += 1;
		},
	);
	return { model, closes: () => closed };
}

describe("system prompt viewer model", () => {
	it("opens a section with enter and returns with escape, then closes", () => {
		const { model, closes } = testModel();
		expect(model.state).toBe("list");
		expect(model.key("down")).toBe(true);
		expect(model.selected()?.section.id).toBe("b");
		expect(model.key("enter")).toBe(true);
		expect(model.state).toBe("section");
		expect(model.selected()?.section.id).toBe("b");
		expect(model.key("escape")).toBe(true);
		expect(model.state).toBe("list");
		expect(model.key("escape")).toBe(true);
		expect(closes()).toBe(1);
	});

	it("keeps the view in sync with activate() without extra key presses", () => {
		const { model } = testModel();
		model.navigate(1);
		model.activate();
		expect(model.state).toBe("section");
		expect(model.selected()?.section.id).toBe("b");
		expect(model.bodyLines(80).join("\n")).toContain("SECRETS TEXT");
	});

	it("opens the full prompt with f and walks sections with brackets", () => {
		const { model } = testModel();
		model.key("f");
		expect(model.state).toBe("full");
		expect(model.bodyLines(80).join("\n")).toContain("── 2 Secrets note");
		model.key("]");
		expect(model.state).toBe("section");
		expect(model.selected()?.section.id).toBe("b");
		model.key("[");
		expect(model.selected()?.section.id).toBe("a");
	});

	it("filters by kind, sorts by tokens, and groups", () => {
		const { model } = testModel();
		model.key("k");
		expect(model.filter).not.toBe("all");
		const filtered = model.visibleRows();
		expect(filtered.every(row => row.section.kind === model.filter)).toBe(true);
		model.key("k");
		model.key("k");
		model.key("k");
		expect(model.filter).toBe("all");
		expect(model.visibleRows().length).toBe(3);
		model.sort = "tokens";
		expect(model.visibleRows()[0]!.tokens ?? 0).toBeGreaterThanOrEqual(model.visibleRows()[1]!.tokens ?? 0);
		model.key("g");
		expect(model.grouped).toBe(true);
	});

	it("searches, jumps to matches, and clears", () => {
		const { model, closes } = testModel();
		model.key("/");
		expect(model.searching).toBe(true);
		model.key("s");
		model.key("e");
		model.key("c");
		model.key("r");
		expect(model.searchDraft).toBe("secr");
		model.key("enter");
		expect(model.query).toBe("secr");
		expect(model.searching).toBe(false);
		expect(model.visibleRows().length).toBe(1);
		// Escape clears the query first, then closes.
		expect(model.key("escape")).toBe(true);
		expect(model.query).toBe("");
		expect(closes()).toBe(0);
		expect(model.key("escape")).toBe(true);
		expect(closes()).toBe(1);
		expect(model.visibleRows().length).toBe(3);
	});

	it("searches text inside a section view with n", () => {
		const { model } = testModel();
		model.navigate(1);
		model.activate();
		model.query = "TEXT";
		const at = model.matchLines()[0];
		expect(at).toBe(0);
		model.textOffset = 0;
		model.jumpMatch(1);
		expect(model.textOffset).toBe(at);
	});

	it("copies and exports through the injected io", () => {
		const copied: Array<{ text: string; label: string }> = [];
		const exported: string[] = [];
		const view = testView();
		const model = new SystemPromptViewerModel(
			view,
			() => 30,
			() => {},
			{},
			{
				onCopy: (text, label) => copied.push({ text, label }),
				onExport: text => exported.push(text),
			},
		);
		model.key("y");
		expect(copied[0]).toEqual({ text: view.promptText, label: "Prompt" });
		model.navigate(1);
		model.activate();
		model.key("y");
		expect(copied[1]).toEqual({ text: "SECRETS TEXT", label: "Section" });
		model.key("Y");
		expect(copied[2]!.text).toContain("System prompt — model test-model");
		model.key("e");
		expect(exported[0]).toContain("Full prompt");
	});

	it("surfaces errors and closes from the error state", () => {
		let closed = 0;
		const model = SystemPromptViewerModel.forError(
			"boom",
			() => 30,
			() => {
				closed += 1;
			},
		);
		expect(model.error).toBe("boom");
		expect(model.key("enter")).toBe(true);
		expect(closed).toBe(1);
	});

	it("expands a section on a realistic full prompt well under 100ms", async () => {
		const result = await buildRich();
		const tokenizer = new Tokenizer();
		const sources = result.sources!;
		const sections = sources.sections ?? [];
		const rows = sections.map((section, index) => {
			const text = result.systemPrompt[section.block]!.slice(section.start, section.end);
			return {
				index: index + 1,
				section,
				text,
				tokens: tokenizer.countTokens(text),
				items: [],
			};
		});
		const view: SystemPromptView = {
			modelLabel: "perf-model",
			rows,
			totalTokens: rows.reduce((sum, row) => sum + (row.tokens ?? 0), 0),
			totalChars: rows.reduce((sum, row) => sum + row.text.length, 0),
			blockCount: result.systemPrompt.length,
			unsectioned: [],
			notices: [],
			promptText: result.systemPrompt.join("\n\n"),
		};
		const model = new SystemPromptViewerModel(
			view,
			() => 40,
			() => {},
		);
		// Largest section by text, as a cost hunter would open it.
		const largest = [...rows].sort((a, b) => b.text.length - a.text.length)[0]!;
		model.selectedId = largest.section.id;
		const activateStart = performance.now();
		model.activate();
		model.bodyLines(120);
		const activateMs = performance.now() - activateStart;
		expect(model.state).toBe("section");
		expect(model.bodyLines(120).length).toBeGreaterThan(0);
		const fullStart = performance.now();
		model.openFull();
		model.bodyLines(120);
		const fullMs = performance.now() - fullStart;
		expect(activateMs).toBeLessThan(100);
		expect(fullMs).toBeLessThan(100);
	});
});
