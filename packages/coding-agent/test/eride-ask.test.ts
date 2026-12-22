import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { askEride, buildAskLine, createErideApprovalExtension, parseAskReply, raceWithEride } from "../src/eride-ask";

describe("eride ask wire", () => {
	it("builds one pipe-separated line, clipping or dropping options that cannot be buttons", () => {
		expect(buildAskLine("3", { title: "Allow tool: bash", message: "rm -rf x", options: ["Approve", "Deny"] })).toBe(
			"window=3 ask 0 Allow tool: bash|rm -rf x|Approve|Deny",
		);
		expect(buildAskLine("3", { title: "Pick" })).toBe("window=3 ask 0 Pick|");
		// a separator or newline in free text is flattened, never smuggled in as a field
		expect(buildAskLine("3", { title: "a|b\nc", message: "x|y" })).toBe("window=3 ask 0 a b c|x y");
		// separators flatten inside option labels too; long labels clip to the button limit
		expect(buildAskLine("3", { title: "t", options: ["a|b"] })).toBe("window=3 ask 0 t||a b");
		expect(buildAskLine("3", { title: "t", options: ["x".repeat(33)] })).toBe(`window=3 ask 0 t||${"x".repeat(32)}`);
		// a label that clips to nothing drops all buttons: a popup must not show a truncated choice
		expect(buildAskLine("3", { title: "t", options: ["ok", "|"] })).toBe("window=3 ask 0 t|");
		// more options than buttons, or a line too long for them: the buttonless request still goes out
		expect(buildAskLine("3", { title: "t", options: ["1", "2", "3", "4", "5"] })).toBe("window=3 ask 0 t|");
		expect(
			buildAskLine("3", {
				title: "T".repeat(80),
				message: "m".repeat(300),
				options: ["x".repeat(32), "y".repeat(32), "z".repeat(32), "w".repeat(32)],
			}),
		).toBe(`window=3 ask 0 ${"T".repeat(80)}|${"m".repeat(300)}`);
		expect(buildAskLine("3", { title: "" })).toBeUndefined();
	});

	it("only an option's text is an answer", () => {
		expect(parseAskReply("Approve\n")).toBe("Approve");
		for (const other of ["local\n", "dismissed\n", "error: timeout\n", "\n"])
			expect(parseAskReply(other)).toBeUndefined();
	});
});

describe("eride ask over a socket", () => {
	const dirs: string[] = [];
	const servers: { stop(): void }[] = [];
	afterEach(() => {
		for (const s of servers.splice(0)) s.stop();
		for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
	});

	/** A fake eride: records each line and answers with `reply` (or never, with null). */
	function fakeEride(reply: string | null) {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eride-ask-"));
		dirs.push(dir);
		const socketPath = path.join(dir, "s.sock");
		const received = Promise.withResolvers<void>();
		const hungUp = Promise.withResolvers<void>();
		const state = { lines: [] as string[], received: received.promise, hungUp: hungUp.promise };
		const server = Bun.listen({
			unix: socketPath,
			socket: {
				data(s, chunk) {
					state.lines.push(chunk.toString().trim());
					received.resolve();
					if (reply !== null) {
						s.write(`${reply}\n`);
						s.end();
					}
				},
				close() {
					hungUp.resolve();
				},
			},
		});
		servers.push(server);
		return { env: { ERIDE_SOCKET: socketPath, ERIDE_WINDOW: "3" } as NodeJS.ProcessEnv, state };
	}

	it("returns the chosen option and sends the window's line", async () => {
		const { env, state } = fakeEride("Deny");
		const got = await askEride({ title: "Allow tool: bash", options: ["Approve", "Deny"] }, env);
		expect(got).toBe("Deny");
		expect(state.lines).toEqual(["window=3 ask 0 Allow tool: bash||Approve|Deny"]);
	});

	it("treats local as no answer, and an absent eride as no answer", async () => {
		expect(await askEride({ title: "t", options: ["a"] }, fakeEride("local").env)).toBeUndefined();
		expect(await askEride({ title: "t" }, {})).toBeUndefined();
		expect(
			await askEride({ title: "t" }, { ERIDE_SOCKET: "/nonexistent/s.sock", ERIDE_WINDOW: "3" }),
		).toBeUndefined();
	});

	it("aborting hangs up so eride can withdraw the popup", async () => {
		const { env, state } = fakeEride(null);
		const ac = new AbortController();
		const pending = askEride({ title: "t", options: ["a"], signal: ac.signal }, env);
		await state.received;
		ac.abort();
		expect(await pending).toBeUndefined();
		await state.hungUp;
	});

	it("an answer from eride aborts the local prompt and wins; otherwise the local answer stands", async () => {
		const { env } = fakeEride("Approve");
		const saved = { ...process.env };
		Object.assign(process.env, env);
		try {
			const result = await raceWithEride<string>(
				{ title: "Allow", options: ["Approve", "Deny"], pick: label => (label === "Approve" ? "once" : undefined) },
				undefined,
				signal => {
					const { promise, reject } = Promise.withResolvers<string>();
					signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
					return promise;
				},
			);
			expect(result).toBe("once");

			const quiet = fakeEride("local");
			Object.assign(process.env, quiet.env);
			const local = await raceWithEride<string>(
				{ title: "Allow", options: ["Approve"], pick: () => "once" },
				undefined,
				async () => "deny",
			);
			expect(local).toBe("deny");
		} finally {
			delete process.env.ERIDE_SOCKET;
			delete process.env.ERIDE_WINDOW;
			Object.assign(process.env, saved);
		}
	});

	it("is a plain pass-through outside eride", async () => {
		const saved = { socket: process.env.ERIDE_SOCKET, window: process.env.ERIDE_WINDOW };
		delete process.env.ERIDE_SOCKET;
		delete process.env.ERIDE_WINDOW;
		try {
			expect(await raceWithEride<string>({ title: "t" }, undefined, async () => "local answer")).toBe(
				"local answer",
			);
		} finally {
			if (saved.socket !== undefined) process.env.ERIDE_SOCKET = saved.socket;
			if (saved.window !== undefined) process.env.ERIDE_WINDOW = saved.window;
		}
	});

	it("the approval extension answers the call from the popup and ignores calls it cannot answer", async () => {
		const { env, state } = fakeEride("Deny");
		const saved = { socket: process.env.ERIDE_SOCKET, window: process.env.ERIDE_WINDOW };
		Object.assign(process.env, env);
		try {
			const handlers = new Map<string, (event: never, ctx: never) => void>();
			createErideApprovalExtension()({ on: (name: string, fn: never) => handlers.set(name, fn) } as never);
			const answered = Promise.withResolvers<[string, string]>();
			const ctx = { resolveToolApproval: (id: string, answer: string) => answered.resolve([id, answer]) };
			const prompt = { full: "Allow tool: bash\nCommand: ls", compact: "Allow tool: bash\nCommand: ls" };
			handlers.get("tool_approval_requested")!(
				{ answerable: false, approvalId: "x", toolName: "bash", prompt } as never,
				ctx as never,
			);
			handlers.get("tool_approval_requested")!(
				{ answerable: true, approvalId: "a1", toolName: "bash", prompt } as never,
				ctx as never,
			);
			expect(await answered.promise).toEqual(["a1", "deny"]);
			expect(state.lines).toEqual(["window=3 ask 0 Allow tool: bash|Command: ls|Approve|Deny"]);
		} finally {
			if (saved.socket === undefined) delete process.env.ERIDE_SOCKET;
			else process.env.ERIDE_SOCKET = saved.socket;
			if (saved.window === undefined) delete process.env.ERIDE_WINDOW;
			else process.env.ERIDE_WINDOW = saved.window;
		}
	});
});
