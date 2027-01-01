import type { Args } from "../cli/args";
import { CliUsageError } from "../cli/usage-error";

/** What a `--clean` session can use when `--tools` does not say. */
export const CLEAN_TOOLS = ["read", "bash", "edit", "write", "grep", "glob"] as const;
/** What a `--bare` session can use when `--tools` does not say. */
export const BARE_TOOLS = ["bash", "edit"] as const;

/**
 * Expand `--clean` into the single switches it stands for, so every consumer
 * keeps reading only those. `noTools` seals the tool list: no MCP servers,
 * extensions, memory or auto-learn, for subagents too.
 *
 * `--bare` is `--clean` with fewer tools; `bare-session.ts` does the rest.
 */
export function applyCleanLaunch(args: Args): void {
	if (args.bare) {
		if (args.systemPromptTemplate !== undefined) {
			throw new CliUsageError("--bare cannot be combined with --system-prompt-template");
		}
		args.clean = true;
	}
	if (!args.clean) return;
	if (args.extensions?.length || args.hooks?.length || args.trustedExtensions?.length) {
		throw new CliUsageError(
			`${args.bare ? "--bare" : "--clean"} cannot be combined with --extension, -e, --hook, or --trusted-extension`,
		);
	}
	// `--no-tools` without `--tools` still means none.
	if (!args.noTools) args.tools ??= [...(args.bare ? BARE_TOOLS : CLEAN_TOOLS)];
	args.noTools = true;
	args.noExtensions = true;
	args.noSkills = true;
	args.noRules = true;
	args.noContextFiles = true;
	args.noLsp = true;
	args.noTitle = true;
	// An explicit append text, even an empty one, keeps APPEND_SYSTEM.md out.
	args.appendSystemPrompt ??= "";
}
