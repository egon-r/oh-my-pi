import type { SlashCommandRuntime } from "../types";
import {
	buildSystemPromptView,
	buildSystemPromptReportText,
	type SystemPromptReportOptions,
} from "../../session/system-prompt-view";

/**
 * Build the `/systemprompt` ACP/RPC text. `full` appends every section's
 * text; a number prints just that section.
 */
export async function buildSystemPromptReportFromRuntime(runtime: SlashCommandRuntime, args = ""): Promise<string> {
	const session = runtime.session;
	const view = buildSystemPromptView(session);
	const argument = args.trim().toLowerCase();
	const options: SystemPromptReportOptions =
		argument === "full"
			? { full: true }
			: Number.isInteger(Number.parseInt(argument, 10)) && Number.parseInt(argument, 10) > 0
				? { section: Number.parseInt(argument, 10) }
				: {};
	return buildSystemPromptReportText(view, options);
}
