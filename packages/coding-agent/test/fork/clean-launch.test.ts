import { describe, expect, it } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { BARE_TOOLS, CLEAN_TOOLS } from "@oh-my-pi/pi-coding-agent/fork/clean-launch";

describe("--clean", () => {
	it("means the same launch as the switches it replaces", () => {
		const rest = ["--model", "anthropic/claude-opus-5-6:high", "--tools", "write", "@brief.md", "Write it."];
		const clean = parseArgs(["--clean", ...rest]);
		const long = parseArgs([
			"--no-tools",
			"--no-context-files",
			"--no-rules",
			"--no-skills",
			"--no-extensions",
			"--no-lsp",
			"--no-title",
			"--append-system-prompt=",
			...rest,
		]);
		expect({ ...clean, clean: undefined }).toEqual({ ...long, clean: undefined });
		expect(clean.tools).toEqual(["write"]);
	});

	it("falls back to the core tools, and to none under an explicit --no-tools", () => {
		expect(parseArgs(["--clean"]).tools).toEqual([...CLEAN_TOOLS]);
		expect(parseArgs(["--clean", "--no-tools"]).tools).toBeUndefined();
	});

	it("keeps an explicit append prompt", () => {
		expect(parseArgs(["--clean", "--append-system-prompt", "Be brief."]).appendSystemPrompt).toBe("Be brief.");
	});

	it("refuses an extension it would silently ignore", () => {
		expect(() => parseArgs(["--clean", "-e", "./ext.ts"])).toThrow("--clean cannot be combined");
	});
});

describe("--bare", () => {
	it("is --clean with only bash and edit", () => {
		const bare = parseArgs(["--bare"]);
		expect(bare.tools).toEqual([...BARE_TOOLS]);
		const clean = parseArgs(["--clean"]);
		expect<unknown>({ ...bare, bare: undefined, tools: clean.tools }).toEqual({ ...clean, bare: undefined });
		expect(parseArgs(["--bare", "--tools", "read,bash"]).tools).toEqual(["read", "bash"]);
	});

	it("refuses inputs it would silently ignore", () => {
		expect(() => parseArgs(["--bare", "-e", "./ext.ts"])).toThrow("--bare cannot be combined");
		expect(() => parseArgs(["--bare", "--system-prompt-template", "t.md"])).toThrow("--bare cannot be combined");
	});
});
