import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import {
	clearErideRestore,
	disposeErideRestore,
	ERIDE_RESTORE_ENV,
	formatErideRestoreClear,
	formatErideRestoreReport,
	formatErideStatsClear,
	formatErideStatsReport,
	initErideRestore,
	reportErideRestore,
	reportErideStats,
	resetErideRestoreForTests,
	type ErideStats,
} from "@oh-my-pi/pi-coding-agent/utils/eride-restore";
import { captureTerminalWrites } from "./helpers/Ucodingagen27";
import { setTerminalHeadless } from "@oh-my-pi/pi-utils";

const OSC_PREFIX = "\x1b]7771;restore;";
const STATS_PREFIX = "\x1b]7771;stats;";
const ST = "\x1b\\";

/** Decode an OSC 7771 payload with strict padded base64 (what eride must parse). */
function decodePayload(seq: string): { argv: string[]; cwd: string } {
	expect(seq.startsWith(OSC_PREFIX)).toBe(true);
	expect(seq.endsWith(ST)).toBe(true);
	const payload = seq.slice(OSC_PREFIX.length, -ST.length);
	const json = Buffer.from(payload, "base64").toString("utf8");
	const parsed = JSON.parse(json) as { argv: string[]; cwd: string };
	return parsed;
}

function captureNonTtyWrites() {
	const writes: string[] = [];
	const prevHeadless = setTerminalHeadless(false);
	const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
	const output = vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
		writes.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk as Uint8Array));
		return true;
	});
	return {
		writes,
		restore() {
			output.mockRestore();
			if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
			else Reflect.deleteProperty(process.stdout, "isTTY");
			setTerminalHeadless(prevHeadless);
		},
	};
}

describe("OSC 7771 eride restore encoder", () => {
	it("frames argv and cwd as padded-base64 JSON between OSC 7771 and ST", () => {
		const argv = ["omp", "--restore", "/home/user/.omp/sessions/2026-12-12_ab12.jsonl"];
		const cwd = "/home/user/src/project";
		const seq = formatErideRestoreReport(argv, cwd);
		expect(seq).toBeDefined();

		// Standard padded base64: strict atob rejects missing padding.
		const payload = seq!.slice(OSC_PREFIX.length, -ST.length);
		const expectedPayload = Buffer.from(JSON.stringify({ argv, cwd }), "utf8").toString("base64");
		expect(payload).toBe(expectedPayload);
		expect(atob(payload)).toBeDefined();

		const parsed = decodePayload(seq!);
		expect(parsed.argv).toEqual(argv);
		expect(parsed.cwd).toBe(cwd);
		// JSON key order matches the protocol example: argv first, cwd second.
		expect(Object.keys(parsed)).toEqual(["argv", "cwd"]);
	});

	it("pads the base64 payload to a multiple of four bytes", () => {
		// `{"argv":["a"],"cwd":"/x"}` is 25 bytes: standard base64 pads it with `==`.
		const seq = formatErideRestoreReport(["a"], "/x");
		expect(seq).toBeDefined();
		const payload = seq!.slice(OSC_PREFIX.length, -ST.length);
		expect(payload.endsWith("==")).toBe(true);
		expect(payload.length % 4).toBe(0);
		// Strict decode: an unpadded payload would throw here.
		expect(JSON.parse(atob(payload))).toEqual({ argv: ["a"], cwd: "/x" });
	});

	it("frames the clear payload as the empty restore sequence", () => {
		expect(formatErideRestoreClear()).toBe(`${OSC_PREFIX}${ST}`);
	});

	it("rejects payloads eride would have to refuse", () => {
		// Empty argv, non-string or empty argv elements, NULs.
		expect(formatErideRestoreReport([], "/tmp")).toBeUndefined();
		expect(formatErideRestoreReport([""], "/tmp")).toBeUndefined();
		expect(formatErideRestoreReport(["omp", "\0evil"], "/tmp")).toBeUndefined();
		// Relative cwd, NUL in cwd.
		expect(formatErideRestoreReport(["omp"], "relative/path")).toBeUndefined();
		expect(formatErideRestoreReport(["omp"], "/tmp/\0x")).toBeUndefined();
		// Over 64 argv elements.
		expect(
			formatErideRestoreReport(
				Array.from({ length: 65 }, (_, i) => `a${i}`),
				"/tmp",
			),
		).toBeUndefined();
		// Over eride's 8 KiB parse cap.
		const huge = ["omp", ...Array.from({ length: 64 }, () => "x".repeat(200))];
		expect(formatErideRestoreReport(huge, "/tmp")).toBeUndefined();
	});
});

describe("OSC 7771 eride restore reporting lifecycle", () => {
	let writes: string[];
	let restoreTerminal: () => void;
	let prevFlag: string | undefined;

	beforeEach(() => {
		resetErideRestoreForTests();
		prevFlag = process.env[ERIDE_RESTORE_ENV];
		({ writes, restore: restoreTerminal } = captureTerminalWrites());
	});

	afterEach(() => {
		resetErideRestoreForTests();
		if (prevFlag === undefined) delete process.env[ERIDE_RESTORE_ENV];
		else process.env[ERIDE_RESTORE_ENV] = prevFlag;
		restoreTerminal();
	});

	function start(sessionFile: string | undefined, cwd: string, launchArgs: string[] = []) {
		const state = { sessionFile, cwd };
		initErideRestore({
			sessionFile: () => state.sessionFile,
			cwd: () => state.cwd,
			baseCmd: () => ["/usr/local/bin/omp"],
			launchArgs: () => launchArgs,
		});
		return state;
	}

	it("emits nothing without ERIDE_RESTORE=1", () => {
		delete process.env[ERIDE_RESTORE_ENV];
		start(undefined, "/tmp/work-a");
		reportErideRestore();
		expect(writes).toEqual([]);
	});

	it("emits nothing when ERIDE_RESTORE is set to a value other than 1", () => {
		process.env[ERIDE_RESTORE_ENV] = "0";
		start(undefined, "/tmp/work-a");
		expect(writes).toEqual([]);
	});

	it("emits nothing when stdout is not a TTY", () => {
		restoreTerminal();
		({ writes, restore: restoreTerminal } = captureNonTtyWrites());
		process.env[ERIDE_RESTORE_ENV] = "1";
		start(undefined, "/tmp/work-a");
		reportErideRestore();
		expect(writes).toEqual([]);
	});

	it("emits the initial report and deduplicates unchanged state", () => {
		process.env[ERIDE_RESTORE_ENV] = "1";
		start(undefined, "/tmp/work-a", ["--model", "opus"]);

		expect(writes).toHaveLength(1);
		const first = decodePayload(writes[0]);
		// No session file yet: the relaunch keeps the launch flags but cannot name a session.
		expect(first.argv).toEqual(["/usr/local/bin/omp", "--model", "opus"]);
		expect(first.cwd).toBe("/tmp/work-a");

		reportErideRestore();
		expect(writes).toHaveLength(1);
	});

	it("reports --restore once the session materializes and follows session switches", () => {
		process.env[ERIDE_RESTORE_ENV] = "1";
		const state = start(undefined, "/tmp/work-a");

		state.sessionFile = "/tmp/sessions/abc.jsonl";
		reportErideRestore();
		const materialized = decodePayload(writes[1]);
		expect(materialized.argv).toEqual(["/usr/local/bin/omp", "--restore", "/tmp/sessions/abc.jsonl"]);

		// A session switch (fork, branch, /new) rewrites the record for the new file.
		state.sessionFile = "/tmp/sessions/def.jsonl";
		reportErideRestore();
		const switched = decodePayload(writes[2]);
		expect(switched.argv).toEqual(["/usr/local/bin/omp", "--restore", "/tmp/sessions/def.jsonl"]);
		expect(switched.cwd).toBe("/tmp/work-a");
	});

	it("re-reports after a cwd change", () => {
		process.env[ERIDE_RESTORE_ENV] = "1";
		const state = start("/tmp/sessions/abc.jsonl", "/tmp/work-a");
		state.cwd = "/tmp/work-b";
		reportErideRestore();
		const moved = decodePayload(writes[1]);
		expect(moved.cwd).toBe("/tmp/work-b");
		expect(moved.argv).toEqual(["/usr/local/bin/omp", "--restore", "/tmp/sessions/abc.jsonl"]);
	});

	it("clears the record on user quit and latches reporting off afterwards", () => {
		process.env[ERIDE_RESTORE_ENV] = "1";
		start("/tmp/sessions/abc.jsonl", "/tmp/work-a");
		expect(writes).toHaveLength(1);

		clearErideRestore();
		expect(writes).toEqual([writes[0], formatErideRestoreClear()]);

		// Latched: late callbacks cannot write into the parent shell.
		reportErideRestore();
		clearErideRestore();
		expect(writes).toHaveLength(2);
	});

	it("dispose latches off without clearing, as /restart requires", () => {
		process.env[ERIDE_RESTORE_ENV] = "1";
		start("/tmp/sessions/abc.jsonl", "/tmp/work-a");

		disposeErideRestore();
		reportErideRestore();
		expect(writes).toHaveLength(1);
		expect(writes.every(seq => seq !== formatErideRestoreClear())).toBe(true);
	});
});

describe("OSC 7771 eride stats encoder", () => {
	it("frames busy/tps/ctx/ctx_max as padded-base64 JSON between OSC 7771 stats and ST", () => {
		const stats: ErideStats = { busy: true, tps: 42.5, ctx: 61000, ctxMax: 200000 };
		const seq = formatErideStatsReport(stats);
		expect(seq).toBeDefined();
		expect(seq!.startsWith(STATS_PREFIX)).toBe(true);
		expect(seq!.endsWith(ST)).toBe(true);
		expect(seq).toBe(
			`${STATS_PREFIX}${Buffer.from(JSON.stringify({ busy: true, tps: 42.5, ctx: 61000, ctx_max: 200000 }), "utf8").toString("base64")}${ST}`,
		);
		// eride parses the field names strictly: ctx_max, snake case, in this order.
		const payload = seq!.slice(STATS_PREFIX.length, -ST.length);
		const parsed = JSON.parse(Buffer.from(payload, "base64").toString("utf8")) as Record<string, unknown>;
		expect(Object.keys(parsed)).toEqual(["busy", "tps", "ctx", "ctx_max"]);
		expect(parsed.ctx_max).toBe(200000);
	});

	it("frames the clear payload as the empty stats sequence", () => {
		expect(formatErideStatsClear()).toBe(`${STATS_PREFIX}${ST}`);
	});

	it("frames waiting and stopped after ctx_max only when given", () => {
		const base = { tps: 0, ctx: 1000, ctxMax: 200000 };
		const keys = (stats: ErideStats) => {
			const seq = formatErideStatsReport(stats)!;
			const payload = seq.slice(STATS_PREFIX.length, -ST.length);
			return JSON.parse(Buffer.from(payload, "base64").toString("utf8")) as Record<string, unknown>;
		};
		expect(keys({ busy: false, ...base })).toEqual({ busy: false, tps: 0, ctx: 1000, ctx_max: 200000 });
		expect(keys({ busy: false, ...base, waiting: true })).toEqual({
			busy: false,
			tps: 0,
			ctx: 1000,
			ctx_max: 200000,
			waiting: true,
		});
		expect(keys({ busy: false, ...base, stopped: true })).toEqual({
			busy: false,
			tps: 0,
			ctx: 1000,
			ctx_max: 200000,
			stopped: true,
		});
		expect(formatErideStatsReport({ busy: false, ...base, waiting: "yes" as unknown as boolean })).toBeUndefined();
	});

	it("rejects numbers eride would have to refuse", () => {
		// Negative and non-finite numbers are ignored by eride's strict parser.
		expect(formatErideStatsReport({ busy: true, tps: -1, ctx: 1, ctxMax: 1 })).toBeUndefined();
		expect(formatErideStatsReport({ busy: true, tps: Number.NaN, ctx: 1, ctxMax: 1 })).toBeUndefined();
		expect(formatErideStatsReport({ busy: true, tps: 1, ctx: -1, ctxMax: 1 })).toBeUndefined();
		expect(formatErideStatsReport({ busy: true, tps: 1, ctx: 1, ctxMax: Number.POSITIVE_INFINITY })).toBeUndefined();
	});
});

describe("OSC 7771 eride stats reporting lifecycle", () => {
	let writes: string[];
	let restoreTerminal: () => void;
	let prevFlag: string | undefined;
	let clock: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		resetErideRestoreForTests();
		prevFlag = process.env[ERIDE_RESTORE_ENV];
		({ writes, restore: restoreTerminal } = captureTerminalWrites());
		clock = vi.spyOn(Date, "now");
		clock.mockReturnValue(1_000_000);
	});

	afterEach(() => {
		resetErideRestoreForTests();
		if (prevFlag === undefined) delete process.env[ERIDE_RESTORE_ENV];
		else process.env[ERIDE_RESTORE_ENV] = prevFlag;
		restoreTerminal();
		clock.mockRestore();
	});

	function start() {
		initErideRestore({
			sessionFile: () => "/tmp/sessions/abc.jsonl",
			cwd: () => "/tmp/work-a",
			baseCmd: () => ["/usr/local/bin/omp"],
			launchArgs: () => [],
		});
	}

	const statsSeq = (stats: ErideStats) => formatErideStatsReport(stats)!;
	const statsWrites = () => writes.filter(seq => seq.startsWith(STATS_PREFIX));

	it("emits nothing without ERIDE_RESTORE=1 or before the session initializes", () => {
		delete process.env[ERIDE_RESTORE_ENV];
		start();
		reportErideStats({ busy: true, tps: 50, ctx: 1000, ctxMax: 200000 });
		expect(writes).toEqual([]);

		resetErideRestoreForTests();
		process.env[ERIDE_RESTORE_ENV] = "1";
		reportErideStats({ busy: true, tps: 50, ctx: 1000, ctxMax: 200000 });
		expect(writes).toEqual([]);
	});

	it("caps streaming emissions at one per second and emits the first at once", () => {
		process.env[ERIDE_RESTORE_ENV] = "1";
		start();
		const restoreWrites = writes.length;

		reportErideStats({ busy: true, tps: 50, ctx: 1000, ctxMax: 200000 });
		expect(statsWrites()).toEqual([statsSeq({ busy: true, tps: 50, ctx: 1000, ctxMax: 200000 })]);

		// Half a second later: still capped.
		clock.mockReturnValue(1_000_000 + 500);
		reportErideStats({ busy: true, tps: 60, ctx: 1200, ctxMax: 200000 });
		expect(statsWrites()).toHaveLength(1);

		// Past the second: the newest numbers go out.
		clock.mockReturnValue(1_000_000 + 1100);
		reportErideStats({ busy: true, tps: 70, ctx: 1400, ctxMax: 200000 });
		expect(statsWrites()).toEqual([
			statsSeq({ busy: true, tps: 50, ctx: 1000, ctxMax: 200000 }),
			statsSeq({ busy: true, tps: 70, ctx: 1400, ctxMax: 200000 }),
		]);
		expect(writes.length - restoreWrites).toBe(2); // nothing else was written
	});

	it("emits the idle edge once with busy:false and tps forced to 0, then nothing while idle", () => {
		process.env[ERIDE_RESTORE_ENV] = "1";
		start();
		reportErideStats({ busy: true, tps: 50, ctx: 1000, ctxMax: 200000 });
		clock.mockReturnValue(1_000_000 + 2000);

		reportErideStats({ busy: false, tps: 50, ctx: 1000, ctxMax: 200000 });
		expect(statsWrites()).toEqual([
			statsSeq({ busy: true, tps: 50, ctx: 1000, ctxMax: 200000 }),
			statsSeq({ busy: false, tps: 0, ctx: 1000, ctxMax: 200000 }),
		]);

		// Idle again (a second turn's end without a stream, a stray call): nothing.
		clock.mockReturnValue(1_000_000 + 3000);
		reportErideStats({ busy: false, tps: 0, ctx: 1000, ctxMax: 200000 });
		expect(statsWrites()).toHaveLength(2);
	});

	it("reports a wait's end once: busy false with waiting true, then waiting false, then nothing", () => {
		process.env[ERIDE_RESTORE_ENV] = "1";
		start();
		const idle = { tps: 0, ctx: 1000, ctxMax: 200000 };
		reportErideStats({ busy: true, tps: 50, ctx: 1000, ctxMax: 200000, waiting: false });
		// The turn ends while jobs run: busy false, waiting true, written once.
		clock.mockReturnValue(1_000_000 + 1000);
		reportErideStats({ busy: false, ...idle, waiting: true });
		reportErideStats({ busy: false, ...idle, waiting: true });
		// The jobs finish without a new turn: the ticker's next report carries waiting false.
		clock.mockReturnValue(1_000_000 + 2000);
		reportErideStats({ busy: false, ...idle, waiting: false });
		clock.mockReturnValue(1_000_000 + 3000);
		reportErideStats({ busy: false, ...idle, waiting: false });
		expect(statsWrites()).toEqual([
			statsSeq({ busy: true, tps: 50, ctx: 1000, ctxMax: 200000, waiting: false }),
			statsSeq({ busy: false, ...idle, waiting: true }),
			statsSeq({ busy: false, ...idle, waiting: false }),
		]);
	});

	it("carries the user's cancel as stopped until a new stream", () => {
		process.env[ERIDE_RESTORE_ENV] = "1";
		start();
		const idle = { tps: 0, ctx: 1000, ctxMax: 200000 };
		reportErideStats({ busy: true, tps: 50, ctx: 1000, ctxMax: 200000, stopped: false });
		reportErideStats({ busy: false, ...idle, stopped: true });
		reportErideStats({ busy: true, tps: 10, ctx: 1000, ctxMax: 200000, stopped: false });
		expect(statsWrites()).toEqual([
			statsSeq({ busy: true, tps: 50, ctx: 1000, ctxMax: 200000, stopped: false }),
			statsSeq({ busy: false, ...idle, stopped: true }),
			statsSeq({ busy: true, tps: 10, ctx: 1000, ctxMax: 200000, stopped: false }),
		]);
	});

	it("starts a new stream at once after the idle edge", () => {
		process.env[ERIDE_RESTORE_ENV] = "1";
		start();
		reportErideStats({ busy: true, tps: 50, ctx: 1000, ctxMax: 200000 });
		clock.mockReturnValue(1_000_000 + 100);
		reportErideStats({ busy: false, tps: 50, ctx: 1000, ctxMax: 200000 });
		expect(statsWrites()).toHaveLength(2);

		// The next turn is not throttled behind the previous stream's last emission.
		clock.mockReturnValue(1_000_000 + 200);
		reportErideStats({ busy: true, tps: 10, ctx: 1000, ctxMax: 200000 });
		expect(statsWrites()[2]).toBe(statsSeq({ busy: true, tps: 10, ctx: 1000, ctxMax: 200000 }));
	});

	it("appends the stats clear to the exit clears only after stats were emitted", () => {
		process.env[ERIDE_RESTORE_ENV] = "1";
		start();

		// No stats flowed: quit clears the restore record alone.
		clearErideRestore();
		expect(writes.every(seq => !seq.startsWith(STATS_PREFIX))).toBe(true);

		// A fresh run streams and quits: the stats clear follows the restore clear.
		resetErideRestoreForTests();
		start();
		writes.length = 0;
		reportErideStats({ busy: false, tps: 0, ctx: 1000, ctxMax: 200000 });
		expect(statsWrites()).toEqual([]); // idle without a stream: nothing

		reportErideStats({ busy: true, tps: 50, ctx: 1000, ctxMax: 200000 });
		clearErideRestore();
		expect(writes[0]).toBe(statsSeq({ busy: true, tps: 50, ctx: 1000, ctxMax: 200000 }));
		expect(writes[1]).toBe(formatErideRestoreClear());
		expect(writes[2]).toBe(formatErideStatsClear());
	});
});
