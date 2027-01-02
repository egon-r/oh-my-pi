import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { processFileArguments } from "@oh-my-pi/pi-coding-agent/cli/file-processor";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgImagesBlockImages } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const redPng = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
	"base64",
);

it("views a discovered image through bare bash only while the active model has vision", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "bare-image-"));
	const model = createMockModel({ responses: [] }).model;
	let activeModel: Model = { ...model, input: ["text"] };
	const settings = Settings.isolated({ "bashInterceptor.enabled": false });
	const session: ToolSession = {
		bare: true,
		cwd,
		hasUI: false,
		settings,
		getActiveModel: () => activeModel,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	};
	const bash = new BashTool(session);
	const oldDescription = bash.description;
	const command = `base64 < 'red image.jpg' | view-image -`;
	let preview: string | undefined;
	try {
		await Bun.write(path.join(cwd, "red image.jpg"), await new Bun.Image(redPng).jpeg().bytes());
		activeModel = { ...model, input: ["text", "image"] };
		expect(bash.description).toContain("base64 < file | view-image -");
		const result = await bash.execute("bare-image", { command });
		for (const block of result.content) {
			if (block.type === "text") preview ??= /^Image saved: (.+)$/mu.exec(block.text)?.[1];
		}
		const images = result.content.filter(block => block.type === "image");
		expect(images).toHaveLength(1);
		const { width, height } = await new Bun.Image(Buffer.from(images[0]!.data, "base64")).metadata();
		expect([width, height]).toEqual([1, 1]);

		const invalid = await bash.execute("bad-image", { command: "printf junk | view-image -" });
		expect(invalid.isError).toBe(true);
		expect(invalid.content[0]).toMatchObject({ text: expect.stringContaining("view-image:") });

		activeModel = { ...model, input: ["text"] };
		expect(bash.description).toBe(oldDescription);
		expect(bash.description).not.toContain("view-image");
		const textOnly = await bash.execute("text-only", { command });
		expect(textOnly.content.some(block => block.type === "image")).toBe(false);

		activeModel = { ...model, input: ["text", "image"] };
		cfgImagesBlockImages.override(settings, true);
		expect(bash.description).toBe(oldDescription);
		const blocked = await bash.execute("images-blocked", { command });
		expect(blocked.content.some(block => block.type === "image")).toBe(false);
	} finally {
		if (preview) await removeWithRetries(preview);
		await removeWithRetries(cwd);
	}
});

it("loads a bare no-tools @image argument as user content, not through read", async () => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "bare-attachment-"));
	try {
		const filename = path.join(cwd, "attached.png");
		await Bun.write(filename, redPng);
		const args = parseArgs(["--bare", "--no-tools", `@${filename}`, "What color?"]);
		expect(args.tools).toBeUndefined();
		const { images } = await processFileArguments(args.fileArgs, { autoResizeImages: false });
		expect(images).toEqual([
			expect.objectContaining({ type: "image", mimeType: "image/png", data: redPng.toString("base64") }),
		]);
	} finally {
		await removeWithRetries(cwd);
	}
});
