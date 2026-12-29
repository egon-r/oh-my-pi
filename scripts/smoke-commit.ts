#!/usr/bin/env bun
/**
 * `bun scripts/smoke-commit.ts <omp binary>`: drive a built binary through a real `commit()` in a
 * scratch repository and require the line its post-commit hook printed. A scripted local model edits
 * a file and commits it, so this crosses the embedded native addon without credentials. It fails when
 * the addon does not match the source, which a comparison of native names cannot detect.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const HOOK_LINE = "smoke-post-commit-hook-line";
const SUBJECT = "smoke commit";

if (!process.argv[2]) throw new Error("Usage: bun scripts/smoke-commit.ts <omp binary>");
const binary = path.resolve(process.argv[2]);

const calls = [
	{ name: "write", arguments: { path: "notes.md", content: "new\n" } },
	{
		name: "eval",
		arguments: { language: "js", code: `const d = await commit.draft(); await d.commit("${SUBJECT}");` },
	},
];
const toolResults: unknown[] = [];

using server = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(request) {
		if (!request.url.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
		const { messages } = (await request.json()) as { messages: { role: string; content: unknown }[] };
		const results = messages.filter(message => message.role === "tool");
		toolResults.splice(0, toolResults.length, ...results.map(message => message.content));
		const call = calls[results.length];
		const delta = call
			? {
					role: "assistant",
					tool_calls: [
						{
							index: 0,
							id: `call_${results.length}`,
							type: "function",
							function: { name: call.name, arguments: JSON.stringify(call.arguments) },
						},
					],
				}
			: { role: "assistant", content: "done" };
		const chunk = (choice: object) =>
			`data: ${JSON.stringify({ id: "smoke", object: "chat.completion.chunk", created: 0, model: "smoke", choices: [{ index: 0, ...choice }] })}\n\n`;
		return new Response(
			`${chunk({ delta })}${chunk({ delta: {}, finish_reason: call ? "tool_calls" : "stop" })}data: [DONE]\n\n`,
			{ headers: { "content-type": "text/event-stream" } },
		);
	},
});

const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "omp-smoke-commit-"));
try {
	const home = path.join(scratch, "home");
	const agentDir = path.join(home, ".omp", "agent");
	const repo = path.join(scratch, "repo");
	await fs.mkdir(repo, { recursive: true });
	await Bun.write(
		path.join(agentDir, "models.yml"),
		[
			"providers:",
			"  smoke:",
			`    baseUrl: http://127.0.0.1:${server.port}/v1`,
			"    api: openai-completions",
			"    auth: none",
			"    models:",
			"      - id: smoke",
			"        contextWindow: 200000",
			"        maxTokens: 8192",
			"",
		].join("\n"),
	);
	// An isolated home keeps the developer's credentials, settings and Git config out.
	const env = {
		PATH: process.env.PATH ?? "",
		HOME: home,
		PI_CODING_AGENT_DIR: agentDir,
		GIT_CONFIG_NOSYSTEM: "1",
	};
	const run = async (command: string[]): Promise<string> => {
		const proc = Bun.spawn(command, {
			cwd: repo,
			env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 120_000,
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (code !== 0) throw new Error(`${command.join(" ")} exited ${code}:\n${stdout}${stderr}`);
		return stdout;
	};
	await run(["git", "init", "-q"]);
	await run(["git", "config", "user.name", "Smoke"]);
	await run(["git", "config", "user.email", "smoke@example.invalid"]);
	await run(["git", "config", "core.hooksPath", ".git/hooks"]);
	await Bun.write(path.join(repo, "notes.md"), "old\n");
	await run(["git", "add", "notes.md"]);
	await run(["git", "commit", "-qm", "seed"]);
	const hook = path.join(repo, ".git", "hooks", "post-commit");
	await Bun.write(hook, `#!/bin/sh\necho ${HOOK_LINE}\n`);
	await fs.chmod(hook, 0o755);

	const flags = ["--model", "smoke/smoke", "--tools", "write,eval", "--no-title", "--no-extensions", "--no-lsp"];
	await run([binary, ...flags, "-p", "commit the change"]);

	const printed = JSON.stringify(toolResults);
	const subject = (await run(["git", "log", "-1", "--format=%s"])).trim();
	if (subject !== SUBJECT || !printed.includes(`post-commit hook:\\n${HOOK_LINE}`)) {
		throw new Error(`commit() did not show the post-commit hook line (HEAD: ${subject}). Tool results: ${printed}`);
	}
	console.log("commit() smoke test passed");
} finally {
	await fs.rm(scratch, { recursive: true, force: true });
}
