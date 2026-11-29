# Obsolete / one-off scripts

Archived from `scripts/` on 2026-11-29. None of these files is referenced by
`package.json` scripts, CI workflows, other scripts, tests, or docs (verified by
full-text search). They are kept for historical reference only — **not part of
the build, test, or release pipeline**.

| Script | What it was for |
|---|---|
| `cdp-preview-real.cjs` | One-off CDP probe against a live renderer; hardcodes a local path. |
| `electron-nav-check.cjs` | Manual Electron navigation check (`npx electron …`). |
| `measure-asar-prune.mjs` | Measure asar pruning impact. |
| `measure-composition.mjs` | Measure package composition (pinpoints a historical release). |
| `measure-pkgs.mjs` | Measure dependency package sizes. |
| `measure-release.mjs` | Measure release-directory sizes. |
| `probe-slim-e2e.mjs` | End-to-end slim-asar module/worker probe. |
| `probe-worker-boot.mjs` | One-off worker boot probe against a hardcoded temp dir. |
| `repro-switch-provider.mjs` | Repro for the provider-switch worker crash. |
| `test-worker-gate.mjs` | Gate test for the early-init RPC race. |
| `verify-differential.mjs` | Offline estimate of a historical differential update. |
| `verify-slim-asar.mjs` | Verify slim-asar contents. |

Relative paths in `probe-slim-e2e.mjs`, `repro-switch-provider.mjs`,
`test-worker-gate.mjs`, and `verify-differential.mjs` were adjusted for the
extra directory level. If a script is revived, move it back to `scripts/` and
revert that one-level path change.
