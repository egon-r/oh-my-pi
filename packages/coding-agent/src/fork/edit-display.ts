import * as fs from "node:fs";
import * as path from "node:path";
import { getProjectAgentDir, isEnoent, isProjectTrusted, isRecord, logger } from "@oh-my-pi/pi-utils";

function loadSummaryFiles(cwd: string): ReadonlySet<string> | undefined {
	const file = path.join(getProjectAgentDir(cwd), "edit-display.json");
	try {
		const rules: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (!isRecord(rules)) throw new Error('Expected an object mapping filenames to "summary" or "full"');
		const summary = new Set<string>();
		for (const [name, mode] of Object.entries(rules)) {
			if (!name || path.win32.basename(name) !== name || (mode !== "summary" && mode !== "full")) {
				throw new Error('Expected a bare filename and a display mode of "summary" or "full"');
			}
			if (mode === "summary") summary.add(name);
		}
		return summary.size > 0 ? summary : undefined;
	} catch (error) {
		if (!isEnoent(error)) logger.warn("Ignoring invalid edit display rules", { file, error });
		return undefined;
	}
}

/** Snapshot the rules outside the render loop, including when the file is absent. */
export class EditDisplayRules {
	#cwd: string | undefined;
	#summaryFiles: ReadonlySet<string> | undefined;

	forCwd(cwd: string): ReadonlySet<string> | undefined {
		if (!isProjectTrusted()) return undefined;
		if (this.#cwd !== cwd) {
			this.#summaryFiles = loadSummaryFiles(cwd);
			this.#cwd = cwd;
		}
		return this.#summaryFiles;
	}
}
