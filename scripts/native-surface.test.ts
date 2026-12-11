import { describe, expect, test } from "bun:test";
import { declaredNativeNames, missingNativeNames } from "./native-surface";

const DECLARATIONS = `
export interface ShellJobExit {
  token: number
}
export declare class Shell {
  constructor(options?: ShellOptions | undefined | null)
  static adopt(pid: number): Shell
  /**
   * cancelJob(token) in prose must not count as a member.
   */
  cancelJob(token: number): boolean
  /** Single-line doc comment. */
  onJobEvent(callback?: (() => void) | undefined | null): void
  get cwd(): string
}
export declare enum Ellipsis {
  Unicode = 0,
}
export declare function visibleWidth(text: string): number
`;

describe("declaredNativeNames", () => {
	test("lists functions, classes, and class members but not interfaces, enums, or comment prose", () => {
		expect(declaredNativeNames(DECLARATIONS)).toEqual([
			"Shell",
			"Shell.adopt",
			"Shell.cancelJob",
			"Shell.onJobEvent",
			"Shell.cwd",
			"visibleWidth",
		]);
	});
});

describe("missingNativeNames", () => {
	test("reports a member the addon predates under its qualified name", () => {
		const stale = Buffer.from("Shell\0adopt\0cancelJob\0cwd\0visibleWidth");
		expect(missingNativeNames(DECLARATIONS, stale)).toEqual(["Shell.onJobEvent"]);
	});

	test("accepts an addon that carries every declared name", () => {
		const current = Buffer.from("Shell\0adopt\0cancelJob\0onJobEvent\0cwd\0visibleWidth");
		expect(missingNativeNames(DECLARATIONS, current)).toEqual([]);
	});

	test("reads an addon that is a view into a larger buffer", () => {
		const backing = Buffer.from("onJobEvent\0Shell adopt cancelJob cwd visibleWidth");
		const view = backing.subarray("onJobEvent\0".length);
		expect(missingNativeNames(DECLARATIONS, view)).toEqual(["Shell.onJobEvent"]);
	});
});
