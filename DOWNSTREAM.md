# egon-r OMP distribution

This is an independently maintained fork of [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi). Compatibility with upstream is not guaranteed. Use this repository's releases and package-manager commands, not upstream's installer or updater.

## Changes on top of upstream

Behavioral changes this fork carries beyond the build and release pipeline (authoritative list: `git diff upstream/main..HEAD`):

- **Per-item Hindsight retain tags.** The `retain` tool accepts optional per-item `tags` that replace the session-default tags for that item; global items stay untagged, tagged requests send `observation_scopes: combined`, and every item's tags are validated before any part of a batch is queued. Ported onto upstream's durable retain outbox. See [docs/memory.md](docs/memory.md).
- **Local judgment fixes.** Small local models judge multi-question requests one question at a time (`LocalJudge`), and an explicit empty `retry.fallbackChains.judge` chain opts out of remote/session judge fallback. Opt-in quality runner: `bun packages/coding-agent/bench/local-judge.ts`. See [docs/local-models.md](docs/local-models.md).
- **Subagent resolved model in history titles.** `history://` transcript titles include the subagent's resolved model (upstream 19.4 already surfaces it in task envelopes).
- **eride restore integration.** When `ERIDE_RESTORE=1` (set by the eride terminal workspace in its windows) and stdout is a TTY in the interactive TUI, omp prints `ESC ] 7771 ; restore ; <base64 JSON {argv, cwd}> ESC \` over the session lifecycle so eride can relaunch it with `--restore <session file>`, and an empty payload on a clean quit. Without that variable nothing is emitted and behavior is unchanged. See `packages/coding-agent/src/utils/eride-restore.ts`.
- **eride agent decisions.** When `ERIDE_SOCKET` and `ERIDE_WINDOW` are set (exported by eride to its windows), omp sends each question and approval to eride as one `window=<id> request <json>` line on a connection it keeps open, and the first answer on either side wins: form dialogs (`ask`, card decks, MCP elicitations with Decline — raced in one place, `ExtensionUiController.#formDialog`) and tool approvals through the extension approval API, with every answer the prompt offers. eride replies `answered` (options by index), `declined`, `withdrawn` or `error: …`, and may write `{"status":"active"}` lines while the user edits, which restart the ask countdown; anything but answered or declined leaves omp's own prompt as the only way to answer, and hanging up withdraws the request. Approval feedback is delivered to the model as steering after the tool result. Without those variables nothing happens. See `packages/coding-agent/src/eride-ask.ts` and eride's docs/acp.md.
- **Post-commit hook output.** `commit()` prints and returns what the repository's post-commit hook printed (`hookOutput`), also when the hook fails.
- **Stale inline image slices.** On the main screen a direct kitty placement whose row is rewritten or erased is deleted (`overwrittenPlacements`, `packages/tui/src/driver/images/viewport.ts`); eride and other terminals without Unicode placeholders otherwise keep it on top of the new text.
- **eride system prompt.** With the same variables set, the prompt gets an eride guide for the main agent in place of the eride MCP route lines, short internal URL entries (full text in `help://read/urls`), and drops a few rules the tool descriptions repeat. Subagents get the trims but not the guide. See `packages/coding-agent/src/fork/eride-prompt.ts` and `src/prompts/system/eride-guide.md`; the template changes are `{% if not eride %}` conditions in `system-prompt.md`.
- **Subagent wake cache verdict.** A woken (re-activated) subagent's delivered result text — the parent's async job delivery and the IRC wake-turn relay — carries one `wake cache:` line classifying the turn's first provider response as hit/partial/miss from `cacheRead` over `input + cacheRead + cacheWrite`, with the response's context size and the idle time before the wake. Fresh runs send no line, and responses without provider-reported cache fields stay silent rather than claiming a miss. See `packages/coding-agent/src/task/result-summary.ts`.
- **eride omp stats.** In the same `ERIDE_RESTORE` mode, omp also emits `ESC ] 7771 ; stats ; <base64 JSON {busy,tps,ctx,ctx_max}> ESC \` so eride's tab bar can show a busy icon, tok/s and context %. See `packages/coding-agent/src/utils/eride-restore.ts`. The tok/s sums the main turn and every streaming subagent's live meter, the window counts as busy while any of them streams, and a 1 Hz ticker keeps it moving while only subagents run.
- **Usage reporting for Zhipu and DeepSeek.** `/usage` now covers `zhipu-coding-plan` (open.bigmodel.cn serves Z.AI's quota API, so GLM Coding Plan credit windows and plan tier appear) and `deepseek` (pay-as-you-go balance endpoint, one row per currency; balances render as plain amounts, exhausted when DeepSeek blocks requests). Unitless balances render in the CLI report, TUI status line and dashboard instead of `no data`.
- **Strict subagent model policy.** Agent frontmatter `model-policy: strict` or the `task.agentModelPolicy` record (`strict` from any source wins) refuses a subagent spawn instead of substituting a model: selectors that do not resolve or match only approximately, models without working credentials, the `default` retry fallback chain, and unusable declared prewalk targets each fail the spawn with an error naming the agent and the fix, before any child session is created. Applies only to agents that declare their own `model`. See `packages/coding-agent/src/fork/model-policy.ts` and [docs/task-agent-discovery.md](docs/task-agent-discovery.md).
- **Bare sessions.** `omp --clean --model <id>:<effort>` expands to the existing isolation switches (`packages/coding-agent/src/fork/clean-launch.ts`); `--tools` replaces its default tool list.
- **Shareable usage.** `usage.anonymize` (off by default, hidden until configured) replaces provider, account, plan, limit and model names in `/usage` and the `omp usage` report. See `packages/coding-agent/src/fork/usage-anonymity.ts`.
- **eride holds its questions.** In an eride window `ask` forms, card decks, MCP elicitations and tool approvals go to eride, and the TUI draws one status line in their place; the thinking-cycle key answers here, and a request eride cannot take shows the usual dialog. See `packages/coding-agent/src/eride-ask.ts` and `ui/overlays/panels/eride-wait.tsx`; upstream files carry only the mount hooks (`ErideHold`, `shownAt`, `answerAskHere`).
- **Downstream build and release pipeline.** `scripts/build-downstream.ts`, `.github/workflows/downstream.yml`, archive hygiene checks, and this document.

Superseded by upstream in the 19.1.0 merge: the global-untagged retain batching fix — upstream's outbox groups requests by tag set natively. Do not re-port it. `/compact` on a focused subagent is likewise upstream since 19.4.x (`resolveSubagentCommand`); the fork's RPC plumbing was dropped in the 19.4.9 merge.

## Versions and supported platform

`downstream-version.txt` is the downstream release version: `<upstream-version>-egon.<revision>`, initially `18.16.0-egon.1`. Increment the downstream revision for each changed build; do not replace assets of a published version. When integrating a newer upstream, change the upstream part and restart at `egon.1`.

Releases contain `omp-macos-arm64.tar.gz` and `omp-linux-x64` plus one combined `SHA256SUMS`. The release is created by the Linux job alone; the macOS job attaches its archive and checksum afterwards (re-run that job if no macOS runner was available), so a release can briefly have Linux only. The macOS archive contains only `bin/omp` and `LICENSE`; its executable is ad-hoc signed, not Apple-notarized. Review the source and use macOS's explicit approval flow if Gatekeeper blocks a downloaded binary. The Linux x64 asset is the unsigned standalone executable from the same `downstream-version.txt` revision, smoke-tested (`--version`, `--help`, `--smoke-test`, checksum) in CI before publication; `mise github:egon-r/oh-my-pi` installs it as `omp` on Linux hosts.
On Linux x64 hosts the same script also performs a local source build: `bun scripts/build-downstream.ts` compiles the standalone `dist/omp-linux-x64` executable plus `dist/SHA256SUMS` for installing on the build host without waiting for a tagged release. Native addons are reused from the matching upstream `@oh-my-pi/pi-natives-linux-x64` npm package with the same integrity and version-stamp checks.

The compiled version string identifies this fork. Native code is reused from the matching published upstream npm native package, with package integrity verified during the build. This release path is suitable for TypeScript changes; changes to native Rust code require building and embedding a matching custom native addon before publishing.

Merge an upstream release tag (`git merge v<upstream-version>`), never `upstream/main`: commits after the tag can call native methods the published addon lacks, and the release stamp cannot tell (19.4.9-egon.1 merged upstream main after v19.4.9 and shipped without `Shell.onJobEvent`, so every `bash` call failed with `e.onJobEvent is not a function`). The build compares every function, class, and class member declared in `packages/natives/native/index.d.ts` with the names inside the addon and fails when any is absent.

## Install with mise

mise is the supported install channel. Pin the version in `~/.config/mise/config.toml` rather than passing the backend-qualified id with `@version` on the CLI — on mise 2026.8.0 that form mangles the release-tag lookup (it queries a literal `repo@version` tag and 404s):

```toml
[tools]
"github:egon-r/oh-my-pi[asset_pattern=omp-macos-arm64.tar.gz,bin_path=bin]" = "19.1.0-egon.1"
```

Then:

```sh
mise install
mise exec -- omp --version
```

On Linux x64 the same backend id works with the default asset matching (`omp-linux-x64`); macOS needs the `asset_pattern` shown above because the release also carries a Linux binary and checksums. Remove or deactivate any competing OMP tool declaration (for example an upstream `oh-my-pi` alias) first — installation alone does not change which binary `omp` resolves to. Pin an exact version, especially for a freshly published release: mise's release-age filter can exclude new releases from `latest`, and `latest` has also been observed resolving to an older `-egon.` revision. To upgrade, change the pinned version and rerun `mise install`. `mise where github:egon-r/oh-my-pi` locates the installation.

## Homebrew (paused)

Homebrew releases are paused as of `19.1.0-egon.1`; the `egon-r/tap/omp-egon` formula is frozen at the `18.16.0-egon.x` builds and is not updated for newer releases. mise (above) is the supported channel.

```sh
brew install egon-r/tap/omp-egon
```

The formula installs the same `omp` executable, so it conflicts with the upstream Homebrew formula. Choose one manager and check `command -v omp` before switching. A mise-managed binary can still precede Homebrew on PATH. Neither release installation nor switching package managers changes authentication or enables the experimental local judge.

## Build, check, and publish

The Bun version in `.bun-version` (upstream's CI pin) is required on every host; macOS release builds additionally need the command-line developer tools (`codesign`, `tar`):

```sh
bun install --frozen-lockfile --ignore-scripts
bun scripts/build-downstream.ts
bun test packages/coding-agent/test/judgment-chain.test.ts scripts/native-surface.test.ts
bun run --cwd packages/coding-agent check:types
```

The build reuses the existing standalone compiler and native loader, generates the required embedded assets, signs the executable, and creates the release archive/checksum. The validated native addon remains as an ignored dependency for source checks; generated assets are restored and temporary staging is removed.

Publish only the clean CI build, not a workstation rebuild: Bun can embed build-host paths. Before uploading, CI runs `scripts/check-downstream-archive.py` (Python 3), enforces the two-file archive allowlist, rejects symlinks and owner/xattr leakage, and scans raw executable bytes for workstation paths and common credential formats. Upstream's synthetic `/Users/dev/` fixtures, hosted-runner paths, and the `/home/linuxbrew/` system prefix bundled by upstream's Ghidra probing are allowed. This is a guardrail, not an exhaustive scan of compressed executable payloads; review source and embedded docs before publishing. No home directory, credentials, sessions, databases, profiles, model weights, or dependency caches are staged.

After updating `downstream-version.txt` and the changelog, commit the change and push the matching tag:

```sh
git push origin main
git tag v18.16.0-egon.1
git push origin v18.16.0-egon.1
```

`.github/workflows/downstream.yml` builds and smoke-tests on main pushes, pull requests, and manual dispatch. Matching `v*-egon.*` tags publish the verified binary and checksum as a GitHub Release. A mismatched tag/version fails before building. Release publishing uses only GitHub's short-lived repository token; it does not need npm, cloud-storage, signing-account, or cross-repository credentials.

Standard hosted macOS and Ubuntu runners are free while this repository is public. The build job explicitly refuses private repositories rather than silently consuming private-repository minutes. Only tagged builds upload temporary Actions artifacts, retained for one day to limit storage use; tagged release assets remain available. Main/PR builds upload no artifacts. No paid/self-hosted runner is required.

The inherited `CI`, `OMP Nix`, and `Warm bun store cache` workflows are disabled in this repository's Actions settings. Keep them disabled: they belong to upstream's larger infrastructure and publishing setup. The dedicated `Egon OMP` workflow is the maintained downstream path.

The Homebrew tap is paused: do not update `Formula/omp-egon.rb` in [egon-r/homebrew-tap](https://github.com/egon-r/homebrew-tap) for new releases. If Homebrew support is resumed later, change the version and release URL, and copy the **published archive's** SHA-256 from `SHA256SUMS` — never a checksum from a separate local rebuild; compiled archives may differ. The tap needs no GitHub credentials for public downloads.

## Maintenance and local judge

Keep `origin` pointed at `egon-r/oh-my-pi` and `upstream` at `can1357/oh-my-pi`. Fetch and merge upstream deliberately, resolve changes, run the downstream checks, then publish a new downstream version. Do not run upstream's `scripts/release.ts` or publish these package versions to npm.

The local-judge fix and benchmark are documented in [docs/local-models.md](docs/local-models.md). Qwen3 1.7B remains opt-in: fixing batch formatting did not establish reliable semantic judgment quality. Global model-role defaults are not changed by these releases.
