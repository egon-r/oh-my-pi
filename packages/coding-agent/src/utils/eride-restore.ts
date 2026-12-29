/**
 * OSC 7771 eride restore and stats reporting.
 *
 * eride (https://github.com/egonr/eride) launches omp in a terminal window with
 * `ERIDE_RESTORE=1` (and `ERIDE_WINDOW=<window id>`) in the environment. While that
 * flag is set and stdout is a TTY, omp prints an OSC 7771 sequence naming the
 * command line that relaunches it with the current session, so eride can put the
 * window back "exactly as left" after omp exits: `argv` (the executable as invoked
 * plus `--restore <session file>` and the kept launch flags) and `cwd`. eride
 * stores the latest payload per window next to the window's saved cwd and re-runs it
 * in the fresh shell on restore.
 *
 * The same channel carries live turn stats for eride's tab bar (`bar.omp_stats`):
 * `ESC ] 7771 ; stats ; <base64> ESC \` with `{"busy":bool,"tps":number,"ctx":number,
 * "ctx_max":number}` (see {@link reportErideStats}). Emitted only while the restore
 * gate holds; at most once per second while a turn streams, once when it settles
 * (`busy:false`, `tps:0`), nothing while idle, and the empty payload (a clear, like
 * the restore one) when omp exits.
 *
 * Wire format (eride side): `ESC ] 7771 ; restore ; <base64> ESC \` where the
 * payload is standard padded base64 of the JSON object
 * `{"argv":["omp","--restore","/path/session.jsonl"],"cwd":"/path"}`. An empty
 * payload (`ESC ] 7771 ; restore ; ESC \`) clears the window's record.
 *
 * Per protocol:
 * - Emitted on session start/resume and whenever the active session or its
 *   session file changes (new session, switch, fork, first persist, cwd move).
 * - A user quit sends the empty clear payload so the exited omp is not
 *   relaunched; `/restart` does NOT clear (the replacement process re-reports).
 * - SIGINT/SIGTERM run omp's normal session teardown and count as a clean exit:
 *   they send the clear payload. SIGHUP, terminal loss, and crashes do not.
 * - Payloads are untrusted terminal output on the eride side and capped there at
 *   8 KiB; omp skips emission beyond that bound rather than send a record eride
 *   would have to reject, keeping its previous record intact.
 */
import * as path from "node:path";
import { writeTerminalSequence } from "@oh-my-pi/pi-tui/driver/session";
import { isTerminalHeadless, logger } from "@oh-my-pi/pi-utils";
import { buildResumeArgv, type ProgramResumeSource } from "./program-resume";

/** Environment flag eride sets in each terminal window it spawns. */
export const ERIDE_RESTORE_ENV = "ERIDE_RESTORE";

const OSC_7771_RESTORE = "\x1b]7771;restore;";
const OSC_7771_STATS = "\x1b]7771;stats;";
const ST = "\x1b\\";
/** eride's OSC parser caps unknown sequences at 8 KiB; never emit past it. */
const MAX_SEQUENCE_BYTES = 8192;
/** Match eride's `argv` validation: at most 64 elements. */
const MAX_ARGV_ELEMENTS = 64;
/** Least time between two stats emissions of a streaming turn (eride redraws the bar per emission). */
const STATS_INTERVAL_MS = 1000;

/** Whether omp was launched by eride with restore reporting requested. */
export function erideRestoreEnabled(): boolean {
	return process.env[ERIDE_RESTORE_ENV] === "1";
}

/**
 * Frame `argv` + `cwd` as an OSC 7771 restore sequence: standard padded base64
 * of `{"argv":[...],"cwd":"..."}` between `ESC ] 7771 ; restore ;` and ST.
 * Returns `undefined` when the payload violates the constraints eride enforces
 * (empty/non-string argv elements or NULs, relative cwd, >64 argv elements, or
 * a sequence over eride's 8 KiB parse cap).
 */
export function formatErideRestoreReport(argv: readonly string[], cwd: string): string | undefined {
	if (argv.length === 0 || argv.length > MAX_ARGV_ELEMENTS) return undefined;
	for (const arg of argv) {
		if (typeof arg !== "string" || arg.length === 0 || arg.includes("\0")) return undefined;
	}
	if (!cwd || !path.isAbsolute(cwd) || cwd.includes("\0")) return undefined;
	const payload = Buffer.from(JSON.stringify({ argv: [...argv], cwd }), "utf8").toString("base64");
	const seq = `${OSC_7771_RESTORE}${payload}${ST}`;
	if (Buffer.byteLength(seq, "utf8") > MAX_SEQUENCE_BYTES) return undefined;
	return seq;
}

/** Frame the empty OSC 7771 payload that clears eride's record for this window. */
export function formatErideRestoreClear(): string {
	return `${OSC_7771_RESTORE}${ST}`;
}

/** The running turn's stats as eride's tab bar shows them (OSC 7771 `stats`). */
export interface ErideStats {
	/** Whether a turn is streaming right now. */
	busy: boolean;
	/** Output tokens per second of the current/last stream (0 while idle). */
	tps: number;
	/** The session's current context tokens. */
	ctx: number;
	/** The model's context window (0: unknown — eride then shows no percent). */
	ctxMax: number;
	/**
	 * True while nothing streams but something of the session's own will continue it without a
	 * message: a background job, a child agent, a scheduled wake. A server it merely started
	 * does not count. Absent: unknown (an older reporter).
	 */
	waiting?: boolean;
	/** True when the user's cancel ended the last turn. Absent: unknown. */
	stopped?: boolean;
}

/**
 * Frame a stats report: standard padded base64 of `{"busy":…,"tps":…,"ctx":…,"ctx_max":…}`
 * (then `waiting` and `stopped` when given) between `ESC ] 7771 ; stats ;` and ST (eride
 * matches the field names exactly). Returns `undefined` for non-finite/negative numbers — a
 * payload eride would reject must never be emitted. The stats JSON is a few dozen bytes; the
 * cap check mirrors the restore record's.
 */
export function formatErideStatsReport(stats: ErideStats): string | undefined {
	const { busy, tps, ctx, ctxMax, waiting, stopped } = stats;
	if (typeof busy !== "boolean") return undefined;
	if (
		(waiting !== undefined && typeof waiting !== "boolean") ||
		(stopped !== undefined && typeof stopped !== "boolean")
	)
		return undefined;
	// eride ignores non-finite, negative or absurd numbers; never frame one.
	if (![tps, ctx, ctxMax].every(v => typeof v === "number" && Number.isFinite(v) && v >= 0)) return undefined;
	const payload = Buffer.from(
		JSON.stringify({
			busy,
			tps,
			ctx,
			ctx_max: ctxMax,
			...(waiting !== undefined && { waiting }),
			...(stopped !== undefined && { stopped }),
		}),
		"utf8",
	).toString("base64");
	const seq = `${OSC_7771_STATS}${payload}${ST}`;
	if (Buffer.byteLength(seq, "utf8") > MAX_SEQUENCE_BYTES) return undefined;
	return seq;
}

/** Frame the empty OSC 7771 payload that ends eride's stats view of this window. */
export function formatErideStatsClear(): string {
	return `${OSC_7771_STATS}${ST}`;
}

const runtime: {
	/** Live source queried to build the current resume command. */
	source: ProgramResumeSource | undefined;
	/** Semantic key of the last report written (argv + cwd), for dedup. */
	reportedKey: string | undefined;
	/** True once a report has been emitted and not yet cleared. */
	active: boolean;
	/** Latched at teardown so late callbacks cannot write into the parent shell. */
	disposed: boolean;
	/** Tick of the last stats sequence written, for the 1 Hz streaming cap. */
	statsAt: number | undefined;
	/** Busy state of the last stats sequence written; the idle edge emits once. */
	statsBusy: boolean;
	/** Waiting state of the last stats sequence written; its end emits once more. */
	statsWaiting: boolean;
	/** True once any stats sequence was written (the exit clear follows it). */
	statsEmitted: boolean;
} = {
	source: undefined,
	reportedKey: undefined,
	active: false,
	disposed: false,
	statsAt: undefined,
	statsBusy: false,
	statsWaiting: false,
	statsEmitted: false,
};

/**
 * Initialize eride restore reporting for an interactive session and emit the
 * initial report. Only called from the interactive TUI, so print/RPC/SDK
 * modes never emit.
 */
export function initErideRestore(source: ProgramResumeSource): void {
	runtime.source = source;
	runtime.disposed = false;
	runtime.reportedKey = undefined;
	runtime.statsAt = undefined;
	runtime.statsBusy = false;
	runtime.statsWaiting = false;
	runtime.statsEmitted = false;
	reportErideRestore();
}

/**
 * Report the current resume command and working directory via OSC 7771 when
 * they changed since the last report. No-op unless eride requested reporting
 * (`ERIDE_RESTORE=1`) and stdout is an interactive TTY.
 */
export function reportErideRestore(): void {
	if (runtime.disposed || !runtime.source || !erideRestoreEnabled()) return;
	if (!process.stdout.isTTY || isTerminalHeadless()) return;
	const sessionFile = runtime.source.sessionFile();
	const cwd = path.resolve(runtime.source.cwd());
	const argv = buildResumeArgv(sessionFile, cwd, {
		launchArgs: runtime.source.launchArgs?.(),
		baseCmd: runtime.source.baseCmd?.(),
	});
	const key = JSON.stringify({ argv, cwd });
	if (key === runtime.reportedKey) return;
	const seq = formatErideRestoreReport(argv, cwd);
	if (!seq) {
		// Over eride's cap: skip rather than send a record eride must reject,
		// so the window keeps its previous (smaller) restorable command.
		logger.debug("eride restore payload exceeded the sequence cap; keeping the previous record", {
			argvLength: argv.length,
		});
		return;
	}
	writeTerminalSequence(seq);
	runtime.reportedKey = key;
	runtime.active = true;
}

/**
 * Report the running turn's stats via OSC 7771 for eride's tab bar (`bar.omp_stats`). Same
 * gate as the restore report (`ERIDE_RESTORE=1`, interactive TTY, initialized session). While
 * `busy` it emits at most once per second; the transition to idle emits once (`busy:false`,
 * `tps:0`, whatever `tps` the caller passed) and idle calls after it emit nothing, but a
 * session left waiting (`waiting`) reports once more when the wait ends without a new turn.
 */
export function reportErideStats(stats: ErideStats): void {
	if (runtime.disposed || !runtime.source || !erideRestoreEnabled()) return;
	if (!process.stdout.isTTY || isTerminalHeadless()) return;
	if (!stats.busy) {
		if (!runtime.statsBusy && !(runtime.statsWaiting && stats.waiting === false)) return;
		writeErideStats({ ...stats, tps: 0 });
		runtime.statsBusy = false;
		runtime.statsWaiting = stats.waiting === true;
		return;
	}
	const now = Date.now();
	if (runtime.statsBusy && runtime.statsAt !== undefined && now - runtime.statsAt < STATS_INTERVAL_MS) return;
	writeErideStats(stats);
	runtime.statsAt = now;
	runtime.statsBusy = true;
}

function writeErideStats(stats: ErideStats): void {
	const seq = formatErideStatsReport(stats);
	if (!seq) {
		// Over eride's cap (a number near 2^53): skip rather than send a payload eride must
		// reject, so the bar keeps its previous numbers.
		logger.debug("eride stats payload rejected; keeping the previous numbers", { busy: stats.busy });
		return;
	}
	writeTerminalSequence(seq);
	runtime.statsEmitted = true;
}

/**
 * Clear eride's record for this window (empty payload) and latch reporting off.
 * Called on user quit and on the SIGINT/SIGTERM teardown; MUST NOT be called
 * on SIGHUP, terminal loss, crashes, or `/restart`.
 */
export function clearErideRestore(): void {
	if (!runtime.disposed) {
		if (erideRestoreEnabled() && process.stdout.isTTY && !isTerminalHeadless()) {
			if (runtime.active) writeTerminalSequence(formatErideRestoreClear());
			// End the stats view too, so the bar's icon and numbers drop even when the
			// restore record never materialized (no --restore announcement to clear).
			if (runtime.statsEmitted) writeTerminalSequence(formatErideStatsClear());
		}
		runtime.active = false;
		runtime.reportedKey = undefined;
		runtime.statsAt = undefined;
		runtime.statsBusy = false;
		runtime.statsWaiting = false;
		runtime.statsEmitted = false;
		runtime.disposed = true;
		runtime.source = undefined;
	}
}

/**
 * Latch reporting off without clearing eride's record (used during `/restart`
 * and non-user teardown so the record survives for the replacement process).
 */
export function disposeErideRestore(): void {
	runtime.disposed = true;
	runtime.source = undefined;
}

/** Reset module state for unit tests. */
export function resetErideRestoreForTests(): void {
	runtime.source = undefined;
	runtime.reportedKey = undefined;
	runtime.active = false;
	runtime.disposed = false;
	runtime.statsAt = undefined;
	runtime.statsBusy = false;
	runtime.statsWaiting = false;
	runtime.statsEmitted = false;
}
