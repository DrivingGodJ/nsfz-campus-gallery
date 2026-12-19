import path from 'node:path';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createReviewService } from './submission-review.mjs';
import { createStore, ID_PATTERN, MAX_UPLOAD, UserError } from './storage.mjs';
import { importPhotoPackage } from './package-import.mjs';
import { MAX_DEPTH_BYTES, MAX_PACKAGE_BYTES } from './photo-package.mjs';
import { createPublicationService } from './local-publication.mjs';
import { createPhotoDepthGenerator } from './photo-depth-generator.mjs';
import { createNASCacheService } from './nas-cache.mjs';
import { MEDIA_BASE_URL } from './media-publication.mjs';
import { ASSET_PATTERN } from './storage.mjs';
import { Readable } from 'node:stream';
import { createOfflineLibrary } from './offline-library.mjs';

async function body(req, maximum) {
  const chunks = [];
  let count = 0;
  for await (const chunk of req) {
    count += chunk.length;
    if (count > maximum) throw new UserError('文件或内容过大。', 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
export function isLocalRequest(req) {
  const host = req.headers.host || '';
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return false;
  const origin = req.headers.origin;
  if (origin && origin !== 'http://' + host) return false;
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  return true;
}
export function localEditorPlugin({ nasOptions } = {}) {
  const token = crypto.randomBytes(32).toString('hex');
  let store, review, publication, cache, offline, login, syncing = false, writes = 0;
  return {
    name: 'nsfz-local-editor',
    transformIndexHtml(html, context) {
      if (!context.path.endsWith('editor.html') && !['/', '/index.html'].includes(context.path)) return html;
      return html.replace('<head>', '<head><meta name="local-editor-token" content="' + token + '">');
    },
    async configureServer(server) {
      const generator = createPhotoDepthGenerator(server.config.root);
      server.httpServer?.once('close', () => generator.close());
      const root = process.env.CAMPUS_CONTENT_ROOT || server.config.root;
      cache = createNASCacheService(root, nasOptions);
      const primary = await cache.primaryRoot();
      store = createStore(primary || root, { generateDepth: generator.generate, beforeWrite: primary ? cache.requireConnected : undefined });
      offline = primary && await createOfflineLibrary(root, primary, cache, { generateDepth: generator.generate, limit: nasOptions?.limit });
      server.httpServer?.once('close', () => offline?.close());
      const inputStore = offline ? offline.imports : store;
      review = createReviewService(store, server.config.root);
      const localReview = primary ? createReviewService(createStore(root), server.config.root) : review;
      publication = createPublicationService(root, {
        sourceRoot: store.root, incremental: !!primary,
        beforePublish: async () => {
          if (cache.isBusy() || writes) throw new UserError('正在处理本地照片，请等待完成后再上线。', 423);
          if ((await cache.status()).configured) {
            await cache.requireConnected();
            if (offline) await offline.beforePublish(); else await cache.hydrateMissing();
          }
        },
        afterPublish: async ({ commit }) => { if ((await cache.status()).configured) {
          if (primary) await cache.finishPublication({ commit }); else await cache.sync({ commit });
        } }
      });
      server.middlewares.use(async (req, res, next) => {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        // Keep browser caches out of the editor's disk budget.
        if ((ASSET_PATTERN.test(url.pathname.slice(1)) || primary && ['/data/site.json', '/data/campus.json'].includes(url.pathname)) && ['GET', 'HEAD'].includes(req.method)) {
          try {
            if (!isLocalRequest(req)) { res.statusCode = 403; return res.end(); }
            if (offline) {
              const [, , photoId, filename] = url.pathname.split('/');
              const json = url.pathname.startsWith('/data/');
              const result = json ? { data: Buffer.from(JSON.stringify((await offline.state())[url.pathname === '/data/site.json' ? 'site' : 'map'])) }
                : await offline.media(photoId, filename);
              res.setHeader('Content-Type', json ? 'application/json; charset=utf-8' : filename.endsWith('.jpg') ? 'image/jpeg' : 'image/webp');
              res.setHeader('Content-Length', result.data.length);
              res.setHeader('Cache-Control', 'no-store');
              if (result.thumbnail) res.setHeader('X-Photo-Quality', 'thumbnail');
              return res.end(req.method === 'HEAD' ? undefined : result.data);
            }
            try { await fs.access(path.join(store.publicRoot, url.pathname.slice(1))); return next(); }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
            const controller = new AbortController();
            res.once('close', () => { if (!res.writableEnded) controller.abort(); });
            const response = await fetch(MEDIA_BASE_URL + url.pathname.slice(1) + url.search, {
              method: req.method, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60000)])
            });
            res.statusCode = response.status;
            for (const name of ['content-type', 'content-length']) if (response.headers.has(name)) res.setHeader(name, response.headers.get(name));
            res.setHeader('Cache-Control', 'no-store');
            if (req.method === 'HEAD' || !response.body) return res.end();
            return Readable.fromWeb(response.body).on('error', () => res.destroy()).pipe(res);
          } catch (error) { if (!res.headersSent) res.statusCode = error.status || 502; return res.end(); }
        }
        if (!url.pathname.startsWith('/__local/')) return next();
        const send = async (status, value) => {
          if (primary && editing && status < 400 && url.pathname.startsWith('/__local/review/')) {
            try { await offline.beforePublish(); }
            catch (error) { throw new UserError('修改已保存到 NAS，但本地副本尚未同步。请保持 NAS 连接并重试。' + error.message, 503); }
          }
          res.statusCode = status; res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store'); res.end(JSON.stringify(value));
        };
        let editing = false;
        try {
          if (!isLocalRequest(req)) throw new UserError('本地编辑器仅接受当前电脑上的请求。', 403);
          const segments = url.pathname.slice('/__local/'.length).split('/');
          const [resource, id, name] = segments;
          if (resource === 'cache' && id === 'status' && req.method === 'GET') return await send(200, offline ? await offline.status() : await cache.status());
          if (resource === 'draft-media' && req.method === 'GET') {
            if (!ID_PATTERN.test(id || '') || !['thumbnail.webp', 'preview.webp', 'display.webp', 'depth.webp'].includes(name) || segments.length !== 3) throw new UserError('文件不存在。', 404);
            const bytes = offline ? (await offline.media(id, name, true)).data : await fs.readFile(path.join(store.localRoot, 'draft-media', id, name));
            res.setHeader('Content-Type', 'image/webp'); res.setHeader('Cache-Control', 'no-store'); return res.end(bytes);
          }
          if (req.headers['x-local-editor-token'] !== token) throw new UserError('本地编辑会话已过期，请刷新页面。', 403);
          if (resource === 'cache') {
            if (offline) throw new UserError('照片缓存现在由编辑器自动管理。', 409);
            if (await publication.publishing()) throw new UserError('正在上线，请等待照片同步完成。', 423);
            if (writes) throw new UserError('正在保存或生成照片，请等待完成后再处理缓存。', 423);
            if (id === 'download' && req.method === 'POST') return await send(200, await cache.download());
            if (id === 'photos' && req.method === 'DELETE') return await send(200, await cache.clear());
            throw new UserError('照片缓存操作不存在。', 404);
          }
          if (resource === 'release') {
            if (offline && (id === 'account' && req.method === 'GET' || id === 'login' && req.method === 'POST')) {
              if (await publication.publishing()) throw new UserError('正在上线，请等待完成。', 423);
              const run = args => promisify(execFile)(process.execPath, args, { cwd: root, timeout: id === 'login' ? 180000 : 35000 });
              if (id === 'login') {
                login ||= run(['node_modules/wrangler/bin/wrangler.js', 'login', '--scopes',
                  'account:read', 'user:read', 'workers:write', 'workers_scripts:write', 'workers_routes:write', 'd1:write', 'zone:read'])
                  .catch(() => { throw new UserError('Cloudflare 授权未完成，请重试。', 409); })
                  .finally(() => { login = null; });
                await login;
              }
              const authenticated = await run(['scripts/media-deploy.mjs', '--auth-check']).then(() => true, () => false);
              return await send(200, { authenticated });
            }
            if (id === 'status' && req.method === 'GET') {
              if (offline && !(await offline.status()).connected) return await send(200, { publication: await publication.snapshot(), plan: null, problem: '连接 NAS 后可以上线。' });
              return await send(200, await publication.status());
            }
            if (id === 'start' && req.method === 'POST') {
              if (cache.isBusy() || writes) throw new UserError('正在处理本地照片，请等待完成后再上线。', 423);
              if (offline) {
                await cache.requireConnected();
                const view = await offline.state();
                if (view.pending.length || view.pendingBuildings.length) throw new UserError('请先把全部修改保存到 NAS。', 409);
              }
              return await send(202, await publication.start());
            }
            throw new UserError('上线操作不存在。', 404);
          }
          if (req.method !== 'GET' && await publication.publishing()) throw new UserError('正在上线，请等待完成后再修改内容。', 423);
          if (req.method !== 'GET' && cache.isBusy()) throw new UserError('正在下载或清理照片，请等待完成后再编辑。', 423);
          if (req.method !== 'GET' && syncing) throw new UserError('正在保存到 NAS，请稍后再修改。', 423);
          if (req.method !== 'GET') { editing = true; writes++; }
          if (offline && resource === 'changes' && req.method === 'PUT') return await send(200, await offline.edit(JSON.parse((await body(req, 8 * 1024 * 1024)).toString())));
          if (offline && resource === 'sync' && req.method === 'POST') {
            if (writes > 1) throw new UserError('请等待本地修改保存完成。', 423);
            syncing = true;
            try { return await send(200, await offline.save(JSON.parse((await body(req, 1024 * 1024)).toString()))); }
            finally { syncing = false; }
          }
          if (resource === 'review') {
            if (offline && req.method !== 'GET') await offline.beforePublish();
            if (id === 'config' && req.method === 'GET') return await send(200, await review.config());
            if (id === 'config' && req.method === 'PUT') return await send(200, await review.configure(JSON.parse((await body(req,8192)).toString())));
            if (id === 'list' && req.method === 'GET') return await send(200, await review.list(url.searchParams.get('before') || ''));
            if (!ID_PATTERN.test(id || '') || req.method !== 'POST') throw new UserError('审核操作不存在。',404);
            const value = JSON.parse((await body(req,65536)).toString() || '{}');
            if (name === 'import') return await send(200, await review.importSubmission(id));
            if (name === 'approve') return await send(200, await review.approve(id,value.photo,value.revision));
            if (name === 'reject') return await send(200, await review.reject(id,value.reason || ''));
            throw new UserError('审核操作不存在。',404);
          }
          if (resource === 'state' && req.method === 'GET') return await send(200, { ...await (offline || store).state(), reviewImports: await localReview.imports() });
          if (resource === 'import-package' && req.method === 'POST') return await send(201, await importPhotoPackage(inputStore, await body(req, MAX_PACKAGE_BYTES)));
          if (resource === 'import' && req.method === 'POST') {
            const draft = await inputStore.importPhoto(await body(req, MAX_UPLOAD));
            let filename = '';
            try { filename = decodeURIComponent(req.headers['x-photo-filename'] || ''); } catch {}
            if (filename) draft.title = path.basename(filename).replace(/\.[^.]+$/, '').slice(0, 160) || '未命名照片';
            await inputStore.updateDraft(draft.id, draft);
            return await send(201, { photo: draft });
          }
          if (resource === 'buildings' && req.method === 'PUT') {
            const input = JSON.parse((await body(req, 1024 * 1024)).toString());
            if (offline) return await send(200, await offline.edit({ ...input, buildings: input.overrides }));
            await store.updateBuildings(input.overrides, input.revision); return await send(200, { ok: true });
          }
          if (resource === 'photo' && name === 'depth' && segments.length === 3 && ID_PATTERN.test(id || '')) {
            const revisionValue = url.searchParams.has('revision') ? Number(url.searchParams.get('revision')) : undefined;
            if (offline && ['PUT', 'DELETE', 'POST'].includes(req.method)) {
              const bytes = req.method === 'PUT' ? await body(req, MAX_DEPTH_BYTES) : req.method === 'DELETE' ? null : undefined;
              return await send(200, await offline.depth(id, bytes, revisionValue, url.searchParams.has('sequence') ? Number(url.searchParams.get('sequence')) : undefined));
            }
            if (req.method === 'PUT') return await send(200, { photo: await store.setPhotoDepth(id, await body(req, MAX_DEPTH_BYTES), revisionValue) });
            if (req.method === 'DELETE') return await send(200, { photo: await store.setPhotoDepth(id, null, revisionValue) });
            if (req.method === 'POST') return await send(200, { photo: await store.generatePhotoDepth(id, revisionValue) });
          }
          if (!ID_PATTERN.test(id || '') || segments.length !== 2) throw new UserError('请求地址不正确。', 404);
          const input = req.method === 'GET' ? {} : JSON.parse((await body(req, 1024 * 1024)).toString() || '{}');
          if (offline) {
            if (resource === 'photo' && req.method === 'DELETE') return await send(200, await offline.remove(id, input));
            if (resource === 'restore' && req.method === 'POST') return await send(200, await offline.remove(id, input, true));
            if (resource === 'photo' && req.method === 'PUT') return await send(200, await offline.edit({ ...input, photos: [input.photo] }));
            throw new UserError('请刷新编辑器后使用“保存到 NAS”统一提交修改。', 409);
          }
          if (resource === 'draft' && req.method === 'PUT') return await send(200, { photo: await store.updateDraft(id, input.photo) });
          if (resource === 'publish' && req.method === 'POST') return await send(200, { photo: await store.publish(id, input.revision) });
          if (resource === 'photo' && req.method === 'PUT') return await send(200, { photo: await store.updatePhoto(id, input.photo, input.revision) });
          if (resource === 'photo' && req.method === 'DELETE') { await store.removePhoto(id, input.revision); return await send(200, { ok: true }); }
          if (resource === 'restore' && req.method === 'POST') { await store.restorePhoto(id, input.revision); return await send(200, { ok: true }); }
          throw new UserError('操作不存在。', 404);
        } catch (error) {
          if (error.code === 'ENOENT') return await send(404, { error: '找不到文件，请重新导入照片。' });
          if (error instanceof SyntaxError) return await send(400, { error: '内容格式不正确。' });
          if (!(error instanceof UserError)) server.config.logger.error(String(error.stack || error));
          send(error.status || 500, { error: error instanceof UserError ? error.message : '保存失败，现有内容已保留，请重试。' });
        } finally { if (editing) writes--; }
      });
    }
  };
}
