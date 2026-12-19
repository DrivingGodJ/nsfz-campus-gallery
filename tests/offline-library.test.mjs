import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { createNASCacheService } from '../server/nas-cache.mjs';
import { createOfflineLibrary } from '../server/offline-library.mjs';
import { photoCache } from '../server/photo-cache.mjs';
import { createStore, writeJSON } from '../server/storage.mjs';
import { adoptDownload } from '../server/legacy-photo-cache.mjs';

const id = () => crypto.randomUUID();
const small = () => sharp({ create: { width: 48, height: 32, channels: 3, background: 'green' } }).jpeg().toBuffer();
const write = async (file, data) => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, data); };
async function temp(t, close) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'offline-gallery-'));
  t.after(async () => { await close?.(); await fs.rm(root, { recursive: true, force: true }); });
  return root;
}
async function library(t) {
  const sessions = [];
  const base = await temp(t, () => Promise.all(sessions.map(e=>e.close()))), root = path.join(base, 'editor'), gallery = path.join(base, 'nsfz-campus-gallery');
  const map = { boundary: [[0,0],[100,0],[100,100],[0,100]], buildings: [{id:'hall'}], features: [] };
  const photo = title => {
    const key = id();
    return { id:key, title, description:'', floor:0, position:{x:10,z:12}, heading:0, pitch:0, placed:true, capturedAt:'', width:48,height:32,
      files:{thumbnail:'media/'+key+'/thumbnail.webp',display:'media/'+key+'/display.webp',download:'media/'+key+'/download.jpg'} };
  };
  const site = {schemaVersion:1, revision:3, photos:[photo('One'),photo('Two')],buildingOverrides:{}};
  await writeJSON(path.join(root,'.local/nas-library.json'),{version:1,downloaded:false});
  await writeJSON(path.join(gallery,'public/data/site.json'),site);
  await writeJSON(path.join(gallery,'public/data/campus.json'),map);
  await writeJSON(path.join(gallery,'.local/drafts.json'),[]);
  await write(path.join(gallery,'.git/HEAD'),'ref: refs/heads/main');
  for(const p of site.photos) for(const f of Object.values(p.files)) await write(path.join(gallery,'public',f),Buffer.from(f));
  let online=true, checks=0, dropAfter=Infinity;
  const nas = createNASCacheService(root,{archiveRoot:base,isConnected:async()=>online && ++checks<=dropAfter});
  const open=async()=>{const session=await createOfflineLibrary(root,gallery,nas,{generateDepth:small});sessions.push(session);return session;};
  const editor=await open();

  return { editor,open,root,gallery,site,store:createStore(gallery),disconnect:()=>{online=false;},reconnect:()=>{online=true;dropAfter=Infinity;},interrupt:()=>{dropAfter=checks+5;} };
}
test('LRU evicts the least recently opened rendition and reserves thumbnails across restarts', async t=>{
  const root=await temp(t), a={id:id()},b={id:id()},c={id:id()};
  const cache=await photoCache(root,{limit:9});
  await cache.put(a,'thumbnail.webp',Buffer.from('a'));
  await cache.put(a,'display.webp',Buffer.from('aaaa'));
  await cache.put(b,'display.webp',Buffer.from('bbbb'));
  await new Promise(resolve=>setTimeout(resolve,5));
  await cache.read(a,'display.webp');
  await Promise.all([cache.put(c,'display.webp',Buffer.from('cccc')),cache.put(c,'display.webp',Buffer.from('cccc'))]);
  assert.equal(cache.status().bytes,9);
  assert.equal(await cache.read(b,'display.webp'),undefined);
  assert.equal(await cache.put(b,'download.jpg',Buffer.alloc(10)),false);
  const reopened=await photoCache(root,{limit:9});
  assert.equal((await reopened.read(a,'thumbnail.webp')).toString(),'a');
  assert.equal((await reopened.read(a,'display.webp')).toString(),'aaaa');
  assert.equal(reopened.status().bytes,9);
  await assert.rejects(cache.read({id:'../escape'},'display.webp'));
});
test('offline restart retains edits, depth, imported originals and deletion until one explicit commit',async t=>{
  const {editor,open,site,store,disconnect,reconnect,gallery,root}=await library(t);
  const [a,b]=site.photos;
  await editor.media(a.id,'display.webp');
  disconnect();
  const bytes=await small();
  const draft=await editor.imports.importPhoto(bytes);
  await editor.edit({revision:3,sequence:0,photos:[{...a,title:'Edited'},{...draft,title:'New',placed:true,position:{x:1,z:1}}],buildings:{hall:{name:'Hall',floorHeight:3,floors:2}}});
  await editor.depth(a.id,bytes,3,1);
  await editor.remove(b.id,{revision:3,sequence:2});
  assert.equal((await store.state()).site.photos.length,2);
  await editor.close();
  const reopened=await open();
  const staged=await reopened.state();
  assert.equal(staged.connected,false);
  assert.equal(staged.site.photos.length,1);assert.equal(staged.site.photos[0].title,'Edited');
  assert.equal(staged.drafts[0].title,'New');assert.equal(staged.pending.length,3);
  assert.equal((await reopened.media(a.id,'display.webp')).data.toString(),a.files.display);
  assert.ok((await reopened.media(a.id,'depth.webp')).data.length);
  await assert.rejects(reopened.save({revision:3,sequence:3}),/NAS 未连接/);
  reconnect();
  await reopened.save({revision:3,sequence:3});
  const saved=await store.state();
  assert.equal(saved.site.revision,4);assert.deepEqual(saved.site.photos.map(p=>p.title),['Edited','New']);
  assert.equal(saved.site.buildingOverrides.hall.floors,2);
  assert.equal(saved.drafts.length,0);
  assert.deepEqual(await fs.readFile(path.join(gallery,'.local/originals',draft.id,'source.jpeg')),bytes);
  assert.ok((await fs.stat(path.join(gallery,'public',saved.site.photos[0].files.depth))).size);
  assert.equal(JSON.parse(await fs.readFile(path.join(gallery,'.local/removed',b.id+'.json'))).photo.id,b.id);
  assert.equal((await reopened.state()).pending.length,0);
  await assert.rejects(fs.access(path.join(root,'.local/offline/.local/originals',draft.id)),{code:'ENOENT'});
});
test('a stale window, conflicting NAS edit or invalid title cannot silently overwrite any part of a batch',async t=>{
  const {editor,site,store}=await library(t);
  const [a,b]=site.photos;
  await editor.edit({revision:3,sequence:0,photos:[{...a,title:'local'},{...b,title:''}]});
  await assert.rejects(editor.edit({revision:3,sequence:0,photos:[a]}),{status:409});
  await assert.rejects(editor.save({revision:3,sequence:1}),/标题/);
  assert.equal((await store.state()).site.revision,3);
  await editor.edit({revision:3,sequence:1,photos:[{...b,title:'fixed'}]});
  await store.updatePhoto(a.id,{...a,title:'other editor'},3);
  await assert.rejects(editor.save({revision:3,sequence:2}),{status:409});
  assert.deepEqual((await store.state()).site.photos.map(p=>p.title),['other editor','Two']);
  assert.equal((await editor.state()).site.photos[0].title,'local');
});
test('undo, unrelated NAS edits and interrupted transfer preserve the original and do not duplicate imports',async t=>{
  const {editor,site,store,interrupt,reconnect}=await library(t);
  const [a,b]=site.photos;
  await editor.remove(b.id,{revision:3,sequence:0});
  await editor.remove(b.id,{revision:3,sequence:1},true);
  const draft=await editor.imports.importPhoto(await small());
  await editor.edit({revision:3,sequence:2,photos:[{...a,title:'local'},{...draft,placed:true,position:{x:2,z:1}}]});
  await store.updatePhoto(b.id,{...b,title:'remote'},3);
  interrupt();
  await assert.rejects(editor.save({revision:3,sequence:3}),/NAS 未连接/);
  assert.equal((await editor.state()).drafts.length,1);
  reconnect();
  await editor.save({revision:3,sequence:3});
  assert.deepEqual((await store.state()).site.photos.map(p=>p.title),['local','remote','未命名照片']);
});
test('unplaced drafts can sync privately then be placed and published without downloading their originals',async t=>{
  const {editor,store,gallery}=await library(t);
  const draft=await editor.imports.importPhoto(await small());
  await editor.save({revision:3,sequence:0});
  assert.equal((await store.state()).drafts.length,1);
  await editor.edit({revision:3,sequence:1,photos:[{...draft,placed:true,position:{x:2,z:3}}]});
  await editor.save({revision:3,sequence:2});
  assert.equal((await store.state()).drafts.length,0);
  assert.ok((await fs.stat(path.join(gallery,'public',draft.files.download))).size);
});
test('legacy import never removes an unverified or changed original',async t=>{
  const root=await temp(t), key=id(), pathA='.local/originals/'+key+'/source.jpeg',file='public/media/'+key+'/thumbnail.webp';
  const bytes=Buffer.from('verified'), hash=crypto.createHash('sha256').update(bytes).digest('hex');
  await writeJSON(path.join(root,'.local/nas-library.json'),{version:1,downloaded:true});
  await writeJSON(path.join(root,'public/data/site.json'),{photos:[{id:key,files:{thumbnail:file.slice(7)}}]});
  const archiveRoot=path.join(root,'archive'), pathB='.local/originals/'+id()+'/source.jpeg';
  await writeJSON(path.join(root,'.local/nas-cache.json'),{archiveRoot,downloadedAt:'now',files:[file,pathA,pathB].map(p=>({path:p,sha256:hash,bytes:bytes.length}))});
  await write(path.join(archiveRoot,'nsfz-campus-gallery',file),bytes);
  await write(path.join(root,pathB),bytes);
  await write(path.join(root,file),bytes);await write(path.join(root,pathA),'modified');
  const cache=await photoCache(root);
  const result=await adoptDownload(root,archiveRoot,cache,async()=>true);
  assert.equal(result.kept,2);assert.equal(result.files,1);
  assert.deepEqual(await fs.readFile(path.join(root,pathB)),bytes);
  assert.equal((await fs.readFile(path.join(root,pathA))).toString(),'modified');
  assert.deepEqual(await cache.read({id:key},'thumbnail.webp'),bytes);
});
