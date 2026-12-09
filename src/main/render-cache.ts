/**
 * File-backed persistent LRU — the on-disk half of the render cache.
 *
 * The in-memory LRU survives only a single app process; this class layers a
 * stable on-disk store (`~/.nexus/render/cache/<key>.json`, one file per key)
 * on top, so identical content + viewport + pack + capture + fonts skip the
 * offscreen render across restarts, not just across calls.
 *
 * Pure Node (fs/promises + path + os, no Electron, no DOM): the whole module
 * runs under `node --test` against `dist/`, which is how the eviction and
 * persistence semantics are pinned by test/render-cache.test.mjs.
 *
 * Entry files are written atomically-enough for a cache: `<key>.json` holds
 * `{ v, key, value }`; the file's mtime is the LRU timestamp used when the
 * store is rehydrated. Corrupt or unreadable files are skipped (and pruned),
 * never fatal: a bad cache entry must degrade to a cache miss, not break the
 * render pipeline.
 */

import { mkdir, readdir, stat, unlink, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface PersistentLruOptions {
  /** Cache directory (created lazily; a missing dir is an empty store). */
  dir: string;
  /** In-memory LRU bound; also the on-disk retention bound (oldest pruned). */
  max: number;
  /** Bump to invalidate a whole generation of entry files. */
  version?: number;
  /** Diagnostics hook (e.g. wire into the app logger). */
  onInvalid?: (reason: string) => void;
}

export interface PersistentLruEntry<T> {
  v: number;
  key: string;
  value: T;
}

export class PersistentLru<T> {
  private readonly dir: string;
  private readonly max: number;
  private readonly version: number;
  private readonly onInvalid: (reason: string) => void;

  private mem = new Map<string, T>();
  private order: string[] = []; // most-recent first
  private diskLoaded = false;
  /** Serialized write chain: entry writes / deletes never interleave. */
  private diskChain: Promise<void> = Promise.resolve();

  constructor(opts: PersistentLruOptions) {
    this.dir = opts.dir;
    this.max = opts.max > 0 ? opts.max : 1;
    this.version = opts.version ?? 1;
    this.onInvalid = opts.onInvalid ?? (() => {});
  }

  /**
   * Look up an entry (lazily rehydrating the disk store on first access).
   * An evicted key whose file was pruned returns null — a plain miss.
   */
  async get(key: string): Promise<T | null> {
    await this.ensureDiskLoaded();
    const v = this.mem.get(key);
    if (v === undefined) return null;
    // Touch: move to the front.
    const idx = this.order.indexOf(key);
    if (idx > 0) {
      this.order.splice(idx, 1);
      this.order.unshift(key);
    }
    return v;
  }

  /**
   * Store an entry (updating or evicting the LRU tail). The disk write is
   * fire-and-forget but serialized; `flush()` settles it. A failing write
   * degrades to an in-memory-only entry, never an error.
   */
  set(key: string, value: T): void {
    if (this.mem.has(key)) {
      const idx = this.order.indexOf(key);
      if (idx > 0) this.order.splice(idx, 1);
    } else if (this.order.length >= this.max) {
      const evicted = this.order.pop()!;
      this.mem.delete(evicted);
      this.enqueue(() => this.unlinkFile(evicted));
    }
    this.mem.set(key, value);
    this.order.unshift(key);
    this.enqueue(async () => {
      await mkdir(this.dir, { recursive: true });
      const entry: PersistentLruEntry<T> = { v: this.version, key, value };
      await writeFile(this.fileFor(key), JSON.stringify(entry), 'utf-8');
    }).catch((e: unknown) => this.onInvalid(`cache write ${key} failed: ${String(e)}`));
  }

  /** Clear in-memory entries AND delete every stored entry file. */
  clear(): void {
    this.mem.clear();
    this.order = [];
    this.enqueue(async () => {
      let names: string[];
      try {
        names = await readdir(this.dir);
      } catch {
        return; // dir absent → nothing to delete
      }
      for (const n of names) {
        if (!n.endsWith('.json')) continue;
        await unlink(join(this.dir, n)).catch(() => {});
      }
    }).catch((e: unknown) => this.onInvalid(`cache clear failed: ${String(e)}`));
  }

  /** Number of in-memory entries (disk files loaded lazily; after the first
   *  `get`/`flush` the two agree). */
  size(): number {
    return this.mem.size;
  }

  /** Await every pending disk write (tests, shutdown). */
  flush(): Promise<void> {
    return this.diskChain;
  }

  // ── internals ────────────────────────────────────────────────────────────

  private fileFor(key: string): string {
    // Keys are FNV-1a hex (16 chars) — filesystem-safe on every platform.
    return join(this.dir, `${key}.json`);
  }

  private async unlinkFile(key: string): Promise<void> {
    await unlink(this.fileFor(key)).catch(() => {}); // ENOENT = already gone
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const run = this.diskChain.then(fn, fn);
    this.diskChain = run.catch(() => {});
    return run;
  }

  private async ensureDiskLoaded(): Promise<void> {
    if (this.diskLoaded) return;
    this.diskLoaded = true;
    let files: string[];
    try {
      files = (await readdir(this.dir)).filter((n) => n.endsWith('.json'));
    } catch {
      return; // no dir yet → empty store
    }
    if (files.length === 0) return;
    // Newest file first; on overflow keep the newest `max` and prune the rest.
    const statted = await Promise.all(
      files.map(async (n) => {
        const p = join(this.dir, n);
        try {
          const st = await stat(p);
          return { name: n, path: p, mtimeMs: st.mtimeMs };
        } catch {
          return { name: n, path: p, mtimeMs: 0 };
        }
      }),
    );
    statted.sort((a, b) => a.mtimeMs - b.mtimeMs); // oldest first
    const keep = statted.slice(-this.max);
    for (const old of statted.slice(0, statted.length - this.max)) {
      await unlink(old.path).catch(() => {});
    }
    // Insert oldest → newest so newest lands at the LRU front; existing
    // in-memory entries (warmer) keep their positions.
    for (const f of keep) {
      const key = f.name.slice(0, -'.json'.length);
      if (this.mem.has(key)) continue;
      let entry: PersistentLruEntry<T>;
      try {
        entry = JSON.parse(await readFile(f.path, 'utf-8')) as PersistentLruEntry<T>;
      } catch {
        // Corrupt entry: prune it, degrade to a miss.
        this.onInvalid(`cache entry ${key} unreadable — pruned`);
        await unlink(f.path).catch(() => {});
        continue;
      }
      if (
        !entry || entry.v !== this.version || entry.key !== key || entry.value === undefined
      ) {
        this.onInvalid(`cache entry ${key} has an unexpected shape — pruned`);
        await unlink(f.path).catch(() => {});
        continue;
      }
      this.mem.set(key, entry.value);
      this.order.push(key);
    }
  }
}
