# egon-r OMP distribution

This is an independently maintained fork of [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi). Compatibility with upstream is not guaranteed. Use this repository's releases and package-manager commands, not upstream's installer or updater.

[DOWNSTREAM_CHANGELOG.md](DOWNSTREAM_CHANGELOG.md) lists what the fork changes on top of upstream. This document covers versions, installation, building, publishing and maintenance.

## Versions and supported platform

`downstream-version.txt` is the downstream release version: `<upstream-version>-egon.<revision>`, initially `18.16.0-egon.1`. Increment the downstream revision for each changed build; do not replace assets of a published version. When integrating a newer upstream, change the upstream part and restart at `egon.1`.

Releases contain `omp-macos-arm64.tar.gz` and `omp-linux-x64` plus one combined `SHA256SUMS`. The release is created by the Linux job alone; the macOS job attaches its archive and checksum afterwards (re-run that job if no macOS runner was available), so a release can briefly have Linux only. The macOS archive contains only `bin/omp` and `LICENSE`; its executable is ad-hoc signed, not Apple-notarized. Review the source and use macOS's explicit approval flow if Gatekeeper blocks a downloaded binary. The Linux x64 asset is the unsigned standalone executable from the same `downstream-version.txt` revision, smoke-tested (`--version`, `--help`, `--smoke-test`, checksum) in CI before publication; `mise github:egon-r/oh-my-pi` installs it as `omp` on Linux hosts.
On Linux x64 hosts the same script also performs a local source build: `bun scripts/build-downstream.ts` compiles the standalone `dist/omp-linux-x64` executable plus `dist/SHA256SUMS` for installing on the build host without waiting for a tagged release. It embeds the addon found in `packages/natives/native`; without one it builds it from this tree with the Rust toolchain (`bun run build:native`, host glibc, for local use only). Delete the addon after pulling Rust changes.

The compiled version string identifies this fork. Native code is built from this repository's Rust source, so a release can carry native changes. CI builds the addon with the Bazel targets upstream ships (`//:natives-linux-x64`, `//:natives-darwin-arm64`: x86-64-v2 on x64, the same glibc and macOS floors), both on Linux, through `.github/actions/native-addon`. The addon is cached by its native sources, and the Bazel and cargo caches shorten rebuilds after a change.

Merge an upstream release tag (`git merge v<upstream-version>`), never `upstream/main`: the version stamp and compiled version must name a release the tree matches. The build compares every function, class, and class member declared in `packages/natives/native/index.d.ts` with the names inside the addon and fails when any is absent; fields and behaviour are covered by the `commit()` smoke test (`scripts/smoke-commit.ts <binary>`), which both CI builds run on the built binary.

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

The build reuses the existing standalone compiler and native loader, generates the required embedded assets, signs the executable, and creates the release archive/checksum. The native addon remains as an ignored dependency for source checks; generated assets are restored and temporary staging is removed.

Publish only the clean CI build, not a workstation rebuild: Bun can embed build-host paths. Before uploading, CI runs `scripts/check-downstream-archive.py` (Python 3), enforces the two-file archive allowlist, rejects symlinks and owner/xattr leakage, and scans raw executable bytes for workstation paths and common credential formats. Upstream's synthetic `/Users/dev/` fixtures, hosted-runner paths, and the `/home/linuxbrew/` system prefix bundled by upstream's Ghidra probing are allowed. This is a guardrail, not an exhaustive scan of compressed executable payloads; review source and embedded docs before publishing. No home directory, credentials, sessions, databases, profiles, model weights, or dependency caches are staged.

After updating `downstream-version.txt` and the changelog, commit the change and push the matching tag:

```sh
git push origin main
git tag v<version>
git push origin v<version>
```

`.github/workflows/downstream.yml` builds and smoke-tests on main pushes, pull requests, and manual dispatch. Matching `v*-egon.*` tags publish the verified binary and checksum as a GitHub Release. A mismatched tag/version fails before building. Release publishing uses only GitHub's short-lived repository token; it does not need npm, cloud-storage, signing-account, or cross-repository credentials.

Standard hosted macOS and Ubuntu runners are free while this repository is public. The build job explicitly refuses private repositories rather than silently consuming private-repository minutes. Temporary Actions artifacts are retained for one day to limit storage use: every build passes the darwin addon to the macOS job, and only tagged builds upload binaries; tagged release assets remain available. No paid/self-hosted runner is required.

The inherited `CI`, `OMP Nix`, and `Warm bun store cache` workflows are disabled in this repository's Actions settings. Keep them disabled: they belong to upstream's larger infrastructure and publishing setup. The dedicated `Egon OMP` workflow is the maintained downstream path.

The Homebrew tap is paused: do not update `Formula/omp-egon.rb` in [egon-r/homebrew-tap](https://github.com/egon-r/homebrew-tap) for new releases. If Homebrew support is resumed later, change the version and release URL, and copy the **published archive's** SHA-256 from `SHA256SUMS` — never a checksum from a separate local rebuild; compiled archives may differ. The tap needs no GitHub credentials for public downloads.

## Maintenance and local judge

Record every behavioral change the fork adds or drops in [DOWNSTREAM_CHANGELOG.md](DOWNSTREAM_CHANGELOG.md).

Keep `origin` pointed at `egon-r/oh-my-pi` and `upstream` at `can1357/oh-my-pi`. Fetch and merge upstream deliberately, resolve changes, run the downstream checks, then publish a new downstream version. Do not run upstream's `scripts/release.ts` or publish these package versions to npm.

The local-judge fix and benchmark are documented in [docs/local-models.md](docs/local-models.md). Qwen3 1.7B remains opt-in: fixing batch formatting did not establish reliable semantic judgment quality. Global model-role defaults are not changed by these releases.
