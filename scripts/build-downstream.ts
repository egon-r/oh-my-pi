#!/usr/bin/env bun
/**
 * Downstream release build for the native host: macOS arm64 release archives
 * and Linux x64 local builds. Requires the Bun in .bun-version, installed workspace
 * dependencies (bun install --frozen-lockfile --ignore-scripts), Xcode command
 * line tools on macOS (codesign, tar), and a native addon built from this tree in
 * packages/natives/native; without one it is built here with the Rust toolchain
 * (`bun run build:native`). macOS outputs dist/omp-macos-arm64.tar.gz (bin/omp, LICENSE) and
 * dist/SHA256SUMS; Linux outputs the unsigned dist/omp-linux-x64 executable
 * and dist/SHA256SUMS for local installation (no release archive, no publish).
 * Source metadata/native versions are never bumped; all overrides are
 * build-local.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildExportViewer } from "../packages/collab-web/scripts/build-export-viewer";
import { containsLegacyVersionSentinel, containsVersionStamp } from "../packages/natives/native/version-sentinel.js";
import { compileCodingAgent } from "../packages/coding-agent/scripts/compile-binary";
import { missingNativeNames } from "./native-surface";

const root = path.resolve(import.meta.dir, "..");
interface DownstreamHost {
	platform: "darwin" | "linux";
	arch: "arm64" | "x64";
	addonName: string;
	target: Bun.Build.CompileTarget;
}

/** Host platforms the fork ships. */
function downstreamHost(): DownstreamHost | null {
	if (process.platform === "darwin" && process.arch === "arm64") {
		return {
			platform: "darwin",
			arch: "arm64",
			addonName: "pi_natives.darwin-arm64.node",
			target: "bun-darwin-arm64",
		};
	}
	if (process.platform === "linux" && process.arch === "x64") {
		return {
			platform: "linux",
			arch: "x64",
			addonName: "pi_natives.linux-x64.node",
			target: "bun-linux-x64",
		};
	}
	return null;
}

async function run(command: string[], cwd = root): Promise<void> {
	const proc = Bun.spawn(command, { cwd, stdout: "inherit", stderr: "inherit" });
	if ((await proc.exited) !== 0) throw new Error(`Command failed: ${command.join(" ")}`);
}

/** Use the addon already in the native directory, as CI provides it, or build it from this tree's Rust source. */
async function provisionNative(host: DownstreamHost, version: string): Promise<void> {
	const addonPath = path.join(root, "packages/natives/native", host.addonName);
	if (!(await Bun.file(addonPath).exists())) await run([process.execPath, "run", "build:native"]);
	const addon = await fs.readFile(addonPath);
	if (!containsVersionStamp(addon, version) && !containsLegacyVersionSentinel(addon, version)) {
		throw new Error(`${addonPath} does not carry the ${version} version stamp; delete it to rebuild`);
	}
}

/** Refuse an addon that lacks native names this source tree declares: it was built from older source. */
async function assertNativeSurface(host: DownstreamHost): Promise<void> {
	const nativeDir = path.join(root, "packages/natives/native");
	const declarations = await Bun.file(path.join(nativeDir, "index.d.ts")).text();
	const missing = missingNativeNames(declarations, await Bun.file(path.join(nativeDir, host.addonName)).bytes());
	if (missing.length === 0) return;
	throw new Error(
		`${host.addonName} lacks ${missing.length} native names this source tree declares: ${missing.join(", ")}. Delete it to rebuild.`,
	);
}

async function main(): Promise<void> {
	const host = downstreamHost();
	if (!host) throw new Error("Downstream builds require a native macOS arm64 or Linux x64 host");
	const bunVersion = (await Bun.file(path.join(root, ".bun-version")).text()).trim();
	if (Bun.version !== bunVersion) {
		throw new Error(`Expected Bun ${bunVersion}, got ${Bun.version}; select it with mise`);
	}
	// The compiler embeds docs/**/*.md. Refuse local-only or edited docs so
	// workstation notes cannot accidentally enter a public release binary.
	await run(["git", "diff", "--quiet", "HEAD", "--", "docs"]);
	const extraDocs = Bun.spawn(["git", "ls-files", "--others", "-z", "--", "docs"], {
		cwd: root,
		stdout: "pipe",
		stderr: "inherit",
	});
	const extraDocPaths = (await new Response(extraDocs.stdout).text()).split("\0").filter(file => file.endsWith(".md"));
	if ((await extraDocs.exited) !== 0) throw new Error("Unable to inspect release documentation inputs");
	if (extraDocPaths.length) throw new Error(`Refusing to embed untracked documentation: ${extraDocPaths.join(", ")}`);
	const utilsManifestPath = path.join(root, "packages/utils/package.json");
	const utilsManifest = await Bun.file(utilsManifestPath).json();
	const nativeManifest = await Bun.file(path.join(root, "packages/natives/package.json")).json();
	const upstream = utilsManifest.version as string;
	const version = (await Bun.file(path.join(root, "downstream-version.txt")).text()).trim();
	if (
		!/^\d+\.\d+\.\d+$/.test(upstream) ||
		!version.startsWith(`${upstream}-egon.`) ||
		!/^[0-9]+\.[0-9]+\.[0-9]+-egon\.[1-9][0-9]*$/.test(version)
	) {
		throw new Error(`downstream-version.txt must be ${upstream}-egon.N (positive integer N)`);
	}
	if (nativeManifest.version !== upstream) throw new Error("Native and agent upstream versions differ");
	const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "omp-downstream-"));
	const statsPath = path.join(root, "packages/stats/src/embedded-client.generated.txt");
	let originalStats: Buffer | undefined;
	try {
		await provisionNative(host, upstream);
		await assertNativeSurface(host);
		originalStats = await fs.readFile(statsPath);
		await run([process.execPath, "run", "gen:stats"]);
		const viewerMetadata = await buildExportViewer({ outDir: path.join(temporary, "export-assets") });
		const updatePath = path.join(root, "packages/coding-agent/src/cli/managed-install.ts");
		const updateSource = await fs.readFile(updatePath, "utf8");
		const managerSignature =
			"export async function managedInstallName(installPath: string): Promise<string | undefined> {";
		if (updateSource.split(managerSignature).length !== 2)
			throw new Error("Upstream managed-install boundary changed; review downstream updater policy");
		// Every downstream binary, including manually extracted archives, must use
		// the supported manager-owned update path rather than public upstream.
		const managedSource = updateSource.replace(
			managerSignature,
			`${managerSignature}\n\treturn "egon downstream releases (https://github.com/egon-r/oh-my-pi/releases)";`,
		);
		const stage = path.join(temporary, "stage");
		await fs.mkdir(path.join(stage, "bin"), { recursive: true });
		const outfile = path.join(stage, "bin/omp");
		await compileCodingAgent({
			repoRoot: root,
			entrypoint: path.join(root, "packages/coding-agent/src/cli.ts"),
			outfile,
			target: host.target,
			native: { platform: host.platform, arch: host.arch },
			minifyIdentifiers: true,
			skipBuiltinCodesign: host.platform === "darwin",
			files: {
				[utilsManifestPath]: JSON.stringify({ ...utilsManifest, version }),
				[updatePath]: managedSource,
				[path.join(root, "packages/coding-agent/src/export/html/viewer.generated.json")]:
					JSON.stringify(viewerMetadata),
			},
		});
		if (host.platform === "darwin") {
			await run([
				"codesign",
				"--force",
				"--sign",
				"-",
				"--entitlements",
				path.join(root, "scripts/macos-entitlements.plist"),
				outfile,
			]);
		}
		await fs.chmod(outfile, 0o755);
		const dist = path.join(root, "dist");
		await fs.mkdir(dist, { recursive: true });
		let artifactName: string;
		let artifactPath: string;
		if (host.platform === "darwin") {
			await fs.copyFile(path.join(root, "LICENSE"), path.join(stage, "LICENSE"));
			artifactName = "omp-macos-arm64.tar.gz";
			artifactPath = path.join(temporary, artifactName);
			await run([
				"tar",
				"--uid",
				"0",
				"--gid",
				"0",
				"--uname",
				"root",
				"--gname",
				"root",
				"--no-xattrs",
				"--no-acls",
				"--disable-copyfile",
				"-czf",
				artifactPath,
				"-C",
				stage,
				"bin/omp",
				"LICENSE",
			]);
		} else {
			// Local Linux build: ship the standalone executable itself, no release archive.
			artifactName = "omp-linux-x64";
			artifactPath = path.join(stage, "bin/omp");
		}
		const digest = createHash("sha256")
			.update(await fs.readFile(artifactPath))
			.digest("hex");
		await fs.copyFile(artifactPath, path.join(dist, artifactName));
		await fs.writeFile(path.join(dist, "SHA256SUMS"), `${digest}  ${artifactName}\n`);
		console.log(`Built ${version}: dist/${artifactName} and dist/SHA256SUMS`);
	} finally {
		try {
			if (originalStats !== undefined) await fs.writeFile(statsPath, originalStats);
		} finally {
			await fs.rm(temporary, { recursive: true, force: true });
		}
	}
}

await main();
