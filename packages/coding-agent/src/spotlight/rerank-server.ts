/**
 * The llama-server that scores Spotlight rankings with Qwen3-Reranker-0.6B locally: the binary and cudart
 * bundle of one pinned llama.cpp release plus the GGUF, installed under the tiny-models cache, lazily spawned
 * on the first ranking and shared with every omp process of the user through a fixed port. The process that
 * spawned the server owns its lifecycle and kills it after an idle timeout or on exit; other processes reuse
 * it through the health probe and never kill it.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, logger, withFileLock } from "@oh-my-pi/pi-utils";
import { getTinyModelsCacheDir } from "@oh-my-pi/pi-utils";
import { downloadFile } from "../downloads/file";
import { installPinnedHubFiles, type PinnedHubFile, pinnedHubFilesReady } from "../downloads/pinned-hub-files";
import { sha256File } from "../utils/file-hash";

/** llama.cpp release the server binary comes from; every asset below is pinned to it. */
const LLAMA_BUILD = "b13368";

interface PinnedTarball {
	url: string;
	sha256: string;
	size: number;
}

/** The server binary and its CUDA 13.5 runtime bundle, as released for Ubuntu x64. */
const LLAMA_SERVER_TARBALL: PinnedTarball = {
	url: `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_BUILD}/llama-${LLAMA_BUILD}-bin-ubuntu-cuda-13.5-x64.tar.gz`,
	sha256: "5e02a5c20816617e12a1a80bccb28adb796effd60a277280bedece458d7f3ebd",
	size: 227_579_048,
};

const CUDART_TARBALL: PinnedTarball = {
	url: `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_BUILD}/cudart-llama-${LLAMA_BUILD}-bin-ubuntu-cuda-13.5-x64.tar.gz`,
	sha256: "23b3f4a151e762dc15690450a4504b6d0e32cce441a6b6fbe9ae9c5cb3cb875d",
	size: 444_080_035,
};

/** The reranking weights, from the llama.cpp maintainers' own conversion. */
const RERANKER_FILES: readonly PinnedHubFile[] = [
	{
		repo: "ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF",
		revision: "a02f48bb4f057028298c21fa033da2b30d7742d5",
		source: "qwen3-reranker-0.6b-q8_0.gguf",
		target: "qwen3-reranker-0.6b-q8_0.gguf",
		size: 639_153_184,
		sha256: "22c9979ce4fbcdc5acdc310c6641c32797eff1aa980b8f7a2db8a8ea23429a48",
	},
];

/** The name every ranker request and the server's `--alias` agree on. */
export const RERANKER_MODEL_NAME = "qwen3-reranker-0.6b";

/** Port the server listens on; override with `OMP_SPOTLIGHT_RERANK_PORT`. */
export const RERANK_SERVER_PORT = Number(process.env.OMP_SPOTLIGHT_RERANK_PORT) || 8128;

/** How long an idle server is kept loaded before the owning process kills it. */
export const RERANK_SERVER_IDLE_MS = Number(process.env.OMP_SPOTLIGHT_RERANK_IDLE_MS) || 5 * 60_000;

/** Bound on waiting for a freshly spawned server to report healthy, model load included. */
const SERVER_START_TIMEOUT_MS = 90_000;
/** Bound on one health probe of a port that may host a server of another process. */
const HEALTH_PROBE_TIMEOUT_MS = 500;

/** One live (or about-to-be-live) reranking server. */
export interface RerankServerHandle {
	/** Base URL, `http://127.0.0.1:<port>`; rankers POST `<baseUrl>/v1/rerank`. */
	readonly baseUrl: string;
	/** The model name requests must carry (the server's `--alias`). */
	readonly model: string;
	/** Marks the server as in use, deferring the owning process's idle shutdown. */
	noteUsage(): void;
	/** A ranker's request failed in transport: drop this server so the next ensure resolves a live one. */
	markDead(): void;
}

/** Directory of the rerank assets inside the tiny-models cache. */
export function rerankAssetsDir(): string {
	return path.join(getTinyModelsCacheDir(), "spotlight");
}

let serverPromise: Promise<RerankServerHandle> | undefined;

/**
 * The server for this process to rank through: an already-healthy one on {@link RERANK_SERVER_PORT} if any omp
 * process left one there, else one spawned here after its assets are installed. One promise per process; the
 * promise is never aborted so a timed-out first ranking still leaves a warm server for the next.
 *
 * @throws `SpotlightError` (code `transport`) when the server cannot be installed or started.
 */
export function ensureRerankServer(): Promise<RerankServerHandle> {
	serverPromise ??= startRerankServer().catch(error => {
		serverPromise = undefined;
		throw error;
	});
	return serverPromise;
}

/** Stop the idle timer and, when this process owns the server, kill it. Exposed for tests. */
export function stopRerankServer(): void {
	serverPromise = undefined;
	killOwnedServer();
}

async function startRerankServer(): Promise<RerankServerHandle> {
	const baseUrl = `http://127.0.0.1:${RERANK_SERVER_PORT}`;
	if (await healthyServer(baseUrl)) {
		// Another process's server: not ours to kill, but a dead one must not stay memoized.
		return {
			baseUrl,
			model: RERANKER_MODEL_NAME,
			noteUsage: () => {},
			markDead: () => {
				serverPromise = undefined;
			},
		};
	}
	const { binary, libraryDir, model } = await installServerAssets();
	const logPath = path.join(rerankAssetsDir(), "server.log");
	const log = fs.openSync(logPath, "a");
	const child = Bun.spawn(
		[
			binary,
			"--rerank",
			"-m",
			model,
			"--port",
			String(RERANK_SERVER_PORT),
			"--host",
			"127.0.0.1",
			"-c",
			"8192",
			"-b",
			"512",
			"-ub",
			"512",
			// No `-ngl`: unset, llama.cpp fits the layers to the VRAM free at load and offloads the rest, where a
			// pinned 99 aborts that fit ("n_gpu_layers already set by user") and dies on the KV-cache cudaMalloc
			// whenever another model holds the card.
			"--alias",
			RERANKER_MODEL_NAME,
		],
		{
			env: { ...process.env, LD_LIBRARY_PATH: [libraryDir, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":") },
			stdout: log,
			stderr: log,
		},
	);
	// Bun's event loop otherwise waits for the child, so CLI processes would hang at exit instead of killing it
	// through the "exit" hook.
	child.unref();
	const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
	while (Date.now() < deadline) {
		if (child.exitCode !== null) break;
		if (await healthyServer(baseUrl)) return ownedServer(baseUrl, child);
		await Bun.sleep(250);
	}
	child.kill();
	// Another process may have won the port while ours failed to bind; reuse what answered.
	if (await healthyServer(baseUrl)) return ownedServer(baseUrl, child);
	const exit = await child.exited;
	throw Object.assign(new Error(`spotlight: llama-server exited with ${exit}; see ${logPath}`), {
		code: "transport",
		status: 0,
	});
}

let killOwnedServer = (): void => {};

function ownedServer(baseUrl: string, child: Bun.Subprocess<"ignore", number, number>): RerankServerHandle {
	let idle: ReturnType<typeof setTimeout> | undefined;
	const owner = { baseUrl, model: RERANKER_MODEL_NAME, noteUsage: resetIdle, markDead: discardServer };
	const exitListener = () => child.kill();
	process.once("exit", exitListener);
	killOwnedServer = () => {
		process.off("exit", exitListener);
		child.kill();
		clearTimeout(idle);
	};
	function resetIdle(): void {
		clearTimeout(idle);
		idle = setTimeout(() => {
			logger.debug("spotlight: idle rerank server shut down", { port: RERANK_SERVER_PORT });
			killOwnedServer();
			serverPromise = undefined;
		}, RERANK_SERVER_IDLE_MS);
		idle.unref?.();
	}
	/** The server is unreachable: drop it exactly like the idle timer would, so the next ranking re-ensures. */
	function discardServer(): void {
		logger.debug("spotlight: rerank server discarded after a failed request", { port: RERANK_SERVER_PORT });
		killOwnedServer();
		serverPromise = undefined;
	}
	resetIdle();
	return owner;
}

async function healthyServer(baseUrl: string): Promise<boolean> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), HEALTH_PROBE_TIMEOUT_MS);
	try {
		const response = await fetch(`${baseUrl}/health`, { signal: controller.signal });
		if (!response.ok) return false;
		const body = (await response.json()) as { status?: unknown };
		return body.status === "ok";
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Install the pinned binary, cudart bundle and weights under {@link rerankAssetsDir}, cross-process safe, and
 * return the paths to spawn. Warm starts are one ready-marker read.
 */
async function installServerAssets(): Promise<{ binary: string; libraryDir: string; model: string }> {
	const root = rerankAssetsDir();
	const serverDir = path.join(root, "llama-server");
	const model = await installRerankerWeights();
	await withFileLock(`${serverDir}.lock`, async () => {
		if (await llamaServerReady(serverDir)) return;
		await fsp.mkdir(serverDir, { recursive: true });
		await installTarball(serverDir, LLAMA_SERVER_TARBALL);
		await installTarball(serverDir, CUDART_TARBALL);
		await fsp.writeFile(path.join(serverDir, ".omp-ready"), serverStamp());
	});
	return {
		binary: path.join(serverDir, `llama-${LLAMA_BUILD}`, "llama-server"),
		libraryDir: path.join(serverDir, `cudart-llama-${LLAMA_BUILD}-bin-ubuntu-cuda-13.5-x64`),
		model,
	};
}

/** Content of the server dir's ready marker; changes whenever a pinned tarball does. */
function serverStamp(): string {
	return [LLAMA_SERVER_TARBALL.sha256, CUDART_TARBALL.sha256].join("\n");
}

async function llamaServerReady(serverDir: string): Promise<boolean> {
	try {
		return (await Bun.file(path.join(serverDir, ".omp-ready")).text()).trim() === serverStamp();
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

/** Download one pinned tarball into `dir` (verified by digest) and extract it there. */
async function installTarball(dir: string, tarball: PinnedTarball): Promise<void> {
	const archive = path.join(dir, path.basename(tarball.url));
	const part = `${archive}.part`;
	await downloadFile(tarball.url, part, { timeoutMs: 30 * 60_000 });
	if ((await fsp.stat(part)).size !== tarball.size) {
		throw new Error(`spotlight: llama-server download is not the pinned ${tarball.size} bytes`);
	}
	const digest = await sha256File(part);
	if (digest !== tarball.sha256) {
		throw new Error(`spotlight: llama-server download digest ${digest} does not match the pin`);
	}
	await fsp.rename(part, archive);
	const proc = Bun.spawn(["tar", "-xzf", archive, "-C", dir]);
	if ((await proc.exited) !== 0) {
		throw new Error(`spotlight: extracting ${path.basename(tarball.url)} failed`);
	}
	// The extracted tree is what runs; the archive is dead weight (about 670 MB).
	await fsp.rm(archive, { force: true });
}

/** Install the reranker GGUF under its own directory; returns its path. */
async function installRerankerWeights(): Promise<string> {
	const dir = path.join(rerankAssetsDir(), "qwen3-reranker-0.6b");
	if (await pinnedHubFilesReady(dir, RERANKER_FILES)) return path.join(dir, RERANKER_FILES[0]!.target);
	await installPinnedHubFiles(dir, RERANKER_FILES, {});
	return path.join(dir, RERANKER_FILES[0]!.target);
}
