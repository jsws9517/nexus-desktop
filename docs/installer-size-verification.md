# Installer Size Verification & Packaging Slim-Down — 100 MB Target

Created: 2026-12-09 (v0.4.5-beta.1, verification-only baseline) ·
Updated: 2026-12-13 (v0.4.6-beta.2, **implemented and verified** on `feat/deps-audit-cleanup`) ·
Platforms: win / linux / mac

## 0. Executive Summary

| Item | Status |
|---|---|
| Bundled `playwright` + `playwright-core` (~15.6 MB in asar) | **0 runtime imports repo-wide** — verified, **excluded from the asar** (`!node_modules/playwright*/**`) |
| better-sqlite3 non-target-platform prebuilds (10.5 MB unpacked in a Win build) | Runtime resolves only `${platform}-${arch}` — **trimmed per platform** via platform-level `build.files` |
| Vega / KaTeX npm packages in prod dependencies | Runtime uses **vendored static bundles only** (`window.vegaEmbed`, `window.katex` via `scripts/copy-assets.mjs`) — **moved to devDependencies**, no longer packaged |
| `axios` / `proxy-addr` direct dependencies | **Zero direct references** in the desktop repo — **removed** (both still ship as transitive deps of nexus-coder: lark-sdk → axios, MCP sdk → express → proxy-addr; capability-neutral) |
| Desktop-reachable capabilities affected? | **None.** Office/browser automation native install lives on the CLI/core side; pdf-qa is a separate desktop-side mechanism; desktop's Settings → Native Packages panel (added in 0.4.6-beta.x) covers the one-click path in-app |
| Win installer, measured | 105.8 MB (v0.4.5-beta.1) → **101.1 MB (v0.4.6-beta.2)** — under the 100-MB-class target |

**Note on the target:** since differential (blockmap) updates shipped in the updater, compressed size is no longer a hard constraint; the slim-down above was pursued as dead-weight / architecture hygiene (audit of redundant dependencies and over-engineering), not as a size quota.

## 1. Size Composition

### Baseline — `release/win-unpacked`, v0.4.5-beta.1 (pre-slim)

Uncompressed 392.2 MB → **105.8 MB** after NSIS `compression: maximum` (~73% ratio — no headroom left on the NSIS side, so content had to shrink).

| Component | Raw | Notes |
|---|---|---|
| Electron runtime | ~315 MB | nexus.exe 228.4 · dxcompiler 24.4 · LICENSES.chromium.html 19.4 · icudtl.dat 10.4 · libGLESv2 7.7 · resources.pak 6.9 · vk_swiftshader 5.3 · d3dcompiler 4.5 · ffmpeg 2.9 · locales (zh-CN/en-US only) 1.1 · … |
| `resources/app.asar` | 64.5 MB | node_modules is 72.1 MB raw (59.7 MB inside asar; .node binaries unpacked), `dist/` only 3.1 MB |
| `resources/app.asar.unpacked` | 12.5 MB | better-sqlite3 prebuilds for **all 6 platforms** (~2 MB each) |

Largest node_modules entries inside the asar (raw bytes, v0.4.5-beta.1): better-sqlite3 12.4 (incl. 6-platform .node) · **playwright-core 11.3 + playwright 4.3 (15.6)** · @larksuiteoapi 6.0 · vega family ~15 · nexus-coder 4.5 · openai 1.6 · zod 1.3 · nodemailer 1.3 · @anthropic-ai 1.3 …

### Post-slim — v0.4.6-beta.2 (current, verified)

| Artifact | Before | After | Delta |
|---|---|---|---|
| `app.asar` | 64.5 MB (8683 entries) | **48.4 MB (7417 entries)** | −16 MB / −1266 entries |
| `app.asar.unpacked` | 12.5 MB (6 prebuilds) | **1.98 MB (win32-x64 only)** | −10.5 MB |
| Win installer (NSIS, max) | 105.8 MB | **101.1 MB** | −4.7 MB (compression absorbs most of the raw delta) |

Verified asar contents: 0 entries for vega / vega-embed / vega-lite / katex / playwright / playwright-core; `nexus-coder/dist/examples/services/*` present (see §7); axios (95 files) and proxy-addr (2 files) still present **as transitive deps** — expected and harmless.

## 2. Playwright Evidence Chain (all three platforms)

**Scope**: full-text grep for `playwright` (case variants) across the desktop repo (`src/`, `dist/`, `static/`, `scripts/`, `test/`, `poc/`, `.github/`, `docs/`, `config/`) plus the entire core `node_modules/nexus-coder/dist`.

| Location | Hits | Nature |
|---|---|---|
| Desktop `src/`, `dist/`, `static/`, `scripts/`, `test/`, `poc/` | **0** | No import/require anywhere |
| `nexus-coder/dist/src/config/native.js:309-318,660,674,710` | 9 strings | **Not runtime references**: the `puppeteer` native-package installer — `nativeNpmServer('puppeteer', { '@playwright/mcp': '0.0.78' }, 'node_modules/@playwright/mcp/cli.js', ['--headless'])`. At install time npm installs into `~/.nexus/native/puppeteer/`; the @playwright/mcp runtime carries its own dependency tree — zero coupling to the packaged `playwright` |
| `nexus-coder/dist/src/jobs/route-heuristics.js:32` | 1 | `'\bplaywright\s+(test|show-report)\b'` — routing regex matching user-typed shell commands, not an import |
| `npm ls playwright playwright-core` | single chain | `nexus-coder → playwright → playwright-core`; no other package depends on playwright-core |

**Conclusion**: the bundled `playwright` + `playwright-core` (~15.6 MB) is a legacy dependency declared in nexus-coder's package.json that no code path imports. Excluding `!node_modules/playwright/**` + `!node_modules/playwright-core/**` from `build.files` is safe on all three platforms. (Upstream follow-up, nexus-coder repo: demote `playwright` to `optionalDependencies` or remove it — the desktop-side exclusion works without any upstream change.)

## 3. Desktop / CLI Decoupling and Native-Package Install Entry Points

Desktop and CLI are decoupled artifacts (`docs/core-desktop-decoupling.md`: desktop NSIS + core overlay tarball; CLI distributed separately). Ownership of native-package install entry points:

| Capability | Install entry | Side | Coupling to bundled playwright |
|---|---|---|---|
| Office read/write (`docx.write` / `pptx.write` / `pdf.write` / `office.read` / `docx.read`) | CLI: `nexus config tools native install office-write`; core config web UI "Native Packages" panel (`config/web.js`, `id:'native'`); **desktop: Settings → Native Packages one-click panel** (`src/main/native-packages.ts`, added 0.4.6-beta.x) | core | None (docx/pptxgenjs/pdfkit; verified at `~/.nexus/native/extractors/office-write/`) |
| Browser automation ("puppeteer" native package) | CLI-side; installs into `~/.nexus/native/puppeteer/` and runs @playwright/mcp's own deps | core | None (self-installed under user home) |
| PDF QA (`pdf-qa`) | **Desktop-only**: `nexus:installPdfQa` IPC (`src/main/pdf-qa.ts`, offline-first — copies the vendored `dist/static/pdfjs/` subset, works without npm) | desktop | None (pdfjs-dist already excluded from build.files) |

*Earlier gap, now closed*: tool hint text ("Settings → Native Packages → office-write (one-click)") pointed at a panel that did not exist in the desktop UI for desktop-only users (dead pointer; pdf-qa had a main-side mechanism but zero renderer call sites). 0.4.6-beta.x added the generic in-app native-package surface (`src/main/native-packages.ts`: CATALOG packages delegate to the core's `NativeManager.installFromCatalog`, pdf-qa keeps its offline installer), making the hints truthful.

## 4. better-sqlite3 Prebuild Per-Platform Trimming — Evidence

`node_modules/better-sqlite3/lib/binding.js:41-50`: `getPrebuildPath()` resolves only `prebuilds/${platform}-${arch}.node` (musl detection on the linux branch only); .node files of any other platform are unreachable on every runtime path. `scripts/after-pack.mjs` byte-swaps the target-platform slot in place with the Electron-ABI build, relying on the asar header's `unpacked=true` mapping for that entry — the mechanism is unaffected as long as the **target platform's** placeholder .node is kept.

## 5. Implementation (committed on `feat/deps-audit-cleanup`, merged to main 2026-12-13)

### 5.1 Dependency layer (`package.json`)

- `vega`, `vega-embed`, `vega-lite`, `katex` → **devDependencies** (build-time vendoring only; runtime is served by the `static/` bundles)
- `axios`, `proxy-addr` → **removed** from dependencies (zero direct references; still present as transitive deps — see §1 post-slim table)
- `better-sqlite3`, `electron-updater`, `exceljs`, `jszip`, `nexus-coder`, `tar` → kept (all have real runtime use sites: `src/tools/sqlite.ts`, `src/session-db.ts`, `src/main/updater.ts`, `src/main/preview-docs.ts`, `src/core-overlay/manager.ts`, base-copy + overlay channel)

### 5.2 `build.files`

```jsonc
// top-level files (appended)
"!node_modules/playwright/**",
"!node_modules/playwright-core/**",

// platform sections (merged with the top-level files array)
"win":   { "files": ["!node_modules/better-sqlite3/prebuilds/{darwin-arm64,linux-arm64,linux-x64,linuxmusl-arm64,linuxmusl-x64}.node"] },   // keeps win32-x64
"linux": { "files": ["!node_modules/better-sqlite3/prebuilds/{darwin-arm64,win32-x64,linux-arm64,linuxmusl-arm64}.node"] },             // keeps linux-x64 + linuxmusl-x64
"mac":   { "files": ["!node_modules/better-sqlite3/prebuilds/{win32-x64,linux-x64,linuxmusl-x64,linux-arm64,linuxmusl-arm64}.node"] }   // keeps darwin-arm64
```

### 5.3 Measured results (Win, v0.4.6-beta.2)

- asar: 64.5 MB / 8683 entries → **48.4 MB / 7417 entries**
- unpacked: 12.5 MB / 6 prebuilds → **1.98 MB / 1 prebuild**
- installer: 105.8 MB → **101.1 MB**
- linux/mac artifacts: same mechanism; validated by the `linux-package-test` / `mac-package-test` CI workflows

### 5.4 Explicitly NOT changed (audit conclusion)

- `nexus-coder` base copy stays bundled in the asar (first-launch + offline fallback for the overlay channel; differential updates already make updates cheap, so thin-client-izing the core was judged not worth the cost)
- `LICENSES.chromium.html` (licensing obligation), `dxcompiler.dll` / `vk_swiftshader.dll` (GPU fallback surface), NSIS dual-language installer (~harmless)
- Optional further items from the original baseline analysis: deleting `dxcompiler.dll` (~−5 MB, D3D12-ANGLE-only, mid/low risk) and `vk_swiftshader` + `vulkan-1` (~−1.5 MB, loses software-rendering fallback) remain **available but not recommended**.

## 6. Regression: `nexus-coder` sample files dropped from the desktop asar

Separate from the size work, the same `build.files` mechanism produced a silent-content regression worth documenting here because the guard now lives next to it:

- **4306b7c** (2026-10-29, v0.3.0) added generic example-directory negation globs to `build.files` to slim the asar under Gitee's 100 MiB attachment limit. Harmless until core started shipping sample files.
- The service-launcher samples (`dist/examples/services/launcher-example.{sh,bat}`, `docker-example.md`) first shipped with **nexus-coder 1.2.10-1**; desktop first pinned it in **f4cd55c (2026-12-04)** — so every desktop build from **0.4.5-beta.1 (2026-12-04)** onward silently dropped the samples while the CLI's npm package kept them. Core's `services/samples.js` reads the files from disk at runtime, so the config-web wizard / `nexus services sample` / vision install wizard reported "sample file missing" in the desktop app only.
- **Fix**: whitelist `node_modules/nexus-coder/dist/examples/**/*` appended **after** all negations (electron-builder's fileMatcher applies the last matching pattern).
- **Guard**: `test/packaging-samples.test.mjs` — five checks (whitelist presence & match, ordering vs. any sample-swallowing negation, on-disk source of truth, core's `readServiceSample()` runtime contract, and — when a local build exists — direct `app.asar` content verification via `@electron/asar`). Mutation-verified: removing the whitelist turns the suite red with actionable messages.

## 7. Re-verification Commands (anyone can re-run)

```powershell
# 1) Dependency-chain uniqueness (transitive-only survivors are expected)
npm ls axios proxy-addr
# 2) Playwright references inside core dist (expect: native.js + route-heuristics.js strings only)
Get-ChildItem node_modules\nexus-coder\dist -Recurse -File | Select-String -Pattern "playwright" -List
# 3) Desktop-side import scan (expect 0 hits)
#    grep -rE "require\(['\"]playwright|from ['\"]playwright" src/ dist/ static/ scripts/ test/ poc/
# 4) Post-build asar content audit
npx asar list release\win-unpacked\resources\app.asar | Select-String -Pattern "playwright|vega|katex"          # expect: empty
npx asar extract release\win-unpacked\resources\app.asar $env:TEMP\asar-check
Get-ChildItem "$env:TEMP\asar-check\node_modules\nexus-coder\dist\examples\services"                             # expect: 3 sample files
# 5) Unpacked prebuilds (a win build keeps exactly one)
Get-ChildItem release\win-unpacked\resources\app.asar.unpacked\node_modules\better-sqlite3\prebuilds
# 6) Sizes
Get-Item release\nexus-Setup-*.exe | Select-Object Name, @{N='MB';E={[math]::Round($_.Length/1MB,1)}}
# 7) Guard tests (fast; the asar-artifact check skips itself when no local build exists)
node --test test/packaging-samples.test.mjs
```

## 8. Verification Snapshot (2026-12-13, v0.4.6-beta.2)

- Targeted unit subset (doc-extract, core-download, preview-docs, session-db, native-packages, markdown, tool-relevance): **155/155**
- `test/packaging-samples.test.mjs`: **5/5**
- Packaging: `npm run dist:win` → installer 101.1 MB; asar/unpacked figures as in §1 post-slim table
- Full regression gate (single pass, 1352 tests):
  - Run 1 (pre-gate): 1342 pass / 1 fail / 9 skipped. The lone failure was **pre-existing on main**, not caused by this branch: `d0ceb16` (this morning's AUDIT-② permissions commit on main) re-anchored the auto fast-path regex in `service.ts` to the new `[mode=auto]` wire prefix but left the `permission-bridge-modes` stray-caller fixture in the old question format — the stale test opened a pending card and auto-denied at the 10-minute timeout (`'n' !== 'y'`, 600 s test duration). Both files are byte-identical on main and feat (`git diff main..feat` empty for them), proving the feat diff is unrelated.
  - Fix: `ca46c06` syncs the fixture to the new wire format → that file 8/8 in 6 s.
  - Run 2 (post-fix gate): **1343 pass / 0 fail / 9 skipped — green, merge approved.** (The 9 skips are the usual platform-conditional ones.)
