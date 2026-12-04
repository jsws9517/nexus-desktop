# NEXUS.md — Nexus Desktop Project Constitution

> This file is the **project constitution** for Nexus Desktop. It is loaded by
> the agent at every model step under the `[Project Constitution]` marker and
> MUST be treated as the highest-priority project instruction source (see
> `docs/dsh-plugin-adoption-plan.md` §3).
>
> Filename: `.nexus/rules/NEXUS.md` — the primary constitution file, under the
> single project `.nexus/` folder (rules, skills, temp). User-level session
> memory lives in the global `~/.nexus/`, never in a project folder. The generic
> fallbacks (`AGENTS.md`, `.clinerules`, legacy `.agents/`) apply only when this
> file is absent.

## 1. Project Identity

- **Product name**: Nexus Desktop ("nexus") — a desktop agent IDE.
- **Identity rule**: the project is named **Nexus**. When adopting patterns from
  other projects or ecosystems, **adapt, do not copy** — rename/label borrowed
  artifacts with Nexus's own identity (already applied to the constitution file,
  module names, and UI surfaces).

## 2. Architecture Laws

1. **Renderer is vanilla DOM + TypeScript, no bundler.** `src/renderer/` is
   compiled by `tsc` to `dist/renderer/` and loaded directly as ES modules from
   `static/index.html`. Do NOT introduce a build-tool dependency (webpack/vite)
   in the renderer.
2. **Main process owns all I/O.** The renderer talks to the agent exclusively
   over the preload IPC bridge (`nexus:*` channels). Never call Node APIs from
   the renderer.
3. **Unattended-safe by default.** Built-in tools must NOT raise interactive
   approval gates **inside tool execution**. Security-sensitive operations are
   gated through the existing path-authorizer / permission system. User
   confirmation therefore comes from the conversation level (an explicit user
   message or a permission-system grant / auto-approve rule), never from a
   discretionary in-tool prompt — this is what "explicit user request" means
   downstream (see §3 Git discipline).
4. **Every model step carries the project constitution** under the
   `[Project Constitution]` marker; sub-agents inherit it from the Orchestrator.
5. **Security boundary**: constitution text is *system-level instruction input*;
   it is only honoured inside an authorized project root (worker cwd or
   path-authorizer grant), never for arbitrary directories.

## 3. Conventions

- **Tests**: `node --test` with `test/*.test.mjs` (vanilla, no framework).
  New feature code ships with unit tests in the same commit. Trivial changes
  (typo/doc/config edits, refactors with no behavior change) may omit tests.
- **No silent context bloat**: constitution files > 32 KB are refused; tool
  results are size-capped.
- **Borrowed patterns carry attribution** back to
  `docs/dsh-plugin-adoption-plan.md` and keep the license reference (§9.1).
- **Build toolchain pins (hard rule)**: `electron-builder`, `electron`,
  `typescript`, `tar`, `better-sqlite3` and `node-gyp` are kept as **exact
  versions** in `package.json` (no `^`/`~`); `nexus-coder` is release-pinned
  and must also stay exact. `scripts/check-pinned-deps.mjs` enforces this on
  `prepare` (local `npm install`/`npm ci`), `prestart`/`prebuild`, and in CI.
  - Use `npm ci` to install; never `npm install`/`npm update` to "refresh".
  - Never run `npm audit fix --force` in this repo. npm's `fixAvailable` for
    electron-builder is **25.1.0 (a semver-major downgrade)**, which breaks the
    build; the remaining advisories are dev-only build tooling, not shipped
    runtime code.
  - Incident to never repeat: `electron-builder` ^25.x lacks
    `linux.syncDesktopName`, so the Release workflow's "Build installer" step
    fails config validation. v0.4.5-beta.1 shipped ^25.1.0 and never released;
    the supported version is 26.15.3 (fixed twice before in 70bed49/68ab31e).
- **Git discipline**: one coherent feature per commit; never auto-push without
  explicit user request (satisfied only by a conversation-level instruction or
  permission grant, per law §2.3); temp/scratch files go under `.nexus/trash/`,
  never into git.
- **Storage & retention discipline** (kept in sync with `src/shared/logger.ts`,
  `src/shared/bounded.ts`, `src/slash-log.ts`):
  - User-level memory/logs land **only** in the global `~/.nexus/`; a project
    `.nexus/` holds just rules, skills, and trash — never nested memory copies.
  - Runtime logs: per-day per-level files; a single file past 5 MB rolls over
    (≤ 3 shards) and logs older than 30 days are pruned.
  - Slash logs: retained 90 days, then pruned.
  - Secrets (API keys, Bearer tokens, authorization headers) are redacted
    before any log line hits disk.
  - Token-estimate caches are bounded (≤ 200 entries); in-memory caches must
    never grow without an eviction cap.

## 4. File, Git & Naming Discipline

> The same four disciplines are shipped as the user-level default
> (`~/.nexus/rules/GLOBAL.md`, injected under `[Global Rules]` for EVERY
> session). This section is the project-level layer and may tighten them.

1. **File management**
   - Before creating a file, search for an existing one that already does the
     job (grep/glob); never duplicate a module that exists — extend it instead.
   - One responsibility per file. Place new files in the idiomatic location
     (`src/`, `docs/`, `scripts/`, `test/`) — never loose in the repo root.
   - Prefer editing existing files over creating near-duplicates (`old/`,
     `new/`, `_backup` variants are forbidden).
2. **Git discipline**
   - One coherent feature per commit; ship its unit tests in the same commit.
   - Messages: Conventional Commits `<type>(<scope>): <summary>` (feat|fix|chore|
     docs|refactor|test|perf|build|ci). No bare version-number commits — a
     release is `chore: release x.y.z`.
   - Never leave a task with a dirty working tree; never auto-push (law §2.3).
3. **Temporary file recycling**
   - All scratch/temp/draft files go under `.nexus/trash/` (date-prefixed),
     never the repo root; delete the artifacts you created before finishing.
   - `.nexus/trash/` is git-ignored and never committed.
4. **File naming conventions**
   - Unit tests: `test/*.test.mjs` (never `*.test.mjs` under `scripts/`).
     One-off/dev scripts: `scripts/*.mjs`.
   - `.mjs` by default; `.cjs` only when CommonJS is genuinely required.
   - Forbidden suffixes in tracked paths: `final`, `verify`, `tmp`, `temp`,
     `new`, `old`, `copy`, `backup`, `bak`, `_v2`; no timestamp-named scratch.

## 5. Data-file safety: compression, verification & cleanup (hard rules)

> These rules come from a real incident: CSVs were compressed to `.gz`, the
> job reported success and "all OK", and healthy files were deleted — because
> ad-hoc one-off scripts trusted existence/size, read only a prefix, and used
> broad wildcards. They apply to ANY agent-generated file-processing code, not
> just a particular helper.

1. **Never trust existence, size, or a status line as proof of success.** A
   `.gz` is valid only after a **full-stream** read reaches EOF and validates
   the CRC32 + ISIZE trailer. Reading the first 8 KB (or any prefix) proves only
   that the header is readable and is NOT an integrity check — truncated
   streams pass a prefix read but fail at end of stream.
2. **Never delete a source file until its own archive has passed full
   verification.** Compress to a temp file, verify it (CRC/EOF + uncompressed
   byte count equals the source), then publish atomically; only after that may
   the source be removed. An "archive already exists" skip must still verify
   the archive before deleting its source.
3. **Never delete by broad wildcard or substring filter.** Cleanup targets
   must be explicit, enumerated paths inside an explicit base directory,
   confined to the exact verified-corrupt files. ZIP and other unrelated types
   are never in scope. Destructive operations default to dry-run and require an
   explicit, user-level confirmation.

Violating any of these is a correctness/data-loss bug, not a style issue. When
in doubt, fully verify before any destructive follow-up.