import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { orderedSettings } from "../../src/config/all-settings";
import { installSettingsPolicy, isSettingHiddenByPolicy, resetSettingsPolicy } from "../../src/fork/settings-policy";
import { Settings, settings } from "../../src/config/settings";
import { createSettingsHost } from "../../src/config/settings-ui";

/** Groups this fork hides from the settings panel and `omp config list`. */
const HIDDEN_GROUPS = new Set([
	"interaction/Collab",
	"interaction/Speech",
	"memory/Mnemopi",
	"memory/Sharpshooter",
	"providers/Fireworks",
	"providers/Tiny Model",
	"providers/Privacy",
]);

function hiddenSettings() {
	return orderedSettings().filter(setting => {
		const ui = setting.ui;
		return ui?.group !== undefined && HIDDEN_GROUPS.has(`${ui.tab}/${ui.group}`);
	});
}

describe("settings policy", () => {
	beforeAll(async () => {
		await Settings.init({ inMemory: true });
	});
	afterEach(() => resetSettingsPolicy());

	it("hides nothing before install", () => {
		const hidden = hiddenSettings();
		expect(hidden.length).toBeGreaterThan(0);
		for (const setting of hidden) expect(isSettingHiddenByPolicy(setting, settings), setting.id).toBeFalse();
	});

	it("drops hidden groups from the settings panel while keeping configured siblings visible", () => {
		installSettingsPolicy();
		const host = createSettingsHost();
		const visible = new Set(host.entries.map(entry => entry.path));
		const hidden = hiddenSettings();
		expect(hidden.length).toBeGreaterThan(0);
		for (const setting of hidden) expect(visible.has(setting.id), setting.id).toBeFalse();
		// Whole hidden domains drop their ungrouped settings too (mnemopi.*, sharpshooter.*).
		expect(visible.has("mnemopi.debug")).toBeFalse();
		expect(visible.has("sharpshooter.intervalMinutes")).toBeFalse();
		// A group in the same tabs that stays enabled keeps its entries.
		expect(host.entries.some(entry => entry.path === "memory.backend")).toBeTrue();
	});

	it("keeps a hidden setting visible once something configures it, and hides it again after unset", () => {
		installSettingsPolicy();
		const setting = hiddenSettings().find(
			candidate => candidate.ui?.tab === "memory" && candidate.default !== undefined,
		);
		expect(setting).toBeDefined();
		const host = () => new Set(createSettingsHost().entries.map(entry => entry.path));
		expect(host().has(setting!.id)).toBeFalse();

		setting!.set(settings, setting!.default);
		try {
			expect(host().has(setting!.id)).toBeTrue();
		} finally {
			setting!.unset(settings);
		}
		expect(host().has(setting!.id)).toBeFalse();
	});
});
