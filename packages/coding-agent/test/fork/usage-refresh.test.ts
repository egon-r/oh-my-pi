import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cycleUsageAutoRefresh, usageAutoRefreshMs } from "@oh-my-pi/pi-coding-agent/fork/usage-refresh";
import { UsageDashboardModel } from "@oh-my-pi/pi-coding-agent/ui/overlays/panels/usage-dashboard-model";
import {
	buildResumeArgv,
	resetProgramResumeForTests,
	setResumeUsageView,
} from "@oh-my-pi/pi-coding-agent/utils/program-resume";

const MINUTE = 60_000;

describe("usage view auto refresh", () => {
	it("counts down, refreshes when due, restarts after a failure and stops on close", async () => {
		const settings = Settings.isolated();
		let now = 1_000_000;
		let refreshes = 0;
		const model = new UsageDashboardModel({
			reports: [],
			unavailableAccounts: [],
			history: [],
			now: () => now,
			renderDetail: () => "",
			loadActivity: async () => {},
			refresh: async () => {
				refreshes++;
				throw new Error("offline");
			},
			autoRefresh: {
				intervalMs: () => usageAutoRefreshMs(settings),
				cycle: () => cycleUsageAutoRefresh(settings),
			},
			onClose: () => {},
			terminalRows: () => 40,
		});
		expect(model.autoLabel()).toBe("auto 15m · next 15m");
		now += 14.5 * MINUTE;
		model.tick();
		expect([refreshes, model.autoLabel()]).toEqual([0, "auto 15m · next 30s"]);
		now += MINUTE;
		model.tick();
		await Bun.sleep(0);
		expect([refreshes, model.autoLabel()]).toEqual([1, "auto 15m · next 15m"]);

		model.key("a");
		expect(model.autoLabel()).toBe("auto 30m · next 30m");
		model.key("a");
		expect(model.autoLabel()).toBe("auto off");
		now += 60 * MINUTE;
		model.tick();
		expect(refreshes).toBe(1);

		model.key("a");
		model.close();
		now += 60 * MINUTE;
		model.tick();
		expect(refreshes).toBe(1);
	});
});

describe("usage view resume", () => {
	beforeEach(resetProgramResumeForTests);
	afterEach(resetProgramResumeForTests);

	it("passes --usage in the resume command only while the view is open", () => {
		const build = () => buildResumeArgv(undefined, "/tmp", { launchArgs: ["--usage", "--no-lsp"], baseCmd: ["omp"] });
		expect(build()).not.toContain("--usage");
		setResumeUsageView(true);
		expect(build().filter(arg => arg === "--usage")).toHaveLength(1);
		expect(build()).toContain("--no-lsp");
	});
});
