/**
 * `--bare`: `--clean` (see `clean-launch.ts`) without the bundled prompt. The model gets the OS, date and
 * cwd, any `--system-prompt`/`--append-system-prompt` text, and short tool descriptions.
 */
import * as os from "node:os";
import { prompt } from "@oh-my-pi/pi-utils";
import { cfgAdvisorEnabled } from "../advisor/settings";
import type { Args } from "../cli/args";
import type { Settings } from "../config/settings";
import { cfgEditMode, cfgEditModelVariants } from "../edit/settings";
import bareSystemPromptTemplate from "../prompts/system/bare-system-prompt.md" with { type: "text" };
import type { CreateAgentSessionOptions } from "../sdk";
import { cfgSpotlightExperimentEnabled } from "../spotlight/settings";
import { resolvePromptInput } from "../system-prompt";
import { cfgToolsIntentTracing } from "../tools/settings";
import { formatLocalCalendarDate } from "../utils/local-date";
import { normalizePromptPath } from "../utils/prompt-path";

export async function applyBareSession(
	parsed: Args,
	settings: Settings,
	options: CreateAgentSessionOptions,
	cwd: string,
): Promise<void> {
	// Each of these adds context, or (edit variants) a syntax that needs the `read` tool.
	cfgToolsIntentTracing.override(settings, false);
	cfgEditMode.override(settings, "sloppy");
	cfgEditModelVariants.override(settings, {});
	cfgAdvisorEnabled.override(settings, false);
	cfgSpotlightExperimentEnabled.override(settings, false);

	const [custom, append] = await Promise.all([
		resolvePromptInput(parsed.systemPrompt, "system prompt"),
		resolvePromptInput(parsed.appendSystemPrompt, "append system prompt"),
	]);
	const base =
		custom ??
		prompt
			.render(bareSystemPromptTemplate, {
				os: `${os.platform()} ${os.release()}`,
				arch: os.arch(),
				date: formatLocalCalendarDate(),
				cwd: normalizePromptPath(cwd),
			})
			.trim();
	const blocks = append ? [base, append] : [base];
	options.bare = true;
	options.systemPrompt = () => blocks;
}
