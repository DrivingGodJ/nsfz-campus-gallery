import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { ASSET_PATTERN, ID_PATTERN, UserError } from './storage.mjs';

export const CACHE_LIMIT = 2_000_000_000;
const missing = error => { if (error.code !== 'ENOENT') throw error; };
const keyPattern = /^[a-f0-9-]{36}-(?:thumbnail\.webp|preview\.webp|display\.webp|download\.jpg|depth-[a-f0-9]{16}\.webp)$/;
function keyFor(photo, name) {
  if (!ID_PATTERN.test(photo.id) || !ASSET_PATTERN.test('media/' + photo.id + '/' + name)) throw new UserError('照片路径无效。', 404);
  const version = crypto.createHash('sha256').update(String(photo.depthUpdatedAt || '')).digest('hex').slice(0, 16);
  return photo.id + '-' + (name === 'depth.webp' ? 'depth-' + version + '.webp' : name);
}

// Only disposable renditions ever enter this directory. Edits, new originals
// and the NAS archive live outside it and cannot be selected for eviction.
export async function photoCache(root, { limit = CACHE_LIMIT } = {}) {
  const dir = path.join(root, '.local/photo-cache');
  await fs.mkdir(dir, { recursive: true });
  const entries = new Map(), loading = new Map();
  let size = 0, chain = Promise.resolve(), stopped = false, warming;
  function serial(action) {
    const next = chain.then(action);
    chain = next.catch(() => {});
    return next;
  }
  const record = (key, bytes, touched) => { entries.set(key, { bytes, touched }); size += bytes; };
  for (const file of await fs.readdir(dir, { withFileTypes: true })) {
    if (!file.isFile()) continue;
    if (/^[a-f0-9-]{36}\.tmp$/.test(file.name)) { await fs.unlink(path.join(dir, file.name)); continue; }
    if (!keyPattern.test(file.name)) continue;
    const stats = await fs.stat(path.join(dir, file.name));
    record(file.name, stats.size, stats.mtimeMs);
  }
  async function evict(bytes, thumbnail) {
    if (bytes > limit) return false;
    if (size + bytes <= limit) return true;
    const thumb = key => key.endsWith('-thumbnail.webp');
    const victims = [...entries].filter(([key]) => thumbnail || !thumb(key))
      .sort(([a,x], [b,y]) => Number(thumb(a)) - Number(thumb(b)) || x.touched - y.touched);
    for (const [key, entry] of victims) {
      if (size + bytes <= limit) break;
      await fs.unlink(path.join(dir, key)).catch(missing);
      entries.delete(key); size -= entry.bytes;
    }
    return size + bytes <= limit;
  }
  await evict(0, true);
  async function put(photo, name, bytes) {
    const key = keyFor(photo, name);
    return serial(async () => {
      if (entries.has(key)) return true;
      if (!bytes.length || !await evict(bytes.length, name === 'thumbnail.webp')) return false;
      const tmp = path.join(dir, crypto.randomUUID() + '.tmp');
      try {
        await fs.writeFile(tmp, bytes, { flag: 'wx' });
        await fs.rename(tmp, path.join(dir, key));
        record(key, bytes.length, Date.now());
        return true;
      } finally { await fs.rm(tmp, { force: true }); }
    });
  }
  async function read(photo, name, load) {
    const key = keyFor(photo, name);
    if (entries.has(key)) {
      const bytes = await serial(async () => {
        const entry = entries.get(key);
        if (!entry) return;
        const file = path.join(dir, key);
        const data = await fs.readFile(file).catch(missing);
        if (!data) { entries.delete(key); size -= entry.bytes; return; }
        const now = Date.now();
        if (!key.endsWith('-thumbnail.webp')) await fs.utimes(file, new Date(now), new Date(now)).catch(missing);
        entry.touched = now;
        return data;
      });
      if (bytes) return bytes;
    }
    if (!load) return;
    if (!loading.has(key)) loading.set(key, (async () => {
      const data = await load();
      if (data && !stopped) await put(photo, name, data);
      return data;
    })().finally(() => loading.delete(key)));
    return loading.get(key);
  }
  function warm(photos, load) {
    if (warming || stopped) return;
    if (!photos.length) return;
    const queue = photos.map(p => [p, 'thumbnail.webp']);
    for (const p of photos.slice(-12).reverse()) {
      for (const type of ['display', 'preview', 'depth']) if (p.files[type]) queue.push([p, type + '.webp']);
    }
    async function worker() {
      while (!stopped && queue.length) {
        const [photo, name] = queue.shift();
        if (entries.has(keyFor(photo, name))) continue;
        try { await read(photo, name, () => load(photo, name)); }
        catch (error) { if (error.status === 409 || error.code === 'ENOTCONN') queue.length = 0; }
      }
    }
    warming = Promise.all([worker(), worker(), worker()]).finally(() => { warming = undefined; });
  }
  return { read, put, warm, close: async () => { stopped = true; await warming; await chain; },
    status: () => ({ bytes: size, limit, warming: !!warming, cached: size > 0,
      thumbnails: [...entries.keys()].filter(key => key.endsWith('-thumbnail.webp')).length,
      displays: [...entries.keys()].filter(key => key.endsWith('-display.webp')).map(key => key.slice(0,36)) }) };
}
