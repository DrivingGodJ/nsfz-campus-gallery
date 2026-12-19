import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { createStore, ID_PATTERN, ASSET_PATTERN, UserError, validatePhoto, validateOverrides, writeJSON } from './storage.mjs';
import { normalizePhotoDepth } from './photo-depth.mjs';
import { photoCache } from './photo-cache.mjs';
import { adoptDownload } from './legacy-photo-cache.mjs';

const missing = error => { if (error.code !== 'ENOENT') throw error; };
const read = async file => fs.readFile(file).catch(missing);
const editable = ['title','description','author','copyright','capturedAt','locationId','buildingId','floor','cameraHeight','captureType','altitude','position','heading','pitch','placed','view'];
const rows = snapshot => [...snapshot.site.photos, ...snapshot.drafts];
const lookup = snapshot => new Map(rows(snapshot).map(p => [p.id, p]));
const ready = p => p.placed && (p.captureType !== 'aerial' || !!p.altitude);
const empty = () => ({ edits: {}, buildings: {}, removed: {}, depth: {} });
const conflict = () => new UserError('其他窗口或 NAS 上有新的修改，已保留本地记录。请刷新后核对再保存。', 409);

export async function createOfflineLibrary(root, gallery, nas, { generateDepth, limit } = {}) {
  const directory = path.join(root, '.local/offline');
  const journal = path.join(directory, 'changes.json');
  const baseline = path.join(directory, 'baseline.json');
  const imports = createStore(directory, { generateDepth });
  const local = createStore(root), remote = createStore(gallery);
  const cache = await photoCache(root, { limit });
  const check = nas.requireConnected;
  const connected = async () => !!await check().catch(() => null);
  const readChanges = async () => JSON.parse(await read(journal) || 'null') || empty();
  let chain = Promise.resolve(), online = false, snapshot, closed = false;
  const serial = action => {
    const result = chain.then(action);
    chain = result.catch(() => {});
    return result;
  };
  // Keep the last NAS index as a read-only baseline. The journal and import
  // staging area survive restarts even when no volume is mounted.
  async function refresh() {
    if (!await connected()) { online = false; return false; }
    const target = await check();
    await adoptDownload(root, target.archiveRoot, cache, check);
    await nas.mirror({ metadataOnly: true });
    online = true;
    return true;
  }
  async function initialize() {
    const changes = await readChanges();
    if (!changes.base) {
      try { await refresh(); } catch (error) { online = false; console.warn('NAS 目录未能刷新，保留本地目录。', error.message); }
    } else online = await connected();
    snapshot = changes.base === true ? JSON.parse(await fs.readFile(baseline, 'utf8')) : changes.base || await local.state();
    await writeJSON(path.join(directory, 'public/data/campus.json'), snapshot.map);
    if (online) warm();
  }
  async function current() {
    const changes = await readChanges();
    const base = snapshot;
    const ids = lookup(base);
    const added = (JSON.parse(await read(path.join(imports.localRoot,'drafts.json')) || '[]')).filter(p => !ids.has(p.id));
    const apply = photos => photos.filter(p => !changes.removed[p.id]).map(p => changes.edits[p.id] || p);
    const site = { ...base.site, photos: apply(base.site.photos), buildingOverrides: { ...base.site.buildingOverrides, ...changes.buildings } };
    const drafts = apply([...base.drafts, ...added]);
    const pending = [...new Set([...Object.keys(changes.edits), ...Object.keys(changes.removed), ...added.map(p => p.id)])];
    return { site, drafts, map: base.map, pending, pendingBuildings: Object.keys(changes.buildings),
      removed: Object.keys(changes.removed), sequence: changes.sequence || 0, added, base, changes };
  }
  async function state() {
    const { added, base, changes, ...view } = await current();
    return { ...view, storage: 'nas', connected: online };
  }
  function checkRevision(view, revision, sequence) {
    if (revision !== view.site.revision || (sequence !== undefined && sequence !== view.sequence)) throw conflict();
  }
  async function persist(view, sequence = view.sequence + 1) {
    const { changes, base } = view;
    // Write the immutable conflict baseline only once per batch. An edit
    // or image request never has to re-serialize or parse the full gallery.
    const dirty = view.added.length || ['edits','removed','buildings','depth'].some(key => Object.keys(changes[key]).length);
    if (dirty && changes.base !== true) await writeJSON(baseline, base);
    changes.base = !!dirty;
    changes.sequence = sequence;
    await writeJSON(journal, changes);
    return changes.sequence;
  }
  async function edit({ revision, sequence, photos = [], buildings = {} }) {
    const view = await current();
    checkRevision(view, revision, sequence);
    const byId = lookup(view);
    for (const input of photos) {
      const p = byId.get(input.id);
      if (!p || !ID_PATTERN.test(input.id)) throw conflict();
      // Intermediate input (e.g. an empty title) is allowed only in the
      // private journal. Files, IDs and EXIF always come from the store.
      const next = { ...p };
      for (const field of editable) next[field] = input[field];
      if (!next.position || typeof next.title !== 'string' || typeof next.capturedAt !== 'string') throw new UserError('照片资料不完整。');
      view.changes.edits[p.id] = next;
    }
    for (const [id, data] of Object.entries(buildings)) {
      if (!view.map.buildings.some(b => b.id === id)) throw new UserError('找不到这栋建筑。');
      view.changes.buildings[id] = data;
    }
    return { sequence: await persist(view) };
  }
  async function remove(id, input, restore = false) {
    const view = await current();
    checkRevision(view, input.revision, input.sequence);
    if (restore) {
      if (!view.changes.removed[id]) throw new UserError('找不到可以恢复的照片。', 404);
      delete view.changes.removed[id];
    } else {
      if (!lookup(view).has(id)) throw new UserError('照片不存在。', 404);
      view.changes.removed[id] = true;
    }
    return { sequence: await persist(view) };
  }
  async function nasBytes(photo, name, draft) {
    await check();
    const base = draft ? '.local/draft-media' : 'public/media';
    const file = path.join(gallery, base, photo.id, name);
    const real = await fs.realpath(file);
    if (real !== path.join(await fs.realpath(gallery), base, photo.id, name)) throw new UserError('照片路径无效。');
    return fs.readFile(real);
  }
  function warm() {
    const drafts = new Set(snapshot.drafts.map(p => p.id));
    cache.warm(rows(snapshot), (photo, name) => nasBytes(photo, name, drafts.has(photo.id)));
  }
  async function media(id, name, draft = false, fallback = true) {
    const view = await current();
    const p = (draft ? view.drafts : view.site.photos).find(photo => photo.id === id);
    if (!p || !ID_PATTERN.test(id) || !ASSET_PATTERN.test('media/' + id + '/' + name)) throw new UserError('照片不存在。', 404);
    const added = view.added.some(photo => photo.id === id);
    const load = async filename => {
      if (!Object.values(p.files).includes('media/' + id + '/' + filename)) return;
      if (filename === 'depth.webp' && view.changes.depth[id]) return read(path.join(directory, 'depth', id, p.depthUpdatedAt + '.webp'));
      if (added) return read(path.join(imports.localRoot, 'draft-media', id, filename));
      return cache.read(p, filename, async () => {
        try { return await nasBytes(p, filename, draft); }
        catch { return undefined; }
      });
    };
    let data = await load(name), thumbnail = false;
    if (!data && fallback && ['display.webp', 'preview.webp'].includes(name)) {
      data = await load('thumbnail.webp'); thumbnail = true;
    }
    if (!data) throw new UserError('这张照片尚未缓存，请连接 NAS 后重试。', 404);
    return { data, thumbnail };
  }
  async function depth(id, bytes, revision, sequence) {
    const view = await current();
    checkRevision(view, revision, sequence);
    const p = lookup(view).get(id);
    if (!p) throw new UserError('找不到照片。', 404);
    const version = crypto.randomUUID();
    const dest = path.join(directory, 'depth', id);
    await fs.mkdir(dest, { recursive: true });
    if (bytes === undefined) {
      const draft = view.drafts.some(d => d.id === id);
      const source = await media(id, 'preview.webp', draft, false).catch(() => media(id, 'display.webp', draft, false)).catch(() => media(id, 'thumbnail.webp', draft));
      const tmp = path.join(dest, version + '.input.webp');
      try { await fs.writeFile(tmp, source.data); bytes = await generateDepth(tmp); }
      finally { await fs.rm(tmp, { force: true }); }
    }
    const next = { ...p, files: { ...p.files }, depthUpdatedAt: version };
    delete next.depthGenerationError;
    if (bytes === null) delete next.files.depth;
    else {
      let normalized;
      try { normalized = await normalizePhotoDepth(bytes, p); }
      catch (error) { throw new UserError(error.message); }
      await fs.writeFile(path.join(dest, version + '.webp'), normalized);
      next.files.depth = 'media/' + id + '/depth.webp';
    }
    view.changes.edits[id] = next;
    view.changes.depth[id] = true;
    return { photo: next, sequence: await persist(view) };
  }
  async function save({ revision, sequence, promote = [] }) {
    const view = await current();
    checkRevision(view, revision, sequence);
    const { base, changes, added } = view;
    await check();
    const latest = await remote.state();
    const previous = lookup(base), now = lookup(latest);
    const newIds = new Set(added.map(p => p.id));
    const touched = new Set([...view.pending, ...promote]);
    const drafts = new Set(base.drafts.map(p => p.id));
    const active = lookup(view);
    const next = new Map();
    const review = JSON.parse(await read(path.join(root, '.local/submission-reviews.json')) || '{}');
    const blocked = new Set(Object.values(review).filter(r => !r.rejected && !r.synced).map(r => r.photoId));
    const publish = new Set();
    for (const id of touched) {
      if (!ID_PATTERN.test(id) || !previous.has(id) && !newIds.has(id)) throw conflict();
      if (changes.removed[id]) continue;
      const p = active.get(id);
      const draft = drafts.has(id) || newIds.has(id);
      const approved = !draft || ready(p) && !blocked.has(id);
      if (approved) publish.add(id);
      try { next.set(id, validatePhoto(p, p, latest.map, approved)); }
      catch (error) { throw new UserError('请检查「' + (p.title || '未命名照片') + '」的标注。' + error.message); }
    }
    const overrides = validateOverrides(changes.buildings, latest.map);
    for (const id of view.pendingBuildings) {
      const value = latest.site.buildingOverrides[id];
      if (!equal(value, base.site.buildingOverrides[id]) && !equal(value, overrides[id])) throw conflict();
    }
    for (const id of touched) {
      const before = previous.get(id), current = now.get(id);
      if (equal(current, next.get(id))) continue;
      if (!equal(current, before) || !!before && drafts.has(id) !== latest.drafts.some(d => d.id === id)) throw conflict();
    }
    const photos = latest.site.photos.filter(p => !changes.removed[p.id]).map(p => next.get(p.id) || p);
    const nextDrafts = latest.drafts.filter(p => !changes.removed[p.id] && !publish.has(p.id)).map(p => next.get(p.id) || p);
    for (const [id, p] of next) {
      const target = publish.has(id) ? photos : nextDrafts;
      if (!target.some(item => item.id === id)) target.push(p);
    }
    const buildingOverrides = { ...latest.site.buildingOverrides, ...overrides };
    const siteChanged = !equal(photos, latest.site.photos) || !equal(buildingOverrides, latest.site.buildingOverrides);
    const nextSite = siteChanged ? { ...latest.site, photos, buildingOverrides, revision: latest.site.revision + 1 } : latest.site;
    if (added.length && !changes.base) await persist(view, view.sequence);
    // Stage and verify bytes before changing either index. A retry with the
    // same IDs is safe even if the volume dropped after an index rename.
    for (const id of touched) {
      const p = next.get(id);
      if (!p) {
        if (previous.has(id)) await saveJSON('.local/removed/' + id + '.json', { photo: previous.get(id), draft: drafts.has(id) });
        continue;
      }
      const dest = (publish.has(id) ? 'public/media/' : '.local/draft-media/') + id + '/';
      if (newIds.has(id)) {
        const privateDir = '.local/originals/' + id + '/';
        const source = (await fs.readdir(path.join(directory, privateDir))).find(f => /^source\.[a-z0-9]+$/.test(f));
        if (!source) throw new UserError('本地原片不完整，未更新 NAS。');
        await copy(privateDir + source, path.join(directory, privateDir, source));
      }
      if (newIds.has(id) || drafts.has(id) && publish.has(id)) {
        for (const file of Object.values(p.files)) {
          if (!ASSET_PATTERN.test(file) || !file.startsWith('media/' + id + '/')) throw new UserError('无效的照片文件。');
          const name = path.basename(file);
          if (name === 'depth.webp' && changes.depth[id]) continue;
          await copy(dest + name, path.join(newIds.has(id) ? directory : gallery, '.local/draft-media', id, name));
        }
      }
      if (changes.depth[id]) {
        const depthFile = dest + 'depth.webp';
        const original = await read(path.join(gallery, depthFile));
        if (original) await putNAS('.local/backups/depths/' + id + '/' + crypto.randomUUID() + '.webp', original);
        if (p.files.depth) await copy(depthFile, path.join(directory, 'depth', id, p.depthUpdatedAt + '.webp'), true);
      }
    }
    await check();
    const currentNAS = await remote.state();
    if (!equal(latest, currentNAS)) throw conflict();
    if (siteChanged) {
      await saveJSON('.local/backups/' + crypto.randomUUID() + '.json', latest.site);
      await saveJSON('public/data/site.json', nextSite);
    }
    if (!equal(latest.drafts, nextDrafts)) await saveJSON('.local/drafts.json', nextDrafts);
    await check();
    const saved = await remote.state();
    if (!equal(saved.site, nextSite) || !equal(saved.drafts, nextDrafts)) throw conflict();
    await nas.mirror({ metadataOnly: true });
    snapshot = saved;
    online = true;
    // Drop only the staged files of the verified batch. Locally discarded
    // drafts stay recoverable, never in the evictable cache.
    for (const p of added) {
      if (!changes.removed[p.id]) continue;
      await writeJSON(path.join(imports.localRoot, 'removed', p.id + '.json'), { photo: p, draft: true });
    }
    const imported = JSON.parse(await read(path.join(imports.localRoot, 'drafts.json')) || '[]');
    await writeJSON(path.join(imports.localRoot, 'drafts.json'), imported.filter(p => !newIds.has(p.id)));
    await writeJSON(journal, { ...empty(), sequence: view.sequence + 1 });
    for (const p of added) {
      if (changes.removed[p.id]) continue;
      const savedPhoto = next.get(p.id);
      for (const filename of ['thumbnail.webp','display.webp','preview.webp','depth.webp']) {
        if (filename === 'depth.webp' && changes.depth[p.id]) continue;
        const data = await read(path.join(imports.localRoot, 'draft-media', p.id, filename));
        if (data) await cache.put(savedPhoto, filename, data).catch(() => {});
      }
      for (const name of ['draft-media', 'originals']) {
        await fs.rm(path.join(imports.localRoot, name, p.id), { recursive: true, force: true });
      }
    }
    for (const id of Object.keys(changes.depth)) {
      const p = next.get(id);
      if (p?.files.depth) {
        const data = await read(path.join(directory, 'depth', id, p.depthUpdatedAt + '.webp'));
        if (data) await cache.put(p, 'depth.webp', data).catch(() => {});
      }
      await fs.rm(path.join(directory, 'depth', id), { recursive: true, force: true });
    }
    warm();
    return { saved: touched.size, buildings: view.pendingBuildings.length, drafts: nextDrafts.length };
  }
  async function putNAS(relative, data, replace = false) {
    await check();
    let folder = gallery;
    for (const part of path.dirname(relative).split('/')) {
      folder = path.join(folder, part);
      try { await fs.mkdir(folder); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      if (!(await fs.lstat(folder)).isDirectory()) throw new UserError('归档路径无效。');
    }
    const dest = path.join(gallery, relative);
    const existing = await read(dest);
    if (existing?.equals(data)) return;
    if (existing && !replace) throw conflict();
    const tmp = dest + '.' + crypto.randomUUID() + '.nas-tmp';
    try {
      await fs.writeFile(tmp, data, { flag: 'wx' });
      if (!(await fs.readFile(tmp)).equals(data)) throw new UserError('NAS 文件校验未通过，本地修改已保留。');
      await check();
      await fs.rename(tmp, dest);
    } finally { await fs.rm(tmp, { force: true }).catch(() => {}); }
  }
  const saveJSON = (file, value) => putNAS(file, Buffer.from(JSON.stringify(value, null, 2) + '\n'), true);
  async function copy(dest, source, replace) {
    if (!(await fs.lstat(source)).isFile()) throw new UserError('照片源文件无效。');
    await putNAS(dest, await fs.readFile(source), replace);
  }
  async function status() {
    const wasOnline = online;
    online = await connected();
    if (!wasOnline && online && !closed) warm();
    return { configured: true, storage: 'nas', connected: online, busy: false, ...cache.status() };
  }
  async function beforePublish() {
    await check();
    const view = await current();
    if (view.pending.length || view.pendingBuildings.length) throw new UserError('还有本地修改，请先保存到 NAS 再上线。', 409);
    await refresh();
    snapshot = await local.state();
  }
  await initialize();
  return {
    imports, media, status, state: () => serial(state),
    edit: input => serial(() => edit(input)),
    remove: (id, input, restore) => serial(() => remove(id, input, restore)),
    depth: (...args) => serial(() => depth(...args)),
    save: input => serial(() => save(input)),
    beforePublish: () => serial(beforePublish),
    close: () => { closed = true; return cache.close(); }
  };
}
