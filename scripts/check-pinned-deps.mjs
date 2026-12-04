/**
 * Guard the build toolchain against silent version drift.
 *
 * Incident (v0.4.5-beta.1): a core bump commit also downgraded
 * `electron-builder` from ^26.15.3 to ^25.1.0. electron-builder 25.x does not
 * know `build.linux.syncDesktopName`, so the release workflow's "Build
 * installer" step died at config validation and v0.4.5-beta.1 never shipped.
 * The same regression had already been fixed twice (70bed49, 68ab31e) because
 * `npm audit fix --force` / plain `npm install <pkg>` can rewrite ranges.
 *
 * This check runs via `prepare` (local `npm install` / `npm ci` / `npm pack`)
 * and in CI before `npm ci`, so a drifted pin fails fast instead of failing
 * the installer build minutes later. `prepare` is used instead of
 * `preinstall` so global installs of the packed tarball (which ships only
 * `dist/` + `package.json`) do not try to execute a missing script.
 *
 * `nexus-coder` is pinned exactly by scripts/set-core-version.mjs (CI): only
 * require that it stays exact, not that it matches a fixed value.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

/** Build-critical dependencies: exact value we validated, never a range. */
const EXACT_PINS = {
  'better-sqlite3': '13.0.3',
  electron: '43.8.3',
  'electron-builder': '26.15.3',
  'node-gyp': '12.4.0',
  tar: '8.1.2',
  typescript: '6.0.3',
};

const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

const errors = [];
for (const [name, expected] of Object.entries(EXACT_PINS)) {
  const actual = pkg.devDependencies?.[name] ?? pkg.dependencies?.[name];
  if (actual === undefined) {
    errors.push(`${name}: missing from package.json`);
  } else if (actual !== expected) {
    errors.push(`${name}: expected exact "${expected}", found "${actual}"`);
  }
}

// Release-pinned core: value may move, but the spec must stay exact.
const core = pkg.dependencies?.['nexus-coder'];
if (typeof core !== 'string' || !EXACT_VERSION.test(core)) {
  errors.push(`nexus-coder: must be an exact version, found "${core}"`);
}

if (errors.length > 0) {
  console.error('[check-pinned-deps] build toolchain drift detected:');
  for (const line of errors) console.error(`  - ${line}`);
  console.error('');
  console.error('Fix package.json, then run `npm install` to sync package-lock.json.');
  console.error('Never use `npm audit fix --force` here: it silently rewrites build deps.');
  process.exit(1);
}

console.log('[check-pinned-deps] build toolchain pins OK');
