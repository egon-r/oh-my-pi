import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	ExtensionFormDialogResult,
	ExtensionUIDialogOptions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { AskToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/ask";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { AskTool } from "@oh-my-pi/pi-coding-agent/tools/ask";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";

// One radio group with no explicit "Other" option: parse gives it the automatic Other row, which used to
// suppress every popup button.
const RADIO_FORM = `<form><fieldset><legend>Which database?</legend>
  <label><input type="radio" name="db" value="Postgres"> Postgres</label>
  <label><input type="radio" name="db" value="SQLite"> SQLite</label>
</fieldset></form>`;

const MIXED_FORM = `<form>
  <fieldset><legend>Deploy?</legend>
    <label><input type="radio" name="go" value="now"> now</label>
    <label><input type="radio" name="go" value="later"> later</label>
  </fieldset>
  <p>Notes</p>
  <textarea name="notes"></textarea>
</form>`;

function createSession(overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "ask.notify": "off" }),
		...overrides,
		canPromptUser: overrides.canPromptUser ?? overrides.hasUI ?? true,
	} as ToolSession;
}

type FormDialog = (
	html: string,
	dialogOptions?: ExtensionUIDialogOptions,
) => Promise<ExtensionFormDialogResult | undefined>;

function createContext(formDialog: FormDialog): AgentToolContext {
	return { hasUI: true, ui: { formDialog }, abort: () => {} } as unknown as AgentToolContext;
}

function ask(formDialog: FormDialog, html: string, signal?: AbortSignal, overrides: Partial<ToolSession> = {}) {
	return new AskTool(createSession(overrides)).execute("ask", { html }, signal, undefined, createContext(formDialog));
}

function text(result: AgentToolResult<AskToolDetails>): string {
	const block = result.content[0];
	if (block?.type !== "text") throw new Error("no text block");
	return block.text;
}

/** A prompt surface that never answers on its own and rejects when its signal aborts (like the TUI's). */
function openSurface(options?: ExtensionUIDialogOptions): Promise<never> {
	const { promise, reject } = Promise.withResolvers<never>();
	options?.signal?.addEventListener(
		"abort",
		() => {
			const error = new Error("dialog aborted");
			error.name = "AbortError";
			reject(error);
		},
		{ once: true },
	);
	return promise;
}

const dirs: string[] = [];
const servers: { stop(): void }[] = [];
const savedEnv: [string, string | undefined][] = [];

beforeEach(() => {
	// This shell may itself run inside eride: keep the race off the real control socket.
	for (const key of ["ERIDE_SOCKET", "ERIDE_WINDOW"] as const) {
		savedEnv.push([key, process.env[key]]);
		delete process.env[key];
	}
});

afterEach(() => {
	vi.useRealTimers();
	for (const server of servers.splice(0)) server.stop();
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	for (const [key, value] of savedEnv.splice(0)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

/** A fake eride: records each line and answers with `reply` (or never, with null). */
function fakeEride(reply: string | null) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eride-ask-form-"));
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

describe("AskTool form dialog in eride", () => {
	it("answers a single-choice form from a popup button, exactly like its TUI pick", async () => {
		// Baseline: the same form answered by the dialog itself, eride out of the picture.
		const tui = await ask(() => Promise.resolve({ data: { db: "Postgres" } }), RADIO_FORM);

		const { env, state } = fakeEride("Postgres");
		Object.assign(process.env, env);
		let formSignal: AbortSignal | undefined;
		const picked = await ask((_html, options) => {
			formSignal = options?.signal;
			return openSurface(options);
		}, RADIO_FORM);

		expect(state.lines).toEqual(["window=3 ask 0 Which database?||Postgres|SQLite"]);
		expect(text(picked)).toBe(text(tui));
		expect(picked.details).toEqual(tui.details);
		expect(formSignal?.aborted).toBe(true);
	});

	it("asks buttonless for a form the popup cannot answer, and withdraws it when the dialog answers", async () => {
		const { env, state } = fakeEride(null);
		Object.assign(process.env, env);
		// The dialog answers only once the popup could appear: after the line reached the fake eride.
		const outcome = await ask(async () => {
			await state.received;
			return { data: { go: "now", notes: "ok" } };
		}, MIXED_FORM);

		// The second question is the bare textarea's (its own label is its name), as a field-by-field
		// host would title it.
		expect(state.lines).toEqual(["window=3 ask 0 Deploy?|notes"]);
		expect(text(outcome)).toContain('"go": "now"');
		expect(text(outcome)).toContain('"notes": "ok"');
		await state.hungUp;
	});

	it("asks buttonless when a lone choice has more options than popup buttons", async () => {
		const { env, state } = fakeEride(null);
		Object.assign(process.env, env);
		const five = ["a", "b", "c", "d", "e"]
			.map(value => `<label><input type="radio" name="pick" value="${value}"> ${value}</label>`)
			.join("");
		const outcome = await ask(async () => {
			await state.received;
			return { data: { pick: "c" } };
		}, `<form><fieldset><legend>Pick one?</legend>${five}</fieldset></form>`);

		expect(state.lines).toEqual(["window=3 ask 0 Pick one?|"]);
		expect(text(outcome)).toContain('"pick": "c"');
		await state.hungUp;
	});

	it("withdraws the popup when the dialog's countdown submits the form", async () => {
		vi.useFakeTimers();
		const { env, state } = fakeEride(null);
		Object.assign(process.env, env);
		const pending = ask(
			(_html, options) => {
				const { promise, resolve } = Promise.withResolvers<ExtensionFormDialogResult>();
				setTimeout(() => resolve({ data: {}, timedOut: true }), options?.timeout ?? 0);
				return promise;
			},
			RADIO_FORM,
			undefined,
			{ settings: Settings.isolated({ "ask.notify": "off", "ask.timeout": 0.01 }) },
		);
		await state.received;
		vi.advanceTimersByTime(10);

		const outcome = await pending;
		expect(outcome.details?.timedOut).toBe(true);
		await state.hungUp;
	});

	it("withdraws the popup and cancels the ask when the turn aborts", async () => {
		const { env, state } = fakeEride(null);
		Object.assign(process.env, env);
		const abort = new AbortController();
		const pending = ask(() => openSurface(), RADIO_FORM, abort.signal);
		await state.received;
		abort.abort();
		await expect(pending).rejects.toThrow(new ToolAbortError("Ask input was cancelled"));
		await state.hungUp;
	});
});

describe("AskTool field-by-field in eride", () => {
	it("buttons a fallback radio group despite its automatic Other row", async () => {
		const { env, state } = fakeEride("SQLite");
		Object.assign(process.env, env);
		const outcome = await new AskTool(createSession()).execute("ask", { html: RADIO_FORM }, undefined, undefined, {
			hasUI: true,
			ui: {
				select: (_title: string, _options: unknown, options?: ExtensionUIDialogOptions) =>
					openSurface(options) as unknown as Promise<string | undefined>,
				input: () => {
					throw new Error("unexpected input");
				},
				editor: () => {
					throw new Error("unexpected editor");
				},
			},
			abort: () => {},
		} as unknown as AgentToolContext);

		expect(state.lines).toEqual(["window=3 ask 0 Which database?||Postgres|SQLite"]);
		expect(text(outcome)).toContain('"db": "SQLite"');
	});
});
