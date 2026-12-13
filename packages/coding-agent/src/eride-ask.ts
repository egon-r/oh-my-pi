/**
 * Decisions routed to eride, the terminal workspace omp may run inside.
 *
 * eride exports `ERIDE_SOCKET` (its control socket) and `ERIDE_WINDOW` (this window's id) to every
 * window's child. When omp needs a decision (a tool approval, an `ask` question) it sends eride one `ask` line
 * and waits: an unfocused window gets a popup in eride with the options as buttons, a focused one is
 * answered `local` at once. The reply is either the text of an option or anything else (`local`,
 * `dismissed`, an error), in which case omp's own prompt is the only way to answer. Aborting the
 * request hangs up, which withdraws the popup. See eride's docs/acp.md.
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { ExtensionFactory } from "./extensibility/extensions/types";
import { approvalOnceLabel } from "./tools/approval";

const TITLE_MAX = 80;
const MESSAGE_MAX = 300;
const OPTION_MAX = 32;
const MAX_OPTIONS = 4;
/** eride's control line is 512 bytes; stay well inside it. */
const LINE_MAX = 480;

/** Whether this process runs in an eride window whose control socket is known. */
export function isInEride(env: NodeJS.ProcessEnv = process.env): boolean {
	return !!env.ERIDE_SOCKET && /^\d{1,3}$/.test(env.ERIDE_WINDOW ?? "");
}

/** Cuts `text` to at most `max` bytes of UTF-8 on a character boundary. */
function clipBytes(text: string, max: number): string {
	let out = "";
	let bytes = 0;
	for (const ch of text) {
		bytes += Buffer.byteLength(ch);
		if (bytes > max) break;
		out += ch;
	}
	return out;
}

/** A wire field: one line, no `|` (the separator), clipped. */
function field(text: string, max: number): string {
	return clipBytes(text.replace(/[|\r\n\t]+/g, " ").trim(), max);
}

export interface ErideAskRequest {
	title: string;
	message?: string;
	/** Button labels (1-4). Empty: eride only offers to take the user to the window. */
	options?: readonly string[];
	signal?: AbortSignal;
}

/** The wire line for a request, or undefined when it does not fit. */
export function buildAskLine(
	window: string,
	req: Pick<ErideAskRequest, "title" | "message" | "options">,
): string | undefined {
	const title = field(req.title, TITLE_MAX);
	if (!title) return undefined;
	const options = req.options ?? [];
	if (options.length > MAX_OPTIONS || !options.every(label => label.length > 0 && field(label, OPTION_MAX) === label))
		return undefined;
	const parts = [title, field(req.message ?? "", MESSAGE_MAX), ...options];
	const line = `window=${window} ask 0 ${parts.join("|")}`;
	return Buffer.byteLength(line) <= LINE_MAX ? line : undefined;
}

/** What a reply means: the chosen option's text, or undefined for anything that leaves the decision to omp. */
export function parseAskReply(reply: string): string | undefined {
	const text = reply.trim();
	if (!text || text.startsWith("error:") || text === "local" || text === "dismissed") return undefined;
	return text;
}

/**
 * Asks eride and resolves with the chosen option's text; undefined when eride is absent, unreachable,
 * answered something else, or the request was aborted. Never rejects.
 */
export async function askEride(
	req: ErideAskRequest,
	env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
	if (!isInEride(env) || req.signal?.aborted) return undefined;
	const line = buildAskLine(env.ERIDE_WINDOW!, req);
	if (!line) return undefined;
	const { promise, resolve } = Promise.withResolvers<string | undefined>();
	let reply = "";
	let socket: { end(): void } | undefined;
	let settled = false;
	const finish = (value: string | undefined) => {
		if (settled) return;
		settled = true;
		req.signal?.removeEventListener("abort", onAbort);
		resolve(value);
	};
	const onAbort = () => {
		socket?.end();
		finish(undefined);
	};
	req.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		socket = await Bun.connect({
			unix: env.ERIDE_SOCKET!,
			socket: {
				open(s) {
					s.write(`${line}\n`);
				},
				data(_s, chunk) {
					reply += chunk.toString();
				},
				close() {
					finish(parseAskReply(reply));
				},
				error() {
					finish(undefined);
				},
				connectError() {
					finish(undefined);
				},
			},
		});
	} catch (error) {
		logger.debug("eride ask: connect failed", { error: String(error) });
		finish(undefined);
	}
	if (req.signal?.aborted) onAbort();
	return promise;
}

export interface ErideRaceOptions<T> extends Omit<ErideAskRequest, "signal"> {
	/** Maps a chosen button's text to the prompt's own answer; undefined: not an answer. */
	pick?: (label: string) => T | undefined;
}

/**
 * Runs the local prompt `show` while eride is asked the same question. An answer from eride aborts the
 * local prompt (the signal given to `show`) and is returned instead; otherwise the local prompt's own
 * result is. The eride request is withdrawn when the local prompt ends first. Outside eride this is
 * just `show(signal)`.
 */
export async function raceWithEride<T>(
	opts: ErideRaceOptions<T>,
	signal: AbortSignal | undefined,
	show: (signal: AbortSignal | undefined) => Promise<T>,
): Promise<T> {
	if (!isInEride()) return show(signal);
	const local = new AbortController();
	const combined = signal ? AbortSignal.any([signal, local.signal]) : local.signal;
	let picked: { value: T } | undefined;
	void askEride({ title: opts.title, message: opts.message, options: opts.options, signal: combined }).then(label => {
		if (label === undefined || !opts.pick) return;
		const value = opts.pick(label);
		if (value === undefined) return;
		picked = { value };
		local.abort();
	});
	try {
		const result = await show(combined);
		return picked ? picked.value : result;
	} catch (error) {
		if (picked) return picked.value;
		throw error;
	} finally {
		local.abort();
	}
}

/**
 * Relays tool approvals to eride through the extension approval API: an Approve or Deny pressed in
 * the popup answers the call (`ctx.resolveToolApproval`), which closes omp's own dialog; an answer
 * in omp's dialog (`tool_approval_resolved`) or an abort hangs up, which withdraws the popup.
 * Installed for top-level interactive sessions only, like the Warp bridge.
 */
export function createErideApprovalExtension(): ExtensionFactory {
	return api => {
		const pending = new Map<string, AbortController>();
		api.on("tool_approval_requested", (event, ctx) => {
			if (!event.answerable || !isInEride()) return;
			const hangUp = new AbortController();
			pending.set(event.approvalId, hangUp);
			const [title = `Allow tool: ${event.toolName}`, summary] = event.prompt.compact.split("\n");
			const once = approvalOnceLabel(event.prompt);
			void askEride({
				title,
				message: summary,
				options: [once, "Deny"],
				signal: event.signal ? AbortSignal.any([event.signal, hangUp.signal]) : hangUp.signal,
			}).then(label => {
				pending.delete(event.approvalId);
				if (label === once) ctx.resolveToolApproval(event.approvalId, "once");
				else if (label === "Deny") ctx.resolveToolApproval(event.approvalId, "deny");
			});
		});
		api.on("tool_approval_resolved", event => {
			pending.get(event.approvalId)?.abort();
			pending.delete(event.approvalId);
		});
	};
}
