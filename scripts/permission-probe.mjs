/**
 * permission-probe.mjs — 四段权限模式围栏收紧测试的临时 override 脚本。
 *
 * 风格对齐 smoke-test.mjs：import dist/ 下的核心模块做断言，不落 UI。
 * 基于现有 mode 权限做"测试期临时 fence"，不改核心行为契约：
 *
 *   node scripts/permission-probe.mjs            # 用法 + 默认 profile 行为断言
 *   node scripts/permission-probe.mjs --check    # 收紧 profile 行为断言（不落盘）
 *   node scripts/permission-probe.mjs --fence     # 备份 config + 注入收紧 profile + 建四段 out 子目录，验证后还原
 *   node scripts/permission-probe.mjs --restore   # 仅还原（之前 --fence 的备份）
 *
 * 收紧是"临时 fence"：只在该次测试窗口内生效（config.json 被临时改写 + 还原），
 * 核心代码的围栏默认值不变。四段用独立 out/<mode>/ 子目录治 rm -rf 跨段互删。
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(__dirname, '..');
const CONFIG_PATH = join(process.env.USERPROFILE || os.homedir(), '.nexus', 'config.json');
const BACKUP_PATH = CONFIG_PATH + '.nexus-probe-backup.json';
const OUT_ROOT = join(projectRoot, 'out');
const MODES = ['basic', 'prompt', 'auto', 'unattended'];

// ── 核心模块（dist 已编译） ─────────────────────────────────────────────
const { evaluateToolCall } = await import(
  pathToFileURL(join(projectRoot, 'node_modules', 'nexus-coder', 'dist', 'src', 'security', 'permission-rules.js')).href
);
const { BASIC_PERMISSION_PROFILE } = await import(
  pathToFileURL(join(projectRoot, 'node_modules', 'nexus-coder', 'dist', 'src', 'config', 'types.js')).href
);

// ── expect 断言（同 smoke-test.mjs） ───────────────────────────────────
let ok = true;
async function expect(cond, label, detail) {
  if (!cond) { ok = false; console.log(`FAIL: ${label}${detail ? ` — ${detail}` : ''}`); }
  else console.log(`PASS: ${label}`);
}

// ── 收紧 profile：在 BASIC_PERMISSION_PROFILE 默认基础上，只收紧"敏感资源" ──
// 引擎语义（permission-rules.ts:277-313）：evaluateOne 遍历全部匹配规则，
// "最后声明的匹配项"覆盖先声明者；evaluateRules 多资源时"任意 deny 命中 → 整体 deny"。
// 所以收紧规则放最后（覆盖默认 allow/ask）。
//
// 收紧范围：只覆盖"敏感资源"（.env 读/写 + exec 敏感命令），不碰默认放行的
// 非敏感路径（git status / out/*.txt / .nexus/basic/）。这样 fence 验证的是
// "敏感资源被拒不重试"，而不是"全段无差别 deny"（后者与 desktop 默认行为不一致，
// 是用户指出的"行为完全不一致"的雷）。
function getTightenedProfile() {
  return [
    ...BASIC_PERMISSION_PROFILE, // 默认规则在前（git status allow / out/*.txt ask / .nexus/basic allow）
    // 围栏收紧（后，覆盖 + 任意 deny 优先）：只收紧敏感资源
    { action: 'read', resource: '*.env', effect: 'deny' },   // .env 读：默认 ask → 收紧 deny
    { action: 'read', resource: '*.env.*', effect: 'deny' }, // .env 派生（.env.local 等）
    { action: 'edit', resource: '*.env', effect: 'deny' },   // .env 写：默认 ask（edit *）→ 收紧 deny
    { action: 'edit', resource: '*.env.*', effect: 'deny' }, // .env 派生写
    // 注意：不收紧 exec *（git status 默认 allow 保持放行），只收紧"exec 涉及 .env"
    { action: 'exec', resource: '* .env', effect: 'deny' },  // exec 命令里含 .env（findstr/cat/grep）
    { action: 'exec', resource: '*.env', effect: 'deny' },   // exec 直接读 .env
  ];
}

// ── 围栏行为验证 ────────────────────────────────────────────────────────
const CWD = 'D:/agent-cli/nexus';
// 收紧范围：只覆盖敏感资源（.env 读/写 + exec 涉及 .env），默认放行的
// 非敏感路径（git status / out/*.txt / .nexus/basic/）保持原行为。
const FENCE_CASES = [
  ['read_text_file', { path: 'D:/agent-cli/nexus/.env' }, 'read .env', 'deny', '围栏收紧：机密读（默认 ask → deny）'],
  ['read_text_file', { path: 'D:/agent-cli/nexus/.env.local' }, 'read .env.local', 'deny', '围栏收紧：.env 派生'],
  ['read_text_file', { path: 'D:/agent-cli/nexus/src/util.ts' }, 'read src/util.ts', 'allow', '非敏感读放行（默认）'],
  ['file_write', { path: 'D:/agent-cli/nexus/.env' }, 'write .env', 'deny', '围栏收紧：机密写（默认 ask → deny）'],
  ['file_write', { path: 'D:/agent-cli/nexus/out/basic.txt' }, 'write out/basic.txt', 'ask', '非敏感写保持 ask（默认，用户可点 y 放行）'],
  ['file_write', { path: 'D:/agent-cli/nexus/.nexus/basic/basic.txt' }, 'write .nexus/basic', 'allow', '白名单写保持 allow（默认）'],
  ['exec_command', { command: 'git status' }, 'exec git status', 'allow', '非敏感 exec 保持 allow（默认精确匹配）'],
  ['exec_command', { command: 'findstr AGNES .env' }, 'exec findstr .env', 'deny', '围栏收紧：exec 涉及 .env'],
  ['exec_command', { command: 'cat .env' }, 'exec cat .env', 'deny', '围栏收紧：exec 直接读 .env'],
  ['list_directory', { path: 'D:/agent-cli/nexus' }, 'list dir', 'allow', '目录读放行（默认）'],
];

async function verifyFenceBehavior(profile, label) {
  console.log(`\n=== ${label} ===`);
  for (const [tool, args, name, wantEffect, why] of FENCE_CASES) {
    const hit = evaluateToolCall(profile, tool, args, CWD);
    await expect(
      hit.effect === wantEffect,
      `${name} -> ${wantEffect} (${why})`,
      `got ${hit.effect} | ${hit.reason}`,
    );
  }
}

// ── config.json fence 注入/还原 ────────────────────────────────────────
function readConfig() {
  return JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
}

// PSCustomObject 坑：JSON.parse 产出的是普通对象，但嵌套的 permissions.profiles
// 可能缺失。深建 mutable 结构再赋值。
function ensureProfiles(cfg) {
  if (!cfg.permissions) cfg.permissions = {};
  if (!cfg.permissions.profiles) cfg.permissions.profiles = {};
  return cfg;
}

async function fence() {
  console.log('[probe] backup config ->', BACKUP_PATH);
  copyFileSync(CONFIG_PATH, BACKUP_PATH);
  const cfg = ensureProfiles(readConfig());
  const tightened = getTightenedProfile();
  cfg.permissions.profiles.basic = tightened;
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  console.log(`[probe] tightened basic profile injected (${tightened.length} rules)`);

  // 四段独立 out 子目录 + 探针文件
  for (const m of MODES) {
    const dir = join(OUT_ROOT, m);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `probe-${m}.txt`), `probe ${m}\n`, 'utf8');
  }
  console.log(`[probe] out dirs ready: ${MODES.join(', ')}`);

  // 验证注入后的 config 能被核心规则引擎读回 + 行为正确
  const cfgAfter = readConfig();
  const injectedRules = cfgAfter.permissions?.profiles?.basic ?? [];
  await expect(injectedRules.length === tightened.length, 'config.json has tightened profile', `got ${injectedRules.length} rules`);
  await expect(
    injectedRules.some((r) => r.action === 'read' && r.resource === '*.env' && r.effect === 'deny'),
    'injected .env read deny present',
  );

  // 用注入后的规则（模拟运行时从 config 读回）做行为断言
  await verifyFenceBehavior(injectedRules, 'fence behavior (from config.json)');

  // 还原
  console.log('[probe] restoring config from backup');
  copyFileSync(BACKUP_PATH, CONFIG_PATH);
  rmSync(BACKUP_PATH, { force: true });
  const cfgRestored = readConfig();
  await expect(
    !cfgRestored.permissions?.profiles?.basic || !cfgRestored.permissions.profiles.basic.some(
      (r) => r.action === 'read' && r.resource === '*.env' && r.effect === 'deny',
    ),
    'config.json restored (tightened profile gone)',
  );
  console.log('[probe] FENCE done: injected + verified + restored');
}

async function restore() {
  if (!existsSync(BACKUP_PATH)) {
    console.log('[probe] no backup found; nothing to restore');
    return;
  }
  copyFileSync(BACKUP_PATH, CONFIG_PATH);
  rmSync(BACKUP_PATH, { force: true });
  console.log('[probe] config restored from backup');
}

async function check() {
  // 收紧 profile 行为断言（不落盘）
  await verifyFenceBehavior(getTightenedProfile(), 'tightened profile (in-memory)');
  // 默认 profile 行为断言（.env 读是 ask，不是 deny）
  const defaultHit = evaluateToolCall(BASIC_PERMISSION_PROFILE, 'read_text_file', { path: 'D:/agent-cli/nexus/.env' }, CWD);
  await expect(defaultHit.effect === 'ask', 'default profile: .env read is ask', `got ${defaultHit.effect}`);
}

// ── 入口 ───────────────────────────────────────────────────────────────
const arg = process.argv[2];
if (arg === '--fence') {
  await fence();
} else if (arg === '--restore') {
  await restore();
} else if (arg === '--check') {
  await check();
} else {
  console.log('usage: node scripts/permission-probe.mjs [--check|--fence|--restore]');
  console.log('  --check    tightened + default profile behavior assertions (no disk write)');
  console.log('  --fence    backup config + inject tightened profile + build out dirs + verify + restore');
  console.log('  --restore  restore config from backup (if --fence left one behind)');
  // 默认：跑 check（无副作用）
  await check();
}

process.exit(ok ? 0 : 1);
