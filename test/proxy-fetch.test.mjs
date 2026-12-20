/**
 * Wire-level test for the model egress proxy (dist/agent/proxy-fetch.js).
 *
 * Topology:
 *   client --CONNECT--> local test proxy (node:net) --> target LLM-ish server
 *
 * The target host is "0.0.0.0:<port>" (loopback on Windows) so it survives the
 * isLoopbackHost() guard in src/shared/proxy-policy.ts without touching
 * /etc/hosts. Runs via `npm run test:unit` (needs dist/ built first, which
 * test:unit does). The TLS-target half needs a self-signed cert and is
 * exercised manually; the plain-HTTP tunnel path is fully covered here.
 */

import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const PORT = 18900; // target
const PROXY_PORT = 18901;

// --- sandbox NEXUS_CONFIG_DIR with a desktop.json proxy section ------------
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-proxy-test-'));
process.env.NEXUS_CONFIG_DIR = sandbox;

// --- target: LLM-ish server -------------------------------------------------
let targetHits = 0;
const target = http.createServer((req, res) => {
  targetHits += 1;
  if (req.url === '/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Transfer-Encoding': 'chunked' });
    res.write('data: one\n\n');
    setTimeout(() => res.write('data: two\n\n'), 60);
    setTimeout(() => {
      res.write('data: done\n\n');
      res.end();
    }, 150);
    return;
  }
  if (req.url === '/slow') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    setTimeout(() => {
      res.end(JSON.stringify({ slow: true }));
    }, 5000);
    return;
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        method: req.method,
        url: req.url,
        sawBody: body,
        auth: req.headers['x-test'] || null,
      }),
    );
  });
});
await new Promise((r) => target.listen(PORT, '127.0.0.1', r));

// --- minimal CONNECT proxy ----------------------------------------------------
const connects = [];
const proxy = net.createServer((sock) => {
  let buf = '';
  let tunnel = false;
  sock.on('data', (c) => {
    if (tunnel) return; // pure pipe from here on (up/down via .pipe)
    buf += c.toString('latin1');
    const idx = buf.indexOf('\r\n\r\n');
    if (idx === -1) return;
    const head = buf.slice(0, idx);
    const rest = buf.slice(idx + 4);
    buf = '';
    const first = head.split('\r\n')[0];
    if (!first.startsWith('CONNECT')) {
      sock.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      sock.destroy();
      return;
    }
    const addr = first.split(' ')[1];
    connects.push(addr);
    const [host, port] = addr.split(':');
    const up = net.connect(Number(port), host, () => {
      // Ack FIRST, then wire the pipes: the client only sends the real
      // request after it has read the 200 CONNECT ack.
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      tunnel = true;
      up.pipe(sock);
      sock.pipe(up);
      if (rest) up.write(rest);
    });
    up.on('error', () => sock.destroy());
  });
  sock.on('error', () => {});
});
await new Promise((r) => proxy.listen(PROXY_PORT, '127.0.0.1', r));

// --- load the wrapper from dist ---------------------------------------------
const { installProxyFetch, setProxyProvidersSource, refreshProxyRules } = await import(
  pathToFileURL(path.join(DIST, 'agent/proxy-fetch.js')).href
);

// Initial desktop.json: route testllm through the live test proxy.
fs.writeFileSync(
  path.join(sandbox, 'desktop.json'),
  JSON.stringify({
    proxy: { url: `http://127.0.0.1:${PROXY_PORT}`, providers: { testllm: true } },
  }),
);

let passed = 0;
let failed = 0;
function check(name, cond, extra = '') {
  if (cond) {
    passed += 1;
    console.log(`PASS  ${name}${extra ? ' — ' + extra : ''}`);
  } else {
    failed += 1;
    console.log(`FAIL  ${name}${extra ? ' — ' + extra : ''}`);
  }
}

setProxyProvidersSource(() => ({ testllm: { baseUrl: `http://0.0.0.0:${PORT}` } }));
installProxyFetch();

// 1) POST through the proxy -------------------------------------------------
{
  const res = await fetch(`http://0.0.0.0:${PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test': 'hello' },
    body: JSON.stringify({ prompt: 'hi' }),
  });
  const data = JSON.parse(await res.text());
  check(
    'proxied POST reaches target',
    res.status === 200 && data.method === 'POST' && data.sawBody === JSON.stringify({ prompt: 'hi' }),
  );
  check('proxy saw CONNECT', connects.length === 1 && connects[0] === `0.0.0.0:${PORT}`, `connects=${JSON.stringify(connects)}`);
  check('header forwarded', data.auth === 'hello');
}

// 2) streaming response through the tunnel -----------------------------------
{
  const res = await fetch(`http://0.0.0.0:${PORT}/stream`);
  let chunks = '';
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks += Buffer.from(value).toString('utf8');
  }
  check(
    'streamed body re-wrapped as web stream',
    chunks.includes('data: one') && chunks.includes('data: two') && chunks.includes('data: done'),
  );
}

// 3) non-proxied host stays direct -------------------------------------------
{
  targetHits = 0;
  const res = await fetch(`http://127.0.0.1:${PORT}/v1/direct`);
  const data = JSON.parse(await res.text());
  check('direct host untouched', res.status === 200 && data.url === '/v1/direct');
  check('no new CONNECT for direct host', connects.length === 2, `connects=${connects.length}`);
}

// 4) abort mid-request ---------------------------------------------------------
{
  const ac = new AbortController();
  const p = fetch(`http://0.0.0.0:${PORT}/slow`, { signal: ac.signal });
  setTimeout(() => ac.abort(), 300);
  let threw = null;
  try {
    await p;
  } catch (e) {
    threw = e;
  }
  check('abort propagates as error', threw instanceof Error && /abort|fetch failed|aborted/i.test(threw.message));
}

// 5) proxy down => 'fetch failed' TypeError, NO direct fallback ---------------
{
  const hitsBefore = targetHits;
  setProxyProvidersSource(
    () => ({
      testllm: { baseUrl: `http://0.0.0.0:${PORT}` },
      dead: { baseUrl: `http://0.0.0.0:${PORT}` },
    }),
  );
  // Both providers now point at the dead proxy (port 1 is guaranteed refused).
  fs.writeFileSync(
    path.join(sandbox, 'desktop.json'),
    JSON.stringify({
      proxy: { url: 'http://127.0.0.1:1', providers: { dead: true, testllm: true } },
    }),
  );
  refreshProxyRules();
  let threw = null;
  try {
    await fetch(`http://0.0.0.0:${PORT}/v1/deadproxy`);
  } catch (e) {
    threw = e;
  }
  check('dead proxy surfaces TypeError', threw instanceof TypeError, threw ? `${threw.name}: ${threw.message}` : 'no throw');
  check('error text matches core retry regex', threw && /fetch failed/i.test(threw.message), threw?.message);
  check(
    'no direct fallback happened',
    targetHits === hitsBefore,
    `targetHits=${targetHits} (expect unchanged ${hitsBefore})`,
  );
  // restore: keep only the live proxy for testllm — scheme-less on purpose:
  // the settings UI accepts "127.0.0.1:7890" and it must default to http://.
  const connectsBefore = connects.length;
  fs.writeFileSync(
    path.join(sandbox, 'desktop.json'),
    JSON.stringify({
      proxy: { url: `127.0.0.1:${PROXY_PORT}`, providers: { testllm: true } },
    }),
  );
  // no explicit refresh: the wrapper's mtime check must pick this up
  const res = await fetch(`http://0.0.0.0:${PORT}/v1/after-mtime-bump`);
  check(
    'mtime bump + scheme-less URL re-routes without RPC',
    res.status === 200 && connects.length === connectsBefore + 1,
    `status=${res.status} connects=${connects.length} (expect ${connectsBefore + 1})`,
  );
}

// 6) clear the proxy section => everything direct again (mtime) ---------------
{
  const before = connects.length;
  fs.writeFileSync(path.join(sandbox, 'desktop.json'), JSON.stringify({}));
  const res = await fetch(`http://0.0.0.0:${PORT}/v1/cleared`);
  const direct = res.status === 200 && connects.length === before; // no new CONNECT
  check('cleared section routes direct', direct, `status=${res.status} connects=${connects.length} (expect unchanged ${before})`);
}

console.log(`\n${passed} passed, ${failed} failed`);
target.close();
proxy.close();
fs.rmSync(sandbox, { recursive: true, force: true });
process.exitCode = failed ? 1 : 0;
