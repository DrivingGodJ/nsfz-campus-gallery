import { useRef, useState } from 'react';
import type { BuildingOverride, EditorState, Photo } from './types';

const prefix = 'nsfz:pending:';
type Edit = { photo: Photo } | { building: BuildingOverride };
type Entry = { revision: number; edit: Edit };

// Persist the last keystroke synchronously, then coalesce slider/input events
// into durable local journal writes. A NAS commit drains this queue first.
export function useLocalEdits(api: (route: string, method: string, input: unknown) => Promise<{ sequence: number }>, onError: (error: string) => void) {
  const version = useRef({ revision: 0, sequence: 0 });
  const queue = useRef(new Map<string, Entry>());
  const writing = useRef<Promise<void> | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const [pending, setPending] = useState<string[]>([]);
  const [writingLocal, setWriting] = useState(false);
  const flush = async () => {
    window.clearTimeout(timer.current);
    if (writing.current) await writing.current;
    if (!queue.current.size) return;
    const drain = async () => {
      while (queue.current.size) {
        const batch = [...queue.current];
        const photos = [], buildings: Record<string, BuildingOverride> = {};
        for (const [id, { revision, edit }] of batch) {
          if (revision !== version.current.revision) throw new Error('本地暂存与当前目录版本不同，修改已保留，请核对后重新编辑。');
          if ('photo' in edit) photos.push(edit.photo);
          else buildings[id] = edit.building;
        }
        const result = await api('changes', 'PUT', { ...version.current, photos, buildings });
        version.current.sequence = result.sequence;
        for (const [id, entry] of batch) if (queue.current.get(id) === entry) {
          queue.current.delete(id);
          localStorage.removeItem(prefix + id);
        }
      }
    };
    writing.current = drain();
    try { await writing.current; }
    finally { writing.current = null; setWriting(queue.current.size > 0); }
  };
  const stage = (id: string, edit: Edit) => {
    const entry = { revision: version.current.revision, edit };
    queue.current.set(id, entry);
    try { localStorage.setItem(prefix + id, JSON.stringify(entry)); }
    catch { onError('本机暂存空间不足，请等待本地写入完成后再退出。'); }
    setPending(ids => ids.includes(id) ? ids : [...ids, id]);
    setWriting(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => void flush().catch(e => onError(e.message)), 120);
  };
  const load = (view: EditorState) => {
    version.current = { revision: view.site.revision, sequence: view.sequence || 0 };
    setPending([...(view.pending || []), ...(view.pendingBuildings || [])]);
  };
  const recover = async (view: EditorState) => {
    load(view);
    if (view.storage !== 'nas') return false;
    // Older editor versions kept one private draft per photo in the browser.
    // Move it into the batch once, without replacing a newer journal entry.
    const legacy: string[] = [];
    for (const p of [...view.site.photos, ...view.drafts]) {
      const key = 'nsfz:edit:' + p.id;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      if (!view.pending?.includes(p.id) && !localStorage.getItem(prefix + p.id)) {
        let photo: Photo;
        try { photo = JSON.parse(raw); } catch { continue; }
        if (photo?.id !== p.id) continue;
        queue.current.set(p.id, { revision: view.site.revision, edit: { photo } });
      }
      legacy.push(key);
    }
    for (const key of Object.keys(localStorage).filter(k => k.startsWith(prefix))) {
      const entry = JSON.parse(localStorage.getItem(key)!) as Entry;
      queue.current.set(key.slice(prefix.length), entry);
    }
    const changed = queue.current.size > 0;
    if (changed) {
      setWriting(true);
      await flush();
    }
    for (const key of legacy) localStorage.removeItem(key);
    return changed;
  };
  return { stage, flush, load, recover, pending, writingLocal, version: () => version.current };
}
