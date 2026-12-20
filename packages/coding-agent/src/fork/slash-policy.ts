/**
 * Fork policy: builtin slash commands that are off by default on the user surface (TUI and ACP).
 *
 * The policy is inert until {@link installSlashPolicy} runs, so library consumers and tests that drive
 * `executeBuiltinSlashCommand` directly keep every command. Disabled names stay in the builtin
 * reserved-name sets, so extensions and file commands cannot shadow them.
 *
 * `OMP_ENABLE_SLASH=name[,name...]` re-enables commands (a name or an alias); `all` re-enables every one.
 */

export const SLASH_ENABLE_ENV = "OMP_ENABLE_SLASH";

/** Builtin command names (primary names) disabled by default. */
export const DEFAULT_DISABLED_SLASH_COMMANDS: Readonly<Record<string, true>> = {
	// Collaboration and sharing.
	collab: true,
	join: true,
	leave: true,
	share: true,
	export: true,
	dump: true,
	copy: true,
	open: true,
	// Voice, recording, approvals, and niche toggles.
	live: true,
	record: true,
	"forget-approvals": true,
	force: true,
	computer: true,
	"extended-context": true,
	sampling: true,
	secrets: true,
	schedule: true,
	// Experimental agent modes.
	ratchet: true,
	cleanse: true,
	tan: true,
	omfg: true,
	loop: true,
	"plan-review": true,
	shake: true,
	skillful: true,
	// Workspace directories.
	wt: true,
	"add-dir": true,
	"remove-dir": true,
	dirs: true,
	// Session management.
	delete: true,
	retry: true,
	debug: true,
	local: true,
	tree: true,
	fork: true,
	// Plugins and skills management.
	marketplace: true,
	plugins: true,
	skills: true,
	extensions: true,
	// Git and profiling (outside omp).
	git: true,
	commit: true,
	perf: true,
	// Overlaps with /new, /compact, and /model.
	clear: true,
	fresh: true,
	handoff: true,
	modelpreset: true,
};

interface SlashPolicyState {
	/** Policy installed; before that no command is disabled. */
	installed: boolean;
	enableAll: boolean;
	enabled: ReadonlySet<string>;
}

let state: SlashPolicyState = { installed: false, enableAll: false, enabled: new Set() };

/** Names listed in `OMP_ENABLE_SLASH`: comma-separated, case-insensitive, optional leading slash. */
function parseEnabled(raw: string | undefined): { all: boolean; names: Set<string> } {
	const names = new Set<string>();
	let all = false;
	for (const part of (raw ?? "").split(",")) {
		const name = part.trim().replace(/^\//, "").toLowerCase();
		if (name === "all") all = true;
		else if (name) names.add(name);
	}
	return { all, names };
}

/** Activate the policy, reading `OMP_ENABLE_SLASH` from `env`. */
export function installSlashPolicy(env: Readonly<Record<string, string | undefined>> = process.env): void {
	const { all, names } = parseEnabled(env[SLASH_ENABLE_ENV]);
	state = { installed: true, enableAll: all, enabled: names };
}

/** Return to the inert state (every command available). */
export function resetSlashPolicy(): void {
	state = { installed: false, enableAll: false, enabled: new Set() };
}

/** Whether the policy disables `command`; an alias in `OMP_ENABLE_SLASH` re-enables its command. */
export function isSlashCommandDisabled(command: { name: string; aliases?: readonly string[] }): boolean {
	if (!state.installed || state.enableAll) return false;
	if (DEFAULT_DISABLED_SLASH_COMMANDS[command.name] !== true) return false;
	if (state.enabled.has(command.name)) return false;
	return !command.aliases?.some(alias => state.enabled.has(alias));
}

/** Status line shown when a disabled command is typed. */
export function disabledSlashCommandMessage(name: string): string {
	return `/${name} is disabled. Set ${SLASH_ENABLE_ENV}=${name} to enable it.`;
}
