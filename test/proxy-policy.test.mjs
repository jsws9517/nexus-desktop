/**
 * Model egress proxy policy (src/shared/proxy-policy.ts).
 *
 * Pure functions only (web `URL`, no Node APIs), so these tests cover the
 * URL parsing / section normalization / host-rule resolution that the agent
 * workers (src/agent/proxy-fetch.ts) and the renderer settings page share.
 * The wire-level CONNECT tunneling is exercised by test/proxy-fetch.test.mjs
 * against a live local test proxy.
 */

import './sandbox-env.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dist = join(__dirname, '..', 'dist');

const {
  parseProxyUrl,
  normalizeModelProxy,
  proxyUrlFor,
  isLoopbackHost,
  buildHostRules,
} = await import(pathToFileURL(join(dist, 'shared', 'proxy-policy.js')));

// ===========================================================================
// parseProxyUrl
// ===========================================================================

test('parseProxyUrl: plain http/https endpoints', () => {
  assert.deepEqual(parseProxyUrl('http://127.0.0.1:7890'), {
    host: '127.0.0.1',
    port: 7890,
    secure: false,
  });
  assert.deepEqual(parseProxyUrl('https://corp.proxy:8443'), {
    host: 'corp.proxy',
    port: 8443,
    secure: true,
  });
  // Default ports are filled in per protocol.
  assert.equal(parseProxyUrl('http://squid.local').port, 80);
  assert.equal(parseProxyUrl('https://squid.local').port, 443);
});

test('parseProxyUrl: credentials survive as basic-auth fields', () => {
  const p = parseProxyUrl('http://alice:s3cr%40t@10.0.0.5:1080');
  assert.equal(p.user, 'alice');
  assert.equal(p.pass, 's3cr@t');
  assert.equal(p.host, '10.0.0.5');
});

test('parseProxyUrl: unsupported or garbage URLs yield null (provider stays direct)', () => {
  assert.equal(parseProxyUrl('socks5://127.0.0.1:1080'), null);
  assert.equal(parseProxyUrl('ftp://x:80'), null);
  assert.equal(parseProxyUrl('not a url'), null);
  assert.equal(parseProxyUrl('http://host:99999'), null);
  assert.equal(parseProxyUrl(''), null);
  assert.equal(parseProxyUrl('   '), null);
  assert.equal(parseProxyUrl(undefined), null);
  assert.equal(parseProxyUrl({}), null);
});

test('parseProxyUrl: scheme-less entries default to http:// (v2rayN-style input)', () => {
  assert.deepEqual(parseProxyUrl('127.0.0.1:7890'), { host: '127.0.0.1', port: 7890, secure: false });
  assert.deepEqual(parseProxyUrl('localhost:10809'), { host: 'localhost', port: 10809, secure: false });
  const withAuth = parseProxyUrl('user:pass@127.0.0.1:1080');
  assert.equal(withAuth.host, '127.0.0.1');
  assert.equal(withAuth.port, 1080);
  assert.equal(withAuth.user, 'user');
  assert.equal(withAuth.pass, 'pass');
  // Explicit schemes are never rewritten: https stays TLS, socks stays rejected.
  assert.equal(parseProxyUrl('https://127.0.0.1:7890').secure, true);
  assert.equal(parseProxyUrl('HTTP://127.0.0.1:7890').secure, false);
});

// ===========================================================================
// normalizeModelProxy: raw desktop.json section -> validated config
// ===========================================================================

test('normalizeModelProxy: absent / non-object / array input -> null', () => {
  assert.equal(normalizeModelProxy(undefined), null);
  assert.equal(normalizeModelProxy(null), null);
  assert.equal(normalizeModelProxy('http://x:1'), null);
  assert.equal(normalizeModelProxy([]), null);
  assert.equal(normalizeModelProxy({}), null, 'no providers selected');
  assert.equal(
    normalizeModelProxy({ url: 'http://127.0.0.1:7890', providers: {} }),
    null,
    'empty selection',
  );
});

test('normalizeModelProxy: true entries use the default url; per-provider strings override', () => {
  const cfg = normalizeModelProxy({
    url: 'http://127.0.0.1:7890',
    providers: {
      coding: true,
      agnes: 'http://10.0.0.5:1080',
    },
  });
  assert.deepEqual(cfg, {
    url: 'http://127.0.0.1:7890',
    providers: { coding: true, agnes: 'http://10.0.0.5:1080' },
  });
});

test('normalizeModelProxy: an empty per-provider string falls back to the default url', () => {
  const cfg = normalizeModelProxy({ url: 'http://127.0.0.1:7890', providers: { p: '  ' } });
  assert.deepEqual(cfg, { url: 'http://127.0.0.1:7890', providers: { p: true } });
});

test('normalizeModelProxy: garbage entries are dropped entry-by-entry', () => {
  const cfg = normalizeModelProxy({
    url: 'http://127.0.0.1:7890',
    providers: {
      good: true,
      // A garbage per-provider string stays that string (it is NOT silently
      // upgraded to the default url) -> dropped, the provider stays direct.
      socksOverride: 'socks5://nope:1',
      broken: 'not a url', // also dropped
      notBool: 42, // unknown shape -> dropped
    },
  });
  assert.deepEqual(cfg, { url: 'http://127.0.0.1:7890', providers: { good: true } });
});

test('normalizeModelProxy: no valid effective proxy anywhere -> null', () => {
  assert.equal(normalizeModelProxy({ providers: { p: 'not a url' } }), null);
  assert.equal(
    normalizeModelProxy({
      url: 'socks5://x:1', // unsupported scheme: the `true` entry falls back to it
      providers: { a: true, b: 'also garbage' },
    }),
    null,
  );
});

// ===========================================================================
// proxyUrlFor
// ===========================================================================

test('proxyUrlFor: true -> default url, string -> own url, unknown provider -> null', () => {
  const cfg = {
    url: 'http://127.0.0.1:7890',
    providers: { a: true, b: 'http://10.0.0.5:1080', c: 'socks5://nope:1', d: '10.0.0.9:3128' },
  };
  assert.equal(proxyUrlFor(cfg, 'a'), 'http://127.0.0.1:7890');
  assert.equal(proxyUrlFor(cfg, 'b'), 'http://10.0.0.5:1080');
  assert.equal(proxyUrlFor(cfg, 'c'), null, 'invalid effective url');
  assert.equal(proxyUrlFor(cfg, 'd'), '10.0.0.9:3128', 'scheme-less stays raw and is valid');
  assert.equal(proxyUrlFor(cfg, 'zzz'), null, 'unselected provider');
});

// ===========================================================================
// isLoopbackHost
// ===========================================================================

test('isLoopbackHost: loopback variants true, remote hosts false', () => {
  for (const h of ['localhost', 'LOCALHOST', '127.0.0.1', '127.8.8.8', '::1']) {
    assert.equal(isLoopbackHost(h), true, h);
  }
  for (const h of ['apihub.agnes-ai.com', '10.0.0.5', '192.168.1.20', 'open.bigmodel.cn']) {
    assert.equal(isLoopbackHost(h), false, h);
  }
});

// ===========================================================================
// buildHostRules
// ===========================================================================

const PROVIDERS = {
  coding: { baseUrl: 'https://ApiHub.Agnes-AI.com/v1' },
  local: { baseUrl: 'http://127.0.0.1:8000/v1' }, // must NEVER be proxied
  noBase: {},
  badBase: { baseUrl: 'not a url' },
  agnes: { baseUrl: 'http://10.9.8.7:8443' },
};

test('buildHostRules: remote hosts map to their effective proxy, lowercased', () => {
  const cfg = normalizeModelProxy({
    url: 'http://127.0.0.1:7890',
    providers: { coding: true, agnes: true },
  });
  const rules = buildHostRules(cfg, PROVIDERS);
  assert.deepEqual(
    [...rules.entries()],
    [
      ['apihub.agnes-ai.com', 'http://127.0.0.1:7890'],
      ['10.9.8.7', 'http://127.0.0.1:7890'],
    ],
  );
});

test('buildHostRules: loopback / missing / invalid baseUrls are skipped', () => {
  const cfg = normalizeModelProxy({
    url: 'http://127.0.0.1:7890',
    providers: { coding: true, local: true, noBase: true, badBase: true },
  });
  const rules = buildHostRules(cfg, PROVIDERS);
  assert.deepEqual([...rules.entries()], [['apihub.agnes-ai.com', 'http://127.0.0.1:7890']]);
});

test('buildHostRules: a per-provider custom proxy wins for that provider only', () => {
  const cfg = normalizeModelProxy({
    url: 'http://127.0.0.1:7890',
    providers: { coding: true, agnes: 'http://10.0.0.5:1080' },
  });
  const rules = buildHostRules(cfg, PROVIDERS);
  assert.equal(rules.get('apihub.agnes-ai.com'), 'http://127.0.0.1:7890');
  assert.equal(rules.get('10.9.8.7'), 'http://10.0.0.5:1080');
});

test('buildHostRules: providers absent from the source map are skipped', () => {
  const cfg = normalizeModelProxy({ url: 'http://127.0.0.1:7890', providers: { ghost: true } });
  assert.deepEqual(buildHostRules(cfg, PROVIDERS), new Map());
});
