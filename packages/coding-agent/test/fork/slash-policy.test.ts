import { afterEach, describe, expect, it } from "bun:test";
import {
	buildTuiBuiltinSlashCommands,
	BUILTIN_SLASH_COMMAND_RESERVED_NAMES,
	executeBuiltinSlashCommand,
	lookupBuiltinSlashCommand,
} from "../../src/slash-commands/builtin-registry";
import type { TuiSlashCommandRuntime } from "../../src/slash-commands/types";
import {
	DEFAULT_DISABLED_SLASH_COMMANDS,
	installSlashPolicy,
	resetSlashPolicy,
	SLASH_ENABLE_ENV,
} from "../../src/fork/slash-policy";

/** Every disabled command is a real builtin name, so the policy list cannot silently rot. */
it("disabled list only names registered builtin commands", () => {
	for (const name of Object.keys(DEFAULT_DISABLED_SLASH_COMMANDS)) {
		expect(lookupBuiltinSlashCommand(name), name).toBeDefined();
	}
});

describe("slash policy", () => {
	afterEach(() => resetSlashPolicy());

	it("keeps every builtin available before install, so direct callers are unaffected", () => {
		expect(lookupBuiltinSlashCommand("collab")).toBeDefined();
		expect(lookupBuiltinSlashCommand("tree")).toBeDefined();
		expect(buildTuiBuiltinSlashCommands(fakeRuntime()).some(cmd => cmd.name === "collab")).toBeTrue();
	});

	it("removes disabled commands from lookup, autocomplete, and reserved-name shadows remain blocked", () => {
		installSlashPolicy({});
		for (const name of Object.keys(DEFAULT_DISABLED_SLASH_COMMANDS)) {
			expect(lookupBuiltinSlashCommand(name), name).toBeUndefined();
		}
		const tui = buildTuiBuiltinSlashCommands(fakeRuntime()).map(cmd => cmd.name);
		expect(tui).not.toContain("collab");
		expect(tui).not.toContain("tree");
		expect(tui).toContain("new");
		expect(tui).toContain("systemprompt");
		// Disabled names stay reserved: extensions and file commands cannot take them over.
		for (const name of Object.keys(DEFAULT_DISABLED_SLASH_COMMANDS)) {
			expect(BUILTIN_SLASH_COMMAND_RESERVED_NAMES.has(name), name).toBeTrue();
		}
	});

	it("keeps enabled commands dispatchable and consumes a disabled one with a status naming the env var", async () => {
		installSlashPolicy({});
		const statuses: string[] = [];
		const runtime = fakeRuntime(statuses);
		expect(await executeBuiltinSlashCommand("/collab", runtime)).toBeTrue();
		expect(statuses[0]).toContain(`${SLASH_ENABLE_ENV}=collab`);
	});

	it("re-enables a command by its primary name or an alias, and `all` restores everything", () => {
		installSlashPolicy({ [SLASH_ENABLE_ENV]: "collab,worktree" });
		expect(lookupBuiltinSlashCommand("collab")).toBeDefined();
		expect(lookupBuiltinSlashCommand("wt")).toBeDefined();
		expect(lookupBuiltinSlashCommand("tree")).toBeUndefined();
		expect(lookupBuiltinSlashCommand("plugins")).toBeUndefined();

		installSlashPolicy({ [SLASH_ENABLE_ENV]: "all" });
		expect(lookupBuiltinSlashCommand("modelpreset")).toBeDefined();
		expect(lookupBuiltinSlashCommand("perf")).toBeDefined();
	});
});

/** Minimal TUI runtime: only the disabled path reads it (`ctx.showStatus`). */
function fakeRuntime(statuses?: string[]): TuiSlashCommandRuntime {
	return {
		ctx: {
			showStatus: (text: string) => statuses?.push(text),
		},
	} as unknown as TuiSlashCommandRuntime;
}
