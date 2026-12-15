/**
 * Wake-cache line: the classification and formatting a woken subagent's
 * delivered result text carries. Contract under test: the ratio classes place
 * 0.8/0.2 boundaries on specific sides, zero context claims a miss, and a
 * provider that omits cache fields (or a response with no usage at all)
 * yields no line rather than a claimed miss.
 */
import { describe, expect, it } from "bun:test";
import {
	appendWakeCacheLine,
	classifyWakeCache,
	formatWakeCacheLine,
} from "@oh-my-pi/pi-coding-agent/task/result-summary";

describe("classifyWakeCache", () => {
	it("classifies a 0.8 ratio as hit and anything below as partial", () => {
		expect(classifyWakeCache(0.8)).toBe("hit");
		expect(classifyWakeCache(0.79)).toBe("partial");
	});

	it("classifies a 0.2 ratio as partial and anything below as miss", () => {
		expect(classifyWakeCache(0.2)).toBe("partial");
		expect(classifyWakeCache(0.199)).toBe("miss");
	});
});

describe("formatWakeCacheLine", () => {
	it("renders the miss example with idle time", () => {
		const line = formatWakeCacheLine({
			usage: { input: 84_000, cacheRead: 0, cacheWrite: 0 },
			idleMs: 11 * 60_000,
		});
		expect(line).toBe("wake cache: miss (cacheRead 0 of 84K context, idle 11m)");
	});

	it("renders a hit when most of the context survived the idle gap", () => {
		const line = formatWakeCacheLine({
			usage: { input: 1_000, cacheRead: 9_000, cacheWrite: 0 },
			idleMs: 30_000,
		});
		expect(line).toMatch(/^wake cache: hit \(cacheRead \d[\d.]*K? of \d[\d.]*K? context, idle \S+\)$/);
	});

	it("renders a partial wake when only some of the context is warm", () => {
		const line = formatWakeCacheLine({ usage: { input: 500, cacheRead: 500, cacheWrite: 500 } });
		expect(line).toMatch(/^wake cache: partial \(cacheRead \S+ of 1\.5K context\)$/);
	});

	it("claims a miss for zero context instead of dividing by zero", () => {
		const line = formatWakeCacheLine({ usage: { input: 0, cacheRead: 0, cacheWrite: 0 } });
		expect(line).toBe("wake cache: miss (cacheRead 0 of 0 context)");
	});

	it("omits the idle clause when the idle time is unknown", () => {
		const line = formatWakeCacheLine({ usage: { input: 84_000, cacheRead: 0, cacheWrite: 0 } });
		expect(line).toBe("wake cache: miss (cacheRead 0 of 84K context)");
		expect(line).not.toContain("idle");
	});

	it("yields no line when the provider did not report cache fields", () => {
		expect(formatWakeCacheLine({ usage: { input: 500 } })).toBeUndefined();
	});

	it("yields no line when no response reported usage", () => {
		expect(formatWakeCacheLine({ usage: undefined, idleMs: 60_000 })).toBeUndefined();
	});
});

describe("appendWakeCacheLine", () => {
	it("appends the line as the delivered text's last line", () => {
		expect(appendWakeCacheLine("result body", "wake cache: hit")).toBe("result body\nwake cache: hit");
	});

	it("returns the delivered text unchanged without a line", () => {
		expect(appendWakeCacheLine("result body", undefined)).toBe("result body");
	});
});
