/**
 * Questions and approvals routed to eride, the terminal workspace omp may run inside.
 *
 * eride exports `ERIDE_SOCKET` (its control socket) and `ERIDE_WINDOW_UUID` (this window's UUID, which
 * stays with it when it moves to another tab) to every window's child. When omp needs a decision (a form, a tool approval) it opens a connection, writes one
 * `window=<uuid> request <json>` line and keeps it open: eride writes `{"status":"active"}` lines while
 * the user edits, then one final reply, then closes. While eride holds the request omp draws one status
 * line in place of its own prompt ({@link ErideHold}); an answer closes it, anything else (`withdrawn`,
 * `error: …`, a hang-up) shows omp's prompt, the only way to answer then. Hanging up withdraws the request.
 * The line sent says `exclusive`: eride must withdraw rather than sit on a request it would not show.
 * See eride's docs/acp.md.
 */
import { signal, untrack } from "@oh-my-pi/pi-tui";
import { logger } from "@oh-my-pi/pi-utils";
import { flattenLine } from "@oh-my-pi/pi-utils/format";
import type {
	ExtensionApprovalAnswer,
	ExtensionApprovalPrompt,
	ExtensionFactory,
	ExtensionFormDialogResult,
	ExtensionFormDismissal,
	ToolApprovalRequestedEvent,
} from "./extensibility/extensions/types";
import { approvalOnceLabel } from "./tools/approval";
import {
	blockText,
	cardQuestion,
	cardTitle,
	choiceValue,
	defaultFormData,
	fieldQuestions,
	textValue,
	type HtmlFormValue,
	type OptionNote,
} from "./tools/html-form/data";
import type { ChoiceField, FormBlock, FormField, HtmlForm, SwipeCard, TextField } from "./tools/html-form/parse";
import { spansText } from "./tools/html-form/parse";

const WINDOW_UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

/** Whether this process runs in an eride window whose control socket is known. */
export function isInEride(env: NodeJS.ProcessEnv = process.env): boolean {
	return !!env.ERIDE_SOCKET && WINDOW_UUID.test(env.ERIDE_WINDOW_UUID ?? "");
}

/**
 * Whether eride alone shows one request: omp's prompt stays behind a status line while {@link held}.
 * {@link release} shows it — the user asked to answer here, or eride cannot answer — and is one-way.
 */
export class ErideHold {
	readonly #held = signal(true);
	/** When {@link release} ran (`Date.now()`): the prompt is on screen only since then. */
	releasedAt?: number;
	/** Run once on release: the mounted prompt takes the keys. */
	onRelease?: () => void;

	held(): boolean {
		return this.#held();
	}

	/** False when already released. */
	release(): boolean {
		if (!untrack(this.#held)) return false;
		this.releasedAt = Date.now();
		this.#held.set(false);
		this.onRelease?.();
		return true;
	}
}

/** Approvals eride holds, by tool call, for the dialog that is about to open. */
const approvalHolds = new Map<string, ErideHold>();

export function erideApprovalHold(toolCallId: string | undefined): ErideHold | undefined {
	return toolCallId === undefined ? undefined : approvalHolds.get(toolCallId);
}

/** eride's line limit; a request past it is refused there, so it is not sent. */
const LINE_MAX = 1 << 20;

// =============================================================================
// Wire types
// =============================================================================

export type ErideBlock =
	| { kind: "heading" | "body" | "note" | "code" | "diff"; text: string }
	| { kind: "list" | "numbered"; items: string[] }
	| { kind: "table"; head?: string[]; rows: string[][] };

export interface ErideOption {
	label: string;
	detail?: string;
	chosen?: boolean;
}

export interface ErideCard {
	question: string;
	yes: string;
	no: string;
	body: ErideBlock[];
}

/** One question of a form; the reply names it by `id`. */
export type ErideField =
	| {
			field: "single" | "multi";
			id: string;
			label?: string;
			help?: string;
			required?: boolean;
			options: ErideOption[];
			other?: boolean;
			other_text?: string;
			/** The options take a note each (`n`); the reply carries them by index. */
			notes?: boolean;
	  }
	| {
			field: "text" | "number" | "date" | "datetime";
			id: string;
			label?: string;
			help?: string;
			required?: boolean;
			rows?: number;
			value?: string;
			placeholder?: string;
			min_len?: number;
			max_len?: number;
			pattern?: string;
			min?: number;
			max?: number;
			integer?: boolean;
	  }
	| { field: "deck"; id: string; label?: string; help?: string; cards: ErideCard[]; notes: boolean };

export type ErideItem = ErideBlock | ErideField;

export interface ErideFormRequest {
	v: 1;
	kind: "form";
	who: string;
	title: string;
	items: ErideItem[];
	decline?: boolean;
	timeout_ms?: number;
}

export interface ErideChoice {
	id: string;
	label: string;
	key?: "y" | "n";
	tone?: "primary" | "danger";
	activation?: "hold";
}

export interface ErideApprovalRequest {
	v: 1;
	kind: "approval";
	who: string;
	title: string;
	body: ErideBlock[];
	choices: ErideChoice[];
	feedback?: boolean;
}

export type ErideRequest = ErideFormRequest | ErideApprovalRequest;

/** One field's answer; options by index among the options sent. */
export interface ErideFieldAnswer {
	id: string;
	picks?: number[];
	other?: string;
	text?: string;
	number?: number | string;
	verdicts?: (string | null)[];
	notes?: string[];
}

/** eride's final reply. */
export type ErideReply =
	| { status: "answered"; choice?: string; feedback?: string; answers?: ErideFieldAnswer[] }
	| { status: "declined" }
	| { status: "withdrawn" }
	| { status: "error"; error: string };

// =============================================================================
// Form -> request
// =============================================================================

const oneLine = (spans: readonly { text: string }[]): string => flattenLine(spansText(spans));

/** A form's block as eride's; pictures and diagrams become a note with their alt text. */
function wireBlock(block: FormBlock): ErideBlock {
	switch (block.kind) {
		case "text":
			return { kind: block.heading ? "heading" : "body", text: spansText(block.spans) };
		case "list":
			return { kind: block.ordered ? "numbered" : "list", items: block.items.map(oneLine) };
		case "pre":
			return { kind: "code", text: block.text };
		case "table": {
			const rows = block.rows.map(row => row.map(oneLine));
			return block.headerRows > 0 ? { kind: "table", head: rows[0], rows: rows.slice(1) } : { kind: "table", rows };
		}
		case "image":
			return { kind: "note", text: block.alt ? `[Image: ${block.alt}] ${block.src}` : `[Image] ${block.src}` };
		case "svg":
			return { kind: "note", text: block.alt ? `[Diagram: ${block.alt}]` : "[Diagram]" };
		case "mermaid":
			return { kind: "note", text: `Mermaid diagram:\n${block.source}` };
		case "field":
			return { kind: "note", text: "" };
	}
}

/** A field as eride's, with `id`. Disabled options are not sent; their indices are mapped back on the way home. */
function wireField(field: ChoiceField | TextField, id: string, label: string): ErideField {
	const base = { id, label, required: field.required || undefined };
	if (field.kind === "choice") {
		const options = field.options.flatMap(option =>
			option.disabled
				? []
				: [{ label: flattenLine(spansText(option.label)) || option.value, chosen: option.checked }],
		);
		return {
			field: field.multi ? "multi" : "single",
			...base,
			options,
			...(field.other ? { other: true } : {}),
			notes: true,
		};
	}
	if (field.type === "number" || field.type === "range") {
		return {
			field: "number",
			...base,
			min: field.min,
			max: field.max,
			integer: field.type === "range" || undefined,
			value: field.value || undefined,
		};
	}
	// `datetime-local` stays text, as here: eride's `datetime` wants an offset, which HTML's value has not.
	if (field.type === "date") return { field: "date", ...base, value: field.value || undefined };
	return {
		field: "text",
		...base,
		rows: field.multiline ? field.rows : undefined,
		value: field.value || undefined,
		placeholder: field.placeholder || undefined,
		min_len: field.minLength,
		max_len: field.maxLength,
		pattern: field.pattern,
	};
}

function wireCard(card: SwipeCard): ErideCard {
	const title = cardTitle(card);
	const body = card.blocks.flatMap((block, index): ErideBlock[] => (index === title ? [] : [wireBlock(block)]));
	return { question: cardQuestion(card), yes: card.yes, no: card.no, body };
}

/**
 * The form as a request, in document order: the text around the fields as blocks and each named field
 * labeled with its question ({@link fieldQuestions}): its own label, else the text right above it, which
 * is then not shown again as a block. The title is the first heading, else the first question. A `<booldeck>` deck is one `deck` field after the text, its cards' notes allowed.
 * A field's `id` is its index among `form.fields`.
 */
export function formRequest(
	form: HtmlForm,
	opts: { who: string; title?: string; decline?: boolean; timeout_ms?: number },
): ErideFormRequest {
	const questions = fieldQuestions(form);
	const items: ErideItem[] = [];
	let pending: FormBlock[] = [];
	const blocks = form.sections.flatMap(section => section.blocks);
	const heading = blocks.find(
		(block): block is Extract<FormBlock, { kind: "text" }> => block.kind === "text" && block.heading,
	);
	const first = form.fields.find(field => field.name);
	const title =
		opts.title ??
		(form.cards.length > 0
			? cardQuestion(form.cards[0]!)
			: heading
				? flattenLine(spansText(heading.spans))
				: (first && questions.get(first)) || "Form");
	let titleShown = false;
	/** The blocks so far, each said once: a text that is the next field's question is its label, not a block. */
	const flush = (skip: ReadonlySet<string>): void => {
		for (const block of pending) {
			const text = blockText(block);
			const flat = text === undefined ? undefined : flattenLine(text);
			if (flat !== undefined && (skip.has(flat) || (!titleShown && flat === title))) {
				if (flat === title) titleShown = true;
				continue;
			}
			items.push(wireBlock(block));
		}
		pending = [];
	};
	for (const section of form.sections) {
		if (spansText(section.title).trim()) pending.push({ kind: "text", spans: section.title, heading: true });
		for (const block of section.blocks) {
			if (block.kind !== "field") {
				pending.push(block);
				continue;
			}
			if (!block.field.name) continue;
			const skip = new Set([questions.get(block.field) ?? ""]);
			flush(skip);
			items.push(wireField(block.field, String(form.fields.indexOf(block.field)), questions.get(block.field) ?? ""));
		}
	}
	// The text after the last field says nothing that is already a question.
	flush(new Set(questions.values()));
	if (form.cards.length > 0) items.push({ field: "deck", id: DECK_ID, cards: form.cards.map(wireCard), notes: true });
	return {
		v: 1,
		kind: "form",
		who: opts.who,
		title,
		items,
		...(opts.decline ? { decline: true } : {}),
		...(opts.timeout_ms !== undefined ? { timeout_ms: opts.timeout_ms } : {}),
	};
}

const DECK_ID = "deck";

// =============================================================================
// Reply -> form result
// =============================================================================

/**
 * What an eride reply submits for `form`: the hidden inputs and the answers, built as the TUI form would
 * (`choiceValue`, `textValue`). Options are picked by index among the options sent. eride leaves out what
 * the user left or made empty, so a field without an answer is empty, whatever its preset. `"decline"` for a
 * decline, undefined for anything that is not an answer.
 */
export function formResult(
	form: HtmlForm,
	reply: ErideReply | undefined,
): ExtensionFormDialogResult | ExtensionFormDismissal | undefined {
	if (reply?.status === "declined") return "decline";
	if (reply?.status !== "answered" || !Array.isArray(reply.answers)) return undefined;
	const data = defaultFormData(form);
	const notes: OptionNote[] = [];
	const answers = new Map(reply.answers.map(answer => [answer.id, answer]));
	form.fields.forEach((field: FormField, index) => {
		if (!field.name) return;
		const answer = answers.get(String(index));
		let value: HtmlFormValue | undefined;
		if (field.kind === "choice") {
			const enabled = field.options.flatMap((option, at) => (option.disabled ? [] : [at]));
			const checked = new Set((answer?.picks ?? []).flatMap(pick => enabled[pick] ?? []));
			value = choiceValue(field, checked, answer?.other);
			// An option's note rides with the answer, on a chosen option or not (`unchosen`), as a deck card's does.
			(answer?.notes ?? []).forEach((text, at) => {
				const said = text.trim();
				const optionAt = enabled[at];
				if (!said || optionAt === undefined) return;
				const option = field.options[optionAt];
				const chosen = checked.has(optionAt);
				notes.push({
					name: field.name,
					question: fieldQuestions(form).get(field) ?? field.name,
					option: flattenLine(spansText(option.label)) || option.value,
					...(chosen ? { value: option.value } : { unchosen: true }),
					text: said,
				});
			});
		} else {
			value = textValue(field, String(answer?.text ?? answer?.number ?? ""));
		}
		if (value === undefined) delete data[field.name];
		else data[field.name] = value;
	});
	const deck = answers.get(DECK_ID);
	form.cards.forEach((card, index) => {
		if (!card.name) return;
		const verdict = deck?.verdicts?.[index];
		const value = verdict === "yes" || verdict === "no" ? verdict === "yes" : undefined;
		if (value !== undefined) data[card.name] = value;
		const text = deck?.notes?.[index]?.trim();
		if (!text) return;
		notes.push({
			name: card.name,
			question: cardQuestion(card),
			option: value === undefined ? "Skip" : value ? card.yes : card.no,
			...(value === undefined ? {} : { value }),
			text,
		});
	});
	return { data, ...(notes.length > 0 ? { notes } : {}) };
}

// =============================================================================
// Approvals
// =============================================================================

/** An approval on the wire and the table its reply's `choice` is looked up in. */
export interface ErideApproval {
	request: ErideApprovalRequest;
	answers: Record<string, ExtensionApprovalAnswer>;
}

/** Whether `text` is a unified diff. */
const UNIFIED_DIFF = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m;

/** A single line without a shell's or a language's marks reads as prose. */
const PROSE = /^[^\n`|;&$<>{}()[\]=]*$/;

/**
 * The whole prompt as blocks, without its first line when that is the title: a shell command as code and
 * what else the prompt says as notes, a diff with what stands before it as a note.
 */
function promptBody(prompt: ExtensionApprovalPrompt, title: string): ErideBlock[] {
	const [first = "", ...rest] = prompt.full.split("\n");
	const full = flattenLine(first) === title ? rest.join("\n").trim() : prompt.full;
	const note = (text: string): ErideBlock[] => (text.trim() ? [{ kind: "note", text: text.trim() }] : []);
	const command = prompt.shellCommand;
	if (command) {
		const shown = [`Command: ${command}`, command].find(text => full.includes(text));
		return [{ kind: "code", text: command }, ...note(shown ? full.replace(shown, () => "") : full)];
	}
	const hunk = full.search(UNIFIED_DIFF);
	if (hunk === -1) return PROSE.test(full) ? note(full) : [{ kind: "code", text: full }];
	const header = full.lastIndexOf("\n--- ", hunk) + 1;
	const from = full.startsWith("--- ") || header > 0 ? header : hunk;
	return [...note(full.slice(0, from)), { kind: "diff", text: full.slice(from) }];
}

/**
 * The approval as a request: the prompt's text, and one choice per answer it offers. Only an answer remembered
 * across sessions asks to be held. `answers` maps each choice id to the answer it gives.
 */
export function approvalRequest(
	event: Pick<ToolApprovalRequestedEvent, "toolName" | "prompt">,
	who: string,
): ErideApproval {
	const prompt = event.prompt;
	const title = flattenLine(prompt.compact.split("\n")[0] ?? "") || `Allow tool: ${event.toolName}`;
	const choices: ErideChoice[] = [{ id: "once", label: approvalOnceLabel(prompt), key: "y", tone: "primary" }];
	const answers: Record<string, ExtensionApprovalAnswer> = { once: "once", deny: "deny" };
	if (prompt.session) {
		choices.push({ id: "session", label: prompt.session });
		answers.session = "session";
	}
	(prompt.grants ?? []).forEach((grant, index) => {
		const session = `grant:${index}`;
		const always = `${session}:always`;
		choices.push({ id: session, label: grant.label }, { id: always, label: grant.alwaysLabel, activation: "hold" });
		answers[session] = { grant: grant.scope, always: false };
		answers[always] = { grant: grant.scope, always: true };
	});
	choices.push({ id: "deny", label: "Deny", key: "n", tone: "danger" });
	return {
		request: { v: 1, kind: "approval", who, title, body: promptBody(prompt, title), choices, feedback: true },
		answers,
	};
}

/** The transcript's line for a form answered in eride. */
export function erideFormRecord(
	request: Pick<ErideFormRequest, "title">,
	result: ExtensionFormDialogResult | ExtensionFormDismissal,
): string {
	const answer =
		typeof result === "string"
			? result === "decline"
				? "declined"
				: "cancelled"
			: Object.entries(result.data)
					.map(([name, value]) => `${name}: ${Array.isArray(value) ? value.join(", ") : value}`)
					.join("; ");
	return flattenLine(`eride: ${request.title} → ${answer}`);
}

// =============================================================================
// Socket client
// =============================================================================

export interface ErideCall {
	request: ErideRequest;
	signal?: AbortSignal;
	/** eride reported the user editing the request. */
	onActive?: () => void;
	env?: NodeJS.ProcessEnv;
}

/** One reply line: `"active"` while the user edits, undefined for no reply at all. */
function parseReply(line: string): ErideReply | "active" | undefined {
	const text = line.trim();
	if (text.startsWith("error:")) return { status: "error", error: text.slice(6).trim() };
	if (!text.startsWith("{")) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null) return undefined;
	const reply = parsed as Record<string, unknown>;
	switch (reply.status) {
		case "active":
			return "active";
		case "answered":
		case "declined":
		case "withdrawn":
			return reply as ErideReply;
		default:
			return undefined;
	}
}

/**
 * Sends the request and resolves with eride's final reply: undefined when eride is absent, unreachable,
 * answered something else or the request was aborted. Never rejects. Aborting hangs up, which withdraws
 * the request.
 */
export async function requestEride(call: ErideCall): Promise<ErideReply | undefined> {
	const env = call.env ?? process.env;
	if (!isInEride(env) || call.signal?.aborted) return undefined;
	const line = `window=${env.ERIDE_WINDOW_UUID} request ${JSON.stringify({ ...call.request, exclusive: true })}\n`;
	if (Buffer.byteLength(line) > LINE_MAX) {
		logger.debug("eride request: over the line limit, not sent", { kind: call.request.kind });
		return undefined;
	}
	const { promise, resolve } = Promise.withResolvers<ErideReply | undefined>();
	let socket: { end(): void } | undefined;
	let settled = false;
	const finish = (value: ErideReply | undefined) => {
		if (settled) return;
		settled = true;
		call.signal?.removeEventListener("abort", onAbort);
		resolve(value);
	};
	const onAbort = () => {
		socket?.end();
		finish(undefined);
	};
	call.signal?.addEventListener("abort", onAbort, { once: true });
	// A long command does not fit the socket's buffer at once: what is left goes out as it drains.
	let unsent = Buffer.from(line);
	const send = (s: { write(data: Uint8Array): number }): void => {
		if (unsent.length > 0) unsent = unsent.subarray(Math.max(0, s.write(unsent)));
	};
	const decoder = new TextDecoder();
	let buffer = "";
	/** Feeds the lines of `text`; `rest` is a line cut short. */
	const feed = (text: string, rest: boolean): void => {
		buffer += text;
		for (let at = buffer.indexOf("\n"); at !== -1; at = buffer.indexOf("\n")) {
			const reply = parseReply(buffer.slice(0, at));
			buffer = buffer.slice(at + 1);
			if (reply === "active") call.onActive?.();
			else if (reply) {
				socket?.end();
				finish(reply);
				return;
			}
		}
		if (rest) {
			const reply = parseReply(buffer);
			buffer = "";
			if (reply === "active") call.onActive?.();
			else finish(reply);
		} else if (buffer.length > LINE_MAX) {
			socket?.end();
			finish(undefined);
		}
	};
	try {
		socket = await Bun.connect({
			unix: env.ERIDE_SOCKET!,
			socket: {
				open: send,
				drain: send,
				data(_s, chunk) {
					feed(decoder.decode(chunk, { stream: true }), false);
				},
				close() {
					// The last read can be delivered after `close`: settle once the loop has drained it.
					setTimeout(() => {
						feed(decoder.decode(), true);
						finish(undefined);
					}, 0);
				},
				error(_s, error) {
					logger.debug("eride request: socket error", { error: String(error) });
					finish(undefined);
				},
				connectError(_s, error) {
					logger.debug("eride request: connect failed", { error: String(error) });
					finish(undefined);
				},
			},
		});
	} catch (error) {
		logger.debug("eride request: connect failed", { error: String(error) });
		finish(undefined);
	}
	if (call.signal?.aborted) onAbort();
	return promise;
}

/**
 * Relays tool approvals to eride through the extension approval API: the call's TUI dialog stays behind its
 * status line ({@link erideApprovalHold}), and an answer pressed in eride answers the call
 * (`ctx.resolveToolApproval`), which closes the dialog; the transcript records it. An answer in omp's dialog
 * (`tool_approval_resolved`) or an abort hangs up, which withdraws the request; any other end of the request
 * shows the dialog. Feedback written with the answer reaches the model as steering. Installed for top-level
 * interactive sessions only, like the Warp bridge.
 */
export function createErideApprovalExtension(): ExtensionFactory {
	return api => {
		const pending = new Map<string, { hangUp: AbortController; toolCallId: string }>();
		api.on("tool_approval_requested", (event, ctx) => {
			if (!event.answerable || !isInEride()) return;
			const hangUp = new AbortController();
			const hold = new ErideHold();
			pending.set(event.approvalId, { hangUp, toolCallId: event.toolCallId });
			approvalHolds.set(event.toolCallId, hold);
			const session = api.getSessionName()?.trim();
			const { request, answers } = approvalRequest(event, session ? `omp · ${session}` : "omp");
			const signals = [event.signal, hangUp.signal].filter(signal => signal !== undefined);
			const signal = AbortSignal.any(signals);
			void requestEride({ request, signal }).then(reply => {
				// Answered or aborted elsewhere: the dialog is closing.
				if (signal.aborted) return;
				const answered = reply?.status === "answered" ? reply : undefined;
				const choice = answered?.choice;
				const answer = choice === undefined ? undefined : answers[choice];
				if (!answer || !ctx.resolveToolApproval(event.approvalId, answer)) {
					hold.release();
					return;
				}
				const label = request.choices.find(option => option.id === choice)!.label;
				ctx.ui.notify(`eride: ${request.title} → ${label}`, "info");
				const feedback = answered?.feedback?.trim();
				if (!feedback) return;
				const text = answer === "deny" ? `Denied: ${feedback}` : feedback;
				api.sendUserMessage(text, { deliverAs: "steer" }).catch(error => {
					logger.debug("eride approval: feedback not delivered", { error: String(error) });
				});
			});
		});
		api.on("tool_approval_resolved", event => {
			const open = pending.get(event.approvalId);
			if (!open) return;
			pending.delete(event.approvalId);
			approvalHolds.delete(open.toolCallId);
			open.hangUp.abort();
		});
	};
}
