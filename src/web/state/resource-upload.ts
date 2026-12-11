import { create } from 'zustand';

export const MAX_UPLOAD_BYTES = 300 * 1024 * 1024;
export type UploadStatus = 'pending' | 'uploading' | 'done' | 'discarded' | 'error' | 'skipped';
export interface UploadEntry {
  id: number;
  file: File;
  path: string;
  status: UploadStatus;
  message?: string;
}

/** Directory pickers return every file; only supported resources are ever sent. */
export function planResourceUploads(files: File[]) {
  const isSupported = (name: string) => /\.(jar|zip|lang)$/i.test(name) || /^(zh_cn|en_us)\.json$/i.test(name);
  const supported = files.filter((file) => isSupported(file.name));
  supported.sort((a, b) => (a.webkitRelativePath || a.name).localeCompare(b.webkitRelativePath || b.name, 'en'));
  const entries: UploadEntry[] = supported.map((file, id) => ({
    id, file, path: file.webkitRelativePath || file.name,
    status: file.size > MAX_UPLOAD_BYTES ? 'skipped' : 'pending',
    ...(file.size > MAX_UPLOAD_BYTES ? { message: '超过单文件 300MB 上限' } : {}),
  }));
  return { entries, ignored: files.length - supported.length };
}

interface UploadState {
  entries: UploadEntry[];
  ignored: number;
  running: boolean;
  stopping: boolean;
  applying: boolean;
  error: string | null;
  pendingBatchId: string | null;
  target: string | null;
  targetInstanceId: string | null;
  select(files: File[]): void;
  start(instanceId: string | null, target: string): Promise<void>;
  stop(): void;
  clear(): void;
}

interface ImportResponse { ok?: boolean; error?: string; errors?: string[]; message?: string; batchId?: string; pending?: boolean; discarded?: boolean }
async function responseJson(response: Response): Promise<ImportResponse> {
  const outcome: ImportResponse = await response.json().catch(() => ({}));
  if (!response.ok || outcome.ok === false) {
    const message = outcome.error || outcome.errors?.join('；') || outcome.message || `请求失败 (${response.status})`;
    throw Object.assign(new Error(message), { status: response.status });
  }
  return outcome;
}

/** Lives outside the settings component so changing panels never loses an import queue. */
export const useResourceUpload = create<UploadState>((set, get) => ({
  entries: [], ignored: 0, running: false, stopping: false, applying: false, error: null,
  pendingBatchId: null, target: null, targetInstanceId: null,
  select(files) {
    if (get().running || get().pendingBatchId) return;
    set({ ...planResourceUploads(files), stopping: false, target: null, targetInstanceId: null, error: null });
  },
  clear() {
    if (!get().running && !get().pendingBatchId) set({ entries: [], ignored: 0, target: null, targetInstanceId: null, stopping: false, error: null });
  },
  stop() { if (get().running && !get().applying) set({ stopping: true }); },
  async start(instanceId, target) {
    if (get().running) return;
    const finish = async (batchId: string) => {
      set({ applying: true });
      const result = await responseJson(await fetch(`api/resources/batch/${encodeURIComponent(batchId)}/finish`, { method: 'POST' }));
      if (result.pending) throw new Error('其他导入批次尚未完成，完成后可重试应用');
      set({ pendingBatchId: null });
    };
    // A failed final response can be retried without re-uploading any files.
    const pending = get().pendingBatchId;
    if (pending) {
      set({ running: true, applying: true, error: null });
      try { await finish(pending); }
      catch (error) { set({ error: `更新画面尚未确认：${(error as Error).message}` }); }
      finally { set({ running: false, applying: false }); }
      return;
    }
    const todo = get().entries.filter((entry) => entry.status === 'pending' || entry.status === 'error');
    if (!todo.length) return;
    const destination = get().target !== null ? get().targetInstanceId : instanceId;
    set({ running: true, stopping: false, applying: false, error: null, target: get().target ?? target, targetInstanceId: destination });
    const update = (id: number, status: UploadStatus, message?: string) => set((s) => ({
      entries: s.entries.map((entry) => entry.id === id ? { ...entry, status, message } : entry),
    }));
    let batchId: string | null = null;
    try {
      const query = new URLSearchParams();
      if (destination) query.set('instanceId', destination);
      const batch = await responseJson(await fetch(`api/resources/batch?${query}`, { method: 'POST' }));
      if (typeof batch.batchId !== 'string') throw new Error('后端版本尚不支持稳定批量导入，请使用新版入口或重启后端后重试');
      batchId = batch.batchId;
      set({ pendingBatchId: batchId });
      for (const entry of todo) {
        if (get().stopping) break;
        update(entry.id, 'uploading');
        try {
          const uploadQuery = new URLSearchParams({ wait: '1', batchId });
          if (destination) uploadQuery.set('instanceId', destination);
          const outcome = await responseJson(await fetch(`api/resources/upload?${uploadQuery}`, {
            method: 'POST', body: entry.file,
            headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(entry.file.name) },
          }));
          if (typeof outcome.message !== 'string' || !Array.isArray(outcome.errors)) {
            set({ stopping: true });
            throw new Error('后端版本尚不支持批量导入结果，请重启后端后重试');
          }
          if (outcome.discarded) {
            update(entry.id, 'discarded', outcome.message || '不含贴图和语言文件，已自动丢弃');
          } else {
            update(entry.id, 'done', outcome.errors.length ? outcome.errors.join('；') : undefined);
          }
        } catch (error) {
          update(entry.id, 'error', (error as Error).message);
          if ((error as { status?: number }).status === 404 || /资源库最多/.test((error as Error).message)) set({ stopping: true, error: (error as Error).message });
        }
      }
    } catch (error) {
      set({ error: (error as Error).message });
    } finally {
      if (batchId) {
        try { await finish(batchId); }
        catch (error) { set({ error: `资源已保存，更新画面尚未确认：${(error as Error).message}` }); }
      }
      set({ running: false, applying: false });
    }
  },
}));
