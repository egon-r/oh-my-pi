/**
 * Fork policy: settings groups hidden from the `/settings` panel and `omp config list`.
 *
 * Hidden settings keep their defaults and stay readable and writable through `config.yml`, environment
 * variables, and `omp config get|set`. A hidden setting that something configures (any layer or the
 * environment) stays visible, so a value you changed is never invisible. Inert until
 * {@link installSettingsPolicy} runs.
 */
import type { AnySetting, ScopeLike } from "../config/registry";

/** `tab/group` pairs hidden by default. */
const HIDDEN_SETTING_GROUPS: Readonly<Record<string, true>> = {
	"interaction/Collab": true,
	"interaction/Speech": true,
	"memory/Mnemopi": true,
	"memory/Sharpshooter": true,
	"providers/Fireworks": true,
	"providers/Tiny Model": true,
	"providers/Privacy": true,
};

/** Setting id prefixes hidden by default: whole domains, including their ungrouped settings. */
const HIDDEN_SETTING_PREFIXES: Readonly<Record<string, true>> = {
	"mnemopi.": true,
	"sharpshooter.": true,
};

let installed = false;

export function installSettingsPolicy(): void {
	installed = true;
}

export function resetSettingsPolicy(): void {
	installed = false;
}

/** Whether `setting` is hidden from listings: in a hidden group and not configured in `scope`. */
export function isSettingHiddenByPolicy(setting: AnySetting, scope: ScopeLike): boolean {
	if (!installed) return false;
	const ui = setting.ui;
	const inHiddenGroup = ui?.group !== undefined && HIDDEN_SETTING_GROUPS[`${ui.tab}/${ui.group}`] === true;
	const inHiddenDomain = HIDDEN_SETTING_PREFIXES[`${setting.id.split(".")[0]}.`] === true;
	if (!inHiddenGroup && !inHiddenDomain) return false;
	return !setting.isConfigured(scope);
}
