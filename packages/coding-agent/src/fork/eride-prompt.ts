/**
 * The system prompt inside eride (`isInEride`): a guide to its windows for the main agent in place of
 * the MCP route list, and one-line internal URL entries whose full text moves to `help://read/urls`.
 */
import { prompt } from "@oh-my-pi/pi-utils";
import type { InternalUrlRouter } from "../internal-urls/router";
import type { SchemeHost } from "../internal-urls/types";
import erideGuideTemplate from "../prompts/system/eride-guide.md" with { type: "text" };

/** Mounted eride MCP tools the guide explains by name; any other `eride_*` tool is only listed. */
const GUIDED_TOOLS = ["window", "term", "browser", "shot", "state", "popup"] as const;

interface MountedTool {
	readonly mcpToolName: string;
	/** Command name the tool runs as. */
	readonly path: string;
}

export function isErideTool(tool: MountedTool): boolean {
	return tool.mcpToolName.startsWith("eride_");
}

/** The guide for the eride tools among `mounted`; undefined when none is mounted. */
export function renderErideGuide(mounted: readonly MountedTool[]): string | undefined {
	const paths = new Map<string, string>();
	for (const tool of mounted) {
		if (isErideTool(tool)) paths.set(tool.mcpToolName.slice("eride_".length), tool.path);
	}
	if (paths.size === 0) return undefined;
	const data: Record<string, unknown> = {};
	for (const name of GUIDED_TOOLS) {
		data[name] = paths.get(name) ?? "";
		paths.delete(name);
	}
	data.others = [...paths.values()];
	return prompt.render(erideGuideTemplate, data).trim();
}

/** Short entries by scheme; a scheme without one keeps its full line. */
const COMPACT_URLS: Readonly<Record<string, (host: SchemeHost) => string>> = {
	agent: host => {
		const messaging = host.agentMessaging !== false;
		const write = messaging ? `; write = message${host.subagent ? "" : ", agent://all broadcasts"}` : "";
		const peers = messaging && host.crossInstanceAgents ? " agent://peers: other omp instances." : "";
		return `agent://<id>: subagent output and status${write}. Write agent://<id>/model or /effort to switch yourself or your live child.${peers}`;
	},
	history: () => "history://<id>: agent transcript (`?turns=-1`, `?budget=4000`); bare lists agents.",
	session: () => "session://<id>: past conversation (`?turns=-5`, `?budget=4000`); bare lists recent ones.",
	local: () => "local://<name>.md: shared artifact. local://<N>.log: full text of a cut result, page `:N-M`.",
	proc: () =>
		"proc://<id>: status and output of a job, agent or service; bare lists them. Write /kill with empty `content` to stop it; read /streams for live output, never rerun to see it.",
	cfg: () => "cfg://: omp settings; ONLY when the user asks about/to change them. Read help first.",
	issue: () => "issue://<N>, pr://<N>, pr://<N>/diff: GitHub (<owner>/<repo>/<N> for other repos); bare lists recent.",
	git: () =>
		"git://status, git://log, git://diff, git://commit/<rev>, git://show/<rev>:<path>: repository state and history.",
	mcp: () => "mcp://<uri>: MCP resource; bare lists them.",
};

function schemeOf(line: string): string {
	return line.slice(0, line.indexOf("://"));
}

/** `lines` (`InternalUrlRouter.describe`) with the short entries in place of the long ones. */
export function compactUrlLines(lines: readonly string[], host: SchemeHost): string[] {
	return lines.map(line => COMPACT_URLS[schemeOf(line)]?.(host) ?? line);
}

/** The full lines {@link compactUrlLines} shortens, for `help://read/urls`. */
export function fullUrlLines(router: InternalUrlRouter): string[] {
	const host: SchemeHost = {
		skillUriAccess: false,
		ruleCount: 0,
		securityEnabled: false,
		settingsApproval: true,
		crossInstanceAgents: true,
		subagent: false,
	};
	return router.describe(host).filter(line => schemeOf(line) in COMPACT_URLS);
}
