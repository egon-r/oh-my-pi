/**
 * Guard for downstream builds that reuse a published native addon.
 *
 * The addon's release stamp only proves which upstream release it was built
 * from. A source tree merged from commits after that release can call native
 * methods the published addon never had (`Shell.onJobEvent` in 19.4.9-egon.1),
 * which compiles and smoke-tests fine and then fails on first use. The napi
 * names of every function, class, and class member are embedded in the addon,
 * so a name the generated `index.d.ts` declares but the addon lacks means the
 * tree is newer than the addon.
 */

const FUNCTION_DECLARATION = /^export declare function ([A-Za-z_$][\w$]*)/;
const CLASS_DECLARATION = /^export declare class ([A-Za-z_$][\w$]*)/;
const CLASS_MEMBER = /^ {2}(?:static\s+)?(?:readonly\s+)?(?:(?:get|set)\s+)?([A-Za-z_$][\w$]*)\??\s*[(:<]/;

/** Runtime names `index.d.ts` declares: functions, classes, and each class's members (`Class.member`). */
export function declaredNativeNames(declarations: string): string[] {
	const names: string[] = [];
	let className: string | undefined;
	let inComment = false;
	for (const line of declarations.split("\n")) {
		if (inComment) {
			inComment = !line.includes("*/");
			continue;
		}
		if (line.trimStart().startsWith("/**") && !line.includes("*/")) {
			inComment = true;
			continue;
		}
		if (className === undefined) {
			const fn = FUNCTION_DECLARATION.exec(line);
			if (fn) names.push(fn[1]);
			const cls = CLASS_DECLARATION.exec(line);
			if (cls) {
				className = cls[1];
				names.push(className);
			}
			continue;
		}
		if (line.startsWith("}")) {
			className = undefined;
			continue;
		}
		const member = CLASS_MEMBER.exec(line);
		if (member && member[1] !== "constructor") names.push(`${className}.${member[1]}`);
	}
	return names;
}

/**
 * Declared names whose identifier never occurs in `addon`. Substring presence is
 * a lower bound (a short name can hide inside a longer one), so a clean result
 * does not prove the surfaces match, but every missing name is a certain
 * mismatch.
 */
export function missingNativeNames(declarations: string, addon: Uint8Array): string[] {
	const haystack = Buffer.from(addon.buffer, addon.byteOffset, addon.byteLength);
	const present = new Map<string, boolean>();
	return declaredNativeNames(declarations).filter(qualified => {
		const name = qualified.slice(qualified.lastIndexOf(".") + 1);
		let found = present.get(name);
		if (found === undefined) {
			found = haystack.includes(name);
			present.set(name, found);
		}
		return !found;
	});
}
