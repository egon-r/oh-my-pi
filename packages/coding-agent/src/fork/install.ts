import { installSettingsPolicy } from "./settings-policy";
import { installSlashPolicy } from "./slash-policy";

/** Activate the fork's default-off slash commands and hidden settings groups. Called once from the CLI entry. */
export function installForkPolicy(env: Readonly<Record<string, string | undefined>> = process.env): void {
	installSlashPolicy(env);
	installSettingsPolicy();
}
