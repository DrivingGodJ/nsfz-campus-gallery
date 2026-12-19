import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { ASSET_PATTERN, writeJSON, UserError } from './storage.mjs';

// Adopt only files listed in the last verified NAS download. Recheck their
// contents before moving or unlinking them. Unknown files are never evicted.
export async function adoptDownload(root, archiveRoot, cache, connected) {
  const modeFile = path.join(root, '.local/nas-library.json');
  const mode = JSON.parse(await fs.readFile(modeFile, 'utf8'));
  if (!mode.downloaded || mode.autoCache) return;
  const manifest = JSON.parse(await fs.readFile(path.join(root, '.local/nas-cache.json'), 'utf8'));
  if (manifest.archiveRoot !== archiveRoot || !manifest.downloadedAt) throw new UserError('旧副本的 NAS 校验记录不完整，已保留原文件。');
  const site = JSON.parse(await fs.readFile(path.join(root, 'public/data/site.json'), 'utf8'));
  const photos = new Map(site.photos.map(p => [p.id, p]));
  const hash = data => crypto.createHash('sha256').update(data).digest('hex');
  const canonical = await fs.realpath(root);
  let files = 0, bytes = 0, kept = 0;
  for (const row of manifest.files) {
    const key = row.path.slice('public/'.length);
    const media = row.path.startsWith('public/') && ASSET_PATTERN.test(key);
    if (!media && !/^\.local\/(originals|draft-media|backups|mail-submissions|removed)\//.test(row.path)) continue;
    if (row.link || row.path.split('/').some(s => !s || s === '.' || s === '..')) continue;
    const file = path.join(root, row.path);
    const stats = await fs.lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (!stats) continue;
    if (!stats.isFile() || stats.size !== row.bytes || await fs.realpath(file) !== path.join(canonical, row.path)) { kept++; continue; }
    const data = await fs.readFile(file);
    if (hash(data) !== row.sha256) { kept++; continue; }
    const archived = path.join(archiveRoot, 'nsfz-campus-gallery', row.path);
    const source = await fs.lstat(archived).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (!source?.isFile() || source.size !== stats.size || hash(await fs.readFile(archived)) !== row.sha256) { kept++; continue; }
    if (media) {
      const [, id, name] = key.split('/');
      const photo = photos.get(id);
      if (photo && Object.values(photo.files).includes(key)) await cache.put(photo, name, data);
    }
    if (files % 100 === 0) await connected();
    const latest = await fs.lstat(file);
    if (latest.ctimeMs !== stats.ctimeMs || latest.size !== stats.size) { kept++; continue; }
    await fs.unlink(file);
    files++; bytes += data.length;
  }
  await writeJSON(modeFile, { ...mode, downloaded: false, autoCache: true, adopted: { files, bytes, kept } });
  return { files, bytes, kept };
}
