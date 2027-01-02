import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { createRoot, effect, signal } from "@oh-my-pi/pi-tui";
import { type IdleCountdown, idleCountdown } from "@oh-my-pi/pi-coding-agent/ui/forms/html-form/countdown";
import type { ExtensionHostUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { elicitHandler } from "@oh-my-pi/pi-coding-agent/mcp/elicitation";
import {
	approvalRequest,
	createErideApprovalExtension,
	formRequest,
	formResult,
	requestEride,
	type ErideApprovalRequest,
	type ErideReply,
	type ErideRequest,
} from "@oh-my-pi/pi-coding-agent/eride-ask";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { parseHtmlForm } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import { useSessionHarness } from "./helpers/agent-session-9";
import { stubTool, toolCallResponse } from "./helpers/agent-session-8";

const WINDOW = "0f8fad5b-d9cb-469f-a165-70867728950e";

// This shell may itself run inside eride: no test here reaches the real control socket.
const saved: [string, string | undefined][] = [];
beforeEach(() => {
	for (const key of ["ERIDE_SOCKET", "ERIDE_WINDOW_UUID"] as const) {
		saved.push([key, process.env[key]]);
		delete process.env[key];
	}
});
afterEach(() => {
	for (const [key, value] of saved.splice(0)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

const FORM = `<form><input type="hidden" name="ctx" value="abc">
<h2>Release</h2>
<p>Ship the <strong>new</strong> build.</p>
<fieldset><legend>Which channel?</legend>
  <label><input type="radio" name="channel" value="stable" checked> Stable</label>
  <label><input type="radio" name="channel" value="beta" disabled> Beta</label>
  <label><input type="radio" name="channel" value="rc"> RC</label>
</fieldset>
<p>Include</p>
<label><input type="checkbox" name="bits" value="notes"> Notes</label><label><input type="checkbox" name="bits" value="bin"> Binaries</label>
<label>Message <textarea name="msg" rows="3" minlength="2" maxlength="40" placeholder="Say it"></textarea></label>
<label>Retries <input type="number" name="retries" min="0" max="9" value="1" required></label>
</form>`;

/** A fake eride: records each line it receives and hands it to `onLine`, which may write back. */
function fakeEride(onLine: (socket: { write(text: string | Uint8Array): void; end(): void }, line: string) => void) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eride-ask-"));
	const socketPath = path.join(dir, "s.sock");
	const received = Promise.withResolvers<void>();
	const hungUp = Promise.withResolvers<void>();
	const state = { lines: [] as string[], received: received.promise, hungUp: hungUp.promise };
	const server = Bun.listen({
		unix: socketPath,
		socket: {
			data(socket, chunk) {
				for (const line of chunk.toString().split("\n").filter(Boolean)) {
					state.lines.push(line);
					onLine(socket, line);
				}
				received.resolve();
			},
			close() {
				hungUp.resolve();
			},
		},
	});
	return {
		env: { ERIDE_SOCKET: socketPath, ERIDE_WINDOW_UUID: WINDOW } as NodeJS.ProcessEnv,
		state,
		stop: () => {
			server.stop(true);
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** The request of the one line a fake eride got. */
function requestOf(line: string): ErideRequest {
	expect(line).toMatch(new RegExp(`^window=${WINDOW} request \\{.*\\}$`));
	return JSON.parse(line.slice(`window=${WINDOW} request `.length)) as ErideRequest;
}

describe("eride form request", () => {
	const form = parseHtmlForm(FORM);
	const request = formRequest(form, { who: "omp · Fix release" });

	it("is the form in document order: blocks, then each named field labeled with its question, never twice", () => {
		expect(request).toMatchObject({ v: 1, kind: "form", who: "omp · Fix release", title: "Release" });
		const items = request.items;
		// The title heading is dropped; the paragraph is a block; the legend is the radio group's question, so
		// it is its label and not a block too.
		expect(items[0]).toEqual({ kind: "body", text: "Ship the new build." });
		expect(items[1]).toEqual({
			field: "single",
			id: "0",
			label: "Which channel?",
			options: [
				{ label: "Stable", chosen: true },
				{ label: "RC", chosen: false },
			],
			other: true,
			notes: true,
		});
		expect(items.filter(item => "kind" in item)).toEqual([{ kind: "body", text: "Ship the new build." }]);
	});

	it("sends only enabled options, chosen flags, Other and the rules of text and number fields", () => {
		const items = request.items;
		const channel = items.find(item => "field" in item && item.label === "Which channel?");
		expect(channel).toMatchObject({
			field: "single",
			options: [{ label: "Stable", chosen: true }, { label: "RC" }],
			other: true,
			notes: true,
		});
		const bits = items.find(item => "field" in item && "options" in item && item.field === "multi");
		expect(bits).toMatchObject({
			field: "multi",
			label: "Include",
			options: [{ label: "Notes" }, { label: "Binaries" }],
			other: true,
			notes: true,
		});
		const msg = items.find(item => "field" in item && item.field === "text");
		expect(msg).toMatchObject({
			field: "text",
			label: "Message",
			rows: 3,
			placeholder: "Say it",
			min_len: 2,
			max_len: 40,
			value: undefined,
		});
		const retries = items.find(item => "field" in item && item.field === "number");
		expect(retries).toMatchObject({ field: "number", label: "Retries", min: 0, max: 9, value: "1", required: true });
	});

	it("carries decline and the timeout", () => {
		const withOptions = formRequest(form, { who: "omp", decline: true, timeout_ms: 5000 });
		expect(withOptions).toMatchObject({ decline: true, timeout_ms: 5000 });
		expect(request).not.toHaveProperty("decline");
	});

	it("turns pictures, diagrams and mermaid into notes", () => {
		const media = parseHtmlForm(
			`<form><p>Look</p><img src="/tmp/a.png" alt="Chart"><svg aria-label="Flow"></svg><pre class="mermaid">graph TD; A-->B</pre><input name="ok" value="x"></form>`,
		);
		const items = formRequest(media, { who: "omp" }).items;
		expect(
			items.filter(item => "kind" in item && item.kind === "note").map(note => (note as { text: string }).text),
		).toEqual(["[Image: Chart] /tmp/a.png", "[Diagram: Flow]", "Mermaid diagram:\ngraph TD; A-->B"]);
	});
});

describe("eride form reply", () => {
	const form = parseHtmlForm(FORM);

	const answer = (answers: unknown): ErideReply => ({ status: "answered", answers: answers as never });

	it("maps picks by index past disabled options, joins Other into a multi, and types text and numbers", () => {
		const result = formResult(
			form,
			answer([
				{ id: "0", picks: [1] },
				{ id: "1", picks: [0, 1], other: "docs" },
				{ id: "2", text: "hi there" },
				{ id: "3", number: 4 },
			]),
		);
		expect(result).toEqual({
			data: { ctx: "abc", channel: "rc", bits: ["notes", "bin", "docs"], msg: "hi there", retries: 4 },
		});
		// Other alone on a single, and a number answered as text.
		expect(formResult(form, answer([{ id: "0", picks: [], other: "edge" }]))).toEqual({
			data: { ctx: "abc", channel: "edge", bits: [], msg: "", retries: "" },
		});
	});

	it("takes a field without an answer as emptied by the user, not as its preset", () => {
		expect(formResult(form, answer([{ id: "2", text: "x" }]))).toEqual({
			data: { ctx: "abc", bits: [], msg: "x", retries: "" },
		});
	});

	it("gives cards true, false or nothing, and their notes as the swipe deck does", () => {
		const deck = parseHtmlForm(
			`<booldeck><card name="a" yes="Keep" no="Drop"><p>First?</p><p>More</p></card><card name="b"><p>Second?</p></card></booldeck>`,
		);
		const request = formRequest(deck, { who: "omp" });
		expect(request.title).toBe("First?");
		const field = request.items.find(item => "field" in item && item.field === "deck");
		expect(field).toEqual({
			field: "deck",
			id: "deck",
			cards: [
				{ question: "First?", yes: "Keep", no: "Drop", body: [{ kind: "body", text: "More" }] },
				{ question: "Second?", yes: "Yes", no: "No", body: [] },
			],
			notes: true,
		});
		const result = formResult(deck, answer([{ id: "deck", verdicts: ["no", null], notes: ["too old", "later"] }]));
		expect(result).toEqual({
			data: { a: false },
			notes: [
				{ name: "a", question: "First?", option: "Drop", value: false, text: "too old" },
				{ name: "b", question: "Second?", option: "Skip", text: "later" },
			],
		});
	});

	it("carries an option's note with its answer, chosen or not", () => {
		const form = parseHtmlForm(FORM);
		// eride numbers notes by the option index it sent, disabled options gone; the RC option (index 1) is
		// noted without being chosen, and the Other text rides as it does.
		const result = formResult(form, answer([{ id: "0", picks: [], other: "edge", notes: ["", "too bleeding"] }]));
		expect(result).toEqual({
			data: { ctx: "abc", channel: "edge", bits: [], msg: "", retries: "" },
			notes: [{ name: "channel", question: "Which channel?", option: "RC", unchosen: true, text: "too bleeding" }],
		});
		// A chosen checkbox's note reports the value it submits, and an empty note is none.
		const bits = formResult(form, answer([{ id: "1", picks: [1], notes: ["", "keep the old ones"] }]));
		expect(bits).toEqual({
			data: { ctx: "abc", bits: ["bin"], msg: "", retries: "" },
			notes: [{ name: "bits", question: "Include", option: "Binaries", value: "bin", text: "keep the old ones" }],
		});
	});

	it("is a decline, or nothing that counts as an answer", () => {
		expect(formResult(form, { status: "declined" })).toBe("decline");
		for (const reply of [undefined, { status: "withdrawn" }, { status: "error", error: "too large" }] as const)
			expect(formResult(form, reply)).toBeUndefined();
	});
});

describe("the ask countdown", () => {
	it("starts over on each `active` line's bump", () => {
		const activity = signal(0);
		const clock = signal(0);
		let expired = 0;
		let countdown: IdleCountdown | undefined;
		const left: (number | undefined)[] = [];
		// The dialog draws the time left on every tick of the clock.
		createRoot(() => {
			countdown = idleCountdown(
				100,
				() => clock(),
				() => void expired++,
				activity,
			);
			effect(() => void (clock(), left.push(countdown!.remaining())));
		});
		clock.set(80);
		activity.set(1); // eride: the user is editing
		expect(left.at(-1)).toBe(100);
		clock.set(150);
		expect(left.at(-1)).toBe(30);
		expect(expired).toBe(0);
		activity.set(2);
		expect(left.at(-1)).toBe(100);
		// Without a bump the time runs out; one after that does not revive the dialog's countdown.
		clock.set(260);
		expect(expired).toBe(1);
		activity.set(3);
		expect(left.at(-1)).toBeUndefined();
		expect(expired).toBe(1);
	});
});

describe("eride request over a socket", () => {
	const stops: (() => void)[] = [];
	afterEach(() => {
		for (const stop of stops.splice(0)) stop();
	});

	it("sends the window's line and resolves on the final line, split across chunks and a UTF-8 character", async () => {
		const reply = Buffer.from('{"status":"answered","answers":[{"id":"0","text":"héllo"}]}\n');
		// Real timers on purpose: the writes must land as separate socket reads, the last split inside "é".
		const fake = fakeEride(socket => {
			socket.write(reply.subarray(0, 30));
			setTimeout(() => socket.write(reply.subarray(30, 44)), 5);
			setTimeout(() => {
				socket.write(reply.subarray(44, 46));
				socket.write(reply.subarray(46));
				socket.end();
			}, 10);
		});
		stops.push(fake.stop);
		const reply2 = await requestEride({
			request: { v: 1, kind: "form", who: "omp", title: "t", items: [] },
			env: fake.env,
		});
		expect(reply2).toEqual({ status: "answered", answers: [{ id: "0", text: "héllo" }] });
		expect(requestOf(fake.state.lines[0]!).kind).toBe("form");
	});

	it("reports active lines and answers an error reply as such", async () => {
		let actives = 0;
		const fake = fakeEride(socket => {
			socket.write('{"status":"active"}\n{"status":"active"}\nerror: too large\n');
			socket.end();
		});
		stops.push(fake.stop);
		const reply = await requestEride({
			request: { v: 1, kind: "approval", who: "omp", title: "t", body: [], choices: [] },
			env: fake.env,
			onActive: () => void actives++,
		});
		expect(actives).toBe(2);
		expect(reply).toEqual({ status: "error", error: "too large" });
	});

	it("sends a request larger than the socket's buffer whole", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eride-ask-"));
		const socketPath = path.join(dir, "s.sock");
		const chunks: Buffer[] = [];
		const server = Bun.listen({
			unix: socketPath,
			socket: {
				data(socket, chunk) {
					chunks.push(Buffer.from(chunk));
					if (chunk.at(-1) !== 10) return;
					socket.write('{"status":"declined"}\n');
					socket.end();
				},
			},
		});
		stops.push(() => {
			server.stop(true);
			fs.rmSync(dir, { recursive: true, force: true });
		});
		const text = "é".repeat(400_000);
		const reply = await requestEride({
			request: { v: 1, kind: "approval", who: "omp", title: "t", body: [{ kind: "code", text }], choices: [] },
			env: { ERIDE_SOCKET: socketPath, ERIDE_WINDOW_UUID: WINDOW },
		});
		expect(reply).toEqual({ status: "declined" });
		const request = requestOf(Buffer.concat(chunks).toString().trimEnd()) as ErideApprovalRequest;
		expect(request.body).toEqual([{ kind: "code", text }]);
	});

	it("aborts by hanging up, which withdraws the request", async () => {
		const fake = fakeEride(() => {});
		stops.push(fake.stop);
		const abort = new AbortController();
		const pending = requestEride({
			request: { v: 1, kind: "form", who: "omp", title: "t", items: [] },
			signal: abort.signal,
			env: fake.env,
		});
		await fake.state.received;
		abort.abort();
		expect(await pending).toBeUndefined();
		await fake.state.hungUp;
	});

	it("is nothing outside eride or when eride is unreachable", async () => {
		expect(
			await requestEride({ request: { v: 1, kind: "form", who: "omp", title: "t", items: [] }, env: {} }),
		).toBeUndefined();
		expect(
			await requestEride({
				request: { v: 1, kind: "form", who: "omp", title: "t", items: [] },
				env: { ERIDE_SOCKET: "/nonexistent/dir/s.sock", ERIDE_WINDOW_UUID: WINDOW },
			}),
		).toBeUndefined();
	});
});

// =============================================================================
// Through the session UI
// =============================================================================

/** A session UI whose local dialogs open in a composer slot that draws nothing. */
function sessionUi(sessionName = "Fix release"): ExtensionUiController {
	const ctx = {
		collabHost: undefined,
		closeLinkBrowser() {},
		shell: {
			dock: { slot: () => ({ set: () => {}, clear: () => {} }) },
			focus() {},
			native: () => false,
			size: () => ({ rows: 40 }),
		},
		statusLine: { setAwaitingAnswer() {} },
		showStatus() {},
		composer: { text: () => "", caret: () => "inline" },
		dialogVim: () => ({}),
		sessionManager: { getCwd: () => process.cwd(), getSessionName: () => sessionName },
	} as unknown as InteractiveModeContext;
	return new ExtensionUiController(ctx);
}

describe("form dialogs in eride", () => {
	const stops: (() => void)[] = [];
	afterEach(() => {
		for (const stop of stops.splice(0)) stop();
	});

	it("an eride answer closes the local dialog, wins, and is not an abandonment by the user", async () => {
		const fake = fakeEride(socket => {
			socket.write(
				'{"status":"active"}\n{"status":"answered","answers":[{"id":"0","picks":[1]},{"id":"3","number":7}]}\n',
			);
			socket.end();
		});
		stops.push(fake.stop);
		Object.assign(process.env, fake.env);
		const ui = sessionUi();
		const abandoned: unknown[] = [];
		const result = await ui.showFormDialog(FORM, {
			onAbandon: given => abandoned.push(given),
		});
		expect(result).toEqual({ data: { ctx: "abc", channel: "rc", bits: [], msg: "", retries: 7 } });
		expect(abandoned).toEqual([]);
		expect(ui.cancelAsk()).toBe(false);
	});

	it("declines an MCP elicitation from eride", async () => {
		const fake = fakeEride(socket => {
			socket.write('{"status":"declined"}\n');
			socket.end();
		});
		stops.push(fake.stop);
		Object.assign(process.env, fake.env);
		const ui = sessionUi();
		// The controller's form surface, as the session hands it to MCP elicitations.
		const handler = elicitHandler({
			hasUI: true,
			ui: { declinableFormDialog: ui.showDeclinableFormDialog.bind(ui) },
		} as unknown as AgentToolContext);
		if (!handler) throw new Error("no elicitation handler");
		const result = await handler(
			"deploy",
			{
				message: "Deploy?",
				requestedSchema: { type: "object", properties: { approve: { type: "boolean" } }, required: ["approve"] },
			},
			undefined,
		);
		expect(result).toEqual({ action: "decline" });
		expect(requestOf(fake.state.lines[0]!)).toMatchObject({ kind: "form", decline: true, who: "omp · Fix release" });
	});

	it("hangs up when the local dialog answers first", async () => {
		const fake = fakeEride(() => {});
		stops.push(fake.stop);
		Object.assign(process.env, fake.env);
		const ui = sessionUi();
		const pending = ui.showFormDialog(FORM);
		await fake.state.received;
		expect(ui.cancelAsk()).toBe(true);
		expect(await pending).toBeUndefined();
		await fake.state.hungUp;
	});

	it("an error reply leaves the TUI in charge", async () => {
		const fake = fakeEride(socket => {
			socket.write("error: store full\n");
			socket.end();
		});
		stops.push(fake.stop);
		Object.assign(process.env, fake.env);
		const ui = sessionUi();
		let settled = false;
		const pending = ui.showFormDialog(FORM).then(value => {
			settled = true;
			return value;
		});
		// omp hangs up once it has the error reply; by then its side of the race has run.
		await fake.state.hungUp;
		expect(settled).toBe(false);
		expect(ui.cancelAsk()).toBe(true);
		expect(await pending).toBeUndefined();
	});
});

// =============================================================================
// Approvals
// =============================================================================

const PROMPT = {
	full: "Allow tool: bash\nReason: rewrites the remote\nCommand: git push --force origin main",
	compact: "Allow tool: bash\nReason: rewrites the remote\nCommand: git push --force origin main",
	shellCommand: "git push --force origin main",
	session: "Approve for this session",
	grants: [
		{ scope: "folder", label: "Approve Directory: ~/src", alwaysLabel: "Always Approve Directory: ~/src" },
		{ scope: "target", label: "Approve: git push", alwaysLabel: "Always approve: git push" },
	],
} as const;
const EVENT = { toolName: "bash", reason: "rewrites the remote", prompt: PROMPT };

describe("eride approval request", () => {
	it("shows the command as code with the reason as a note, and one choice per answer, held only across sessions", () => {
		const { request, answers } = approvalRequest(EVENT, "omp");
		expect(request).toEqual({
			v: 1,
			kind: "approval",
			who: "omp",
			title: "Allow tool: bash",
			body: [
				{ kind: "code", text: "git push --force origin main" },
				{ kind: "note", text: "Reason: rewrites the remote" },
			],
			choices: [
				{ id: "once", label: "Approve Once", key: "y", tone: "primary" },
				{ id: "session", label: "Approve for this session" },
				{ id: "grant:0", label: "Approve Directory: ~/src" },
				{ id: "grant:0:always", label: "Always Approve Directory: ~/src", activation: "hold" },
				{ id: "grant:1", label: "Approve: git push" },
				{ id: "grant:1:always", label: "Always approve: git push", activation: "hold" },
				{ id: "deny", label: "Deny", key: "n", tone: "danger" },
			],
			feedback: true,
		});
		expect(answers).toEqual({
			once: "once",
			session: "session",
			"grant:0": { grant: "folder", always: false },
			"grant:0:always": { grant: "folder", always: true },
			"grant:1": { grant: "target", always: false },
			"grant:1:always": { grant: "target", always: true },
			deny: "deny",
		});
	});

	it("without a command shows the whole prompt as a diff, code or note", () => {
		const diff = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,1 +1,2 @@\n-old\n+new";
		const body = (full: string) =>
			approvalRequest({ toolName: "edit", prompt: { full, compact: "Edit" } }, "omp").request.body;
		// what stands before the diff is no part of it, and the title is not said again
		expect(body(`Edit\nPath: x\n${diff}`)).toEqual([
			{ kind: "note", text: "Path: x\ndiff --git a/x b/x" },
			{ kind: "diff", text: diff.slice(diff.indexOf("---")) },
		]);
		expect(body("Edit\n@@ -1 +1 @@\n-a\n+b")).toEqual([{ kind: "diff", text: "@@ -1 +1 @@\n-a\n+b" }]);
		expect(body("Write file: src/a.ts\n+ hello")).toEqual([{ kind: "code", text: "Write file: src/a.ts\n+ hello" }]);
		expect(body("Read file: /etc/hosts")).toEqual([{ kind: "note", text: "Read file: /etc/hosts" }]);
		// A prompt without grants offers a plain Approve, and only what it offers.
		const bare = approvalRequest({ toolName: "read", prompt: { full: "Read file", compact: "Read file" } }, "omp");
		expect(bare.request.choices).toEqual([
			{ id: "once", label: "Approve", key: "y", tone: "primary" },
			{ id: "deny", label: "Deny", key: "n", tone: "danger" },
		]);
	});
});

describe("eride approval extension", () => {
	const stops: (() => void)[] = [];
	afterEach(() => {
		for (const stop of stops.splice(0)) stop();
	});

	/** The extension over a recording API; `answered` resolves once an answer was given for the call. */
	function extension(env: NodeJS.ProcessEnv, options: { title?: string; resolves?: boolean } = {}) {
		Object.assign(process.env, env);
		const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
		const resolved: { id: string; answer: unknown }[] = [];
		const sent: { text: string; options: unknown }[] = [];
		const answered = Promise.withResolvers<void>();
		const ctx = {
			ui: { notify: () => {} },
			resolveToolApproval: (id: string, answer: unknown) => {
				resolved.push({ id, answer });
				answered.resolve();
				return options.resolves ?? true;
			},
		};
		const api = {
			on: (name: string, handler: never) => void handlers.set(name, handler),
			getSessionName: () => options.title,
			sendUserMessage: async (text: string, sendOptions: unknown) => void sent.push({ text, options: sendOptions }),
		};
		createErideApprovalExtension()(api as never);
		return {
			resolved,
			sent,
			answered: answered.promise,
			request: (e: unknown) => handlers.get("tool_approval_requested")!(e, ctx),
			resolvedEvent: (e: unknown) => handlers.get("tool_approval_resolved")!(e, ctx),
		};
	}

	const event = (extra: object = {}) => ({
		type: "tool_approval_requested",
		approvalId: "ap-1",
		toolCallId: "call-1",
		sessionId: "s",
		toolName: "bash",
		reason: "rewrites the remote",
		approvalMode: "always-ask",
		prompt: PROMPT,
		safetyChecks: false,
		answerable: true,
		...extra,
	});

	it.each([
		["once", "once"],
		["session", "session"],
		["grant:0", { grant: "folder", always: false }],
		["grant:0:always", { grant: "folder", always: true }],
		["grant:1:always", { grant: "target", always: true }],
		["deny", "deny"],
	])("answers %s with %j", async (choice, answer) => {
		const fake = fakeEride((socket, line) => {
			requestOf(line);
			socket.write(`${JSON.stringify({ status: "answered", choice })}\n`);
			socket.end();
		});
		stops.push(fake.stop);
		const ext = extension(fake.env, { title: "Fix release" });
		ext.request(event());
		await ext.answered;
		expect(ext.resolved).toEqual([{ id: "ap-1", answer }]);
		expect((requestOf(fake.state.lines[0]!) as ErideApprovalRequest).who).toBe("omp · Fix release");
		expect(ext.sent).toEqual([]);
	});

	it("sends feedback as steering once the approval resolved, and nothing for an answer that did not count", async () => {
		const answering = (feedback: string) =>
			fakeEride(socket => {
				socket.write(`${JSON.stringify({ status: "answered", choice: "deny", feedback })}\n`);
				socket.end();
			});
		const fake = answering("use postgres instead");
		stops.push(fake.stop);
		const ext = extension(fake.env);
		ext.request(event());
		await ext.answered;
		expect(ext.sent).toEqual([{ text: "Denied: use postgres instead", options: { deliverAs: "steer" } }]);

		const refused = answering("late");
		stops.push(refused.stop);
		const late = extension(refused.env, { resolves: false });
		late.request(event());
		await late.answered;
		expect(late.sent).toEqual([]);
	});

	it("hangs up when omp's own dialog answered and for a call it may not answer", async () => {
		const fake = fakeEride(() => {});
		stops.push(fake.stop);
		const ext = extension(fake.env);
		ext.request(event());
		await fake.state.received;
		ext.resolvedEvent({ approvalId: "ap-1" });
		await fake.state.hungUp;

		// A call only the host may answer never reaches eride.
		const quiet = fakeEride(() => {});
		stops.push(quiet.stop);
		extension(quiet.env).request(event({ answerable: false }));
		expect(quiet.state.lines).toEqual([]);
	});
});

describe("feedback after an eride approval", () => {
	const harness = useSessionHarness();
	const stops: (() => void)[] = [];
	afterEach(() => {
		for (const stop of stops.splice(0)) stop();
	});

	/**
	 * A session whose `write` tool always asks, behind the real extension runner with the eride approval
	 * extension loaded; eride answers with `choice` and `feedback`. The TUI's own approval dialog is a
	 * promise that never resolves, as an idle user would be.
	 */
	async function approvedSession(choice: "once" | "deny", feedback: string) {
		const fake = fakeEride(socket => {
			socket.write(`${JSON.stringify({ status: "answered", choice, feedback })}\n`);
			socket.end();
		});
		stops.push(fake.stop);
		Object.assign(process.env, fake.env);
		const sessionManager = SessionManager.inMemory(harness.dir.path());
		const runner = await harness.extensions(createErideApprovalExtension(), sessionManager);
		const tool = { ...stubTool("write"), approval: "write" } as AgentTool;
		const settings = { "compaction.enabled": false, "tools.approvalMode": "always-ask" };
		const isolated = Settings.isolated(settings);
		const { session, mock } = harness.create({
			tools: [new ExtensionToolWrapper(tool, runner) as unknown as AgentTool],
			settings,
			mock: {
				responses: [toolCallResponse("write", { path: "test.txt", content: "hello" }), { content: ["done"] }],
			},
			sessionManager,
			extensionRunner: runner,
			agent: {
				getToolContext: toolCall =>
					({
						toolCall,
						primarySessionToolCall: true,
						sessionManager,
						settings: isolated,
						isIdle: () => !session.isStreaming,
						hasQueuedMessages: () => false,
						abort: () => {},
					}) as unknown as AgentToolContext,
			},
		});
		runner.initialize(
			{
				sendMessage: () => {},
				sendUserMessage: (text, options) => session.sendUserMessage(text, options),
				appendEntry: () => {},
				setLabel: () => {},
				getActiveTools: () => ["write"],
				getAllTools: () => [],
				setActiveTools: async () => {},
				getCommands: () => [],
				setModel: async () => false,
				getThinkingLevel: () => undefined,
				setThinkingLevel: () => {},
				getSessionName: () => "Fix release",
				setSessionName: async () => {},
			},
			{
				getModel: () => undefined,
				isIdle: () => true,
				abort: () => {},
				hasPendingMessages: () => false,
				shutdown: () => {},
				getContextUsage: () => undefined,
				compact: async () => {},
				getSystemPrompt: () => [],
				getSkills: () => [],
				setSkillHidden: async () => {},
			},
			undefined,
			{ approve: () => new Promise<never>(() => {}), notify: () => {} } as unknown as ExtensionHostUIContext,
			"tui",
		);
		await session.prompt("go");
		await session.waitForIdle();
		return { mock, lines: fake.state.lines };
	}

	/** Where the model was shown the tool result of the stub call and the user's feedback, in one request. */
	function order(mock: MockModel): { tool: number; user: number; result: string } {
		for (const call of [...mock.calls].reverse()) {
			const messages = call.context.messages as { role: string; content: unknown }[];
			const tool = messages.findIndex(message => message.role === "toolResult");
			const user = messages.findIndex(
				message => message.role === "user" && JSON.stringify(message.content).includes("the database"),
			);
			if (tool !== -1 && user !== -1) return { tool, user, result: JSON.stringify(messages[tool]!.content) };
		}
		throw new Error("the model never saw both the tool result and the feedback");
	}

	it("shows the model a denial's tool result first, then the user's text", async () => {
		const { mock, lines } = await approvedSession("deny", "please use the database");
		expect(lines).toHaveLength(1);
		const { tool, user, result } = order(mock);
		expect(result).toMatch(/[Dd]enied|[Rr]ejected/);
		expect(tool).toBeLessThan(user);
	});

	it("shows the model an approval's tool result first, then the user's text", async () => {
		const { mock } = await approvedSession("once", "but check the database after");
		const { tool, user, result } = order(mock);
		expect(result).toContain("ok");
		expect(tool).toBeLessThan(user);
	});
});
