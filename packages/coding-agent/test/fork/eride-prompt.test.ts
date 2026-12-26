import { describe, expect, it } from "bun:test";
import { compactUrlLines, fullUrlLines, renderErideGuide } from "@oh-my-pi/pi-coding-agent/fork/eride-prompt";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import type { SchemeHost } from "@oh-my-pi/pi-coding-agent/internal-urls/types";
import { buildSystemPrompt } from "@oh-my-pi/pi-coding-agent/system-prompt";

const host: SchemeHost = {
	skillUriAccess: true,
	ruleCount: 0,
	securityEnabled: false,
	settingsApproval: true,
	crossInstanceAgents: true,
	subagent: false,
};

const mounted = (...names: string[]) =>
	names.map(name => ({ mcpToolName: `eride_${name}`, path: `mcp__eride_${name}` }));

describe("eride prompt", () => {
	it("keeps the full text of every shortened URL line in the help", () => {
		const router = InternalUrlRouter.instance();
		const lines = router.describe(host);
		const compact = compactUrlLines(lines, host);
		const shortened = lines.filter((line, index) => compact[index] !== line);
		expect(shortened.length).toBeGreaterThan(0);
		expect(fullUrlLines(router)).toEqual(expect.arrayContaining(shortened));
		expect(compact.join("\n").length).toBeLessThan(lines.join("\n").length);
	});

	it("offers messaging only to agents that can message", () => {
		const agentLine = (over: Partial<SchemeHost>) => compactUrlLines(["agent://<id>: full"], { ...host, ...over })[0];
		expect(agentLine({})).toContain("agent://all");
		expect(agentLine({ subagent: true })).not.toContain("agent://all");
		expect(agentLine({ agentMessaging: false })).not.toMatch(/write = message|agent:\/\/peers/);
	});

	it("names only mounted tools, and lists ones it has no text for", () => {
		const guide = renderErideGuide([
			...mounted("window", "newtool"),
			{ mcpToolName: "search", path: "mcp__docs_search" },
		]);
		expect(guide).toContain("`mcp__eride_window`");
		expect(guide).toContain("`mcp__eride_newtool`");
		expect(guide).not.toMatch(/mcp__eride_(term|browser|popup)|mcp__docs_search|``/);
		expect(renderErideGuide([{ mcpToolName: "search", path: "mcp__docs_search" }])).toBeUndefined();
	});

	it("shortens the prompt only when told it runs in eride", async () => {
		const build = async (eride?: boolean) =>
			(
				await buildSystemPrompt({
					cwd: import.meta.dir,
					contextFiles: [],
					skills: [],
					rules: [],
					toolNames: ["read", "write", "bash", "task"],
					eride,
				})
			).systemPrompt.join("\n");
		const [unset, outside, inside] = [await build(), await build(false), await build(true)];
		expect(unset).toBe(outside);
		expect(outside).toContain("Unsupported levels snap to a supported effort");
		expect(inside).not.toContain("Unsupported levels snap to a supported effort");
		expect(inside.length).toBeLessThan(outside.length);
	});
});
