import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_UPLOAD_BYTES, planResourceUploads, useResourceUpload } from '../../src/web/state/resource-upload';

afterEach(() => {
  vi.unstubAllGlobals();
  useResourceUpload.setState({ running: false, applying: false, pendingBatchId: null });
  useResourceUpload.getState().clear();
});
const success = () => new Response(JSON.stringify({ ok: true, message: '已加入', errors: [] }), { status: 200 });
const uploadCalls = (fetcher: ReturnType<typeof vi.fn>) => fetcher.mock.calls.filter(([url]) => String(url).includes('/upload?'));
function mockBatchFetch(upload = vi.fn().mockImplementation(() => Promise.resolve(success())), finish = vi.fn().mockImplementation(() => Promise.resolve(success()))) {
  let batch = 0;
  const fetcher = vi.fn((url: string) => {
    if (url.includes('/batch?')) return Promise.resolve(new Response(JSON.stringify({ ok: true, batchId: `test-${++batch}` })));
    if (url.endsWith('/finish')) return finish(url);
    return upload(url);
  });
  vi.stubGlobal('fetch', fetcher);
  return { fetcher, upload, finish };
}

describe('resource folder upload queue', () => {
  it('filters unrelated files, orders relative paths and skips oversized resources', () => {
    const a = new File(['x'], 'a.JAR');
    Object.defineProperty(a, 'webkitRelativePath', { value: 'mods/nested/a.JAR' });
    const large = new File(['x'], 'large.zip');
    Object.defineProperty(large, 'size', { value: MAX_UPLOAD_BYTES + 1 });
    const zhJson = new File(['{}'], 'zh_cn.json');
    const cfgJson = new File(['{}'], 'config.json');
    const plan = planResourceUploads([a, new File(['x'], 'notes.txt'), large, zhJson, cfgJson]);
    expect(plan.ignored).toBe(2);
    expect(plan.entries.map((e) => e.path)).toEqual(['large.zip', 'mods/nested/a.JAR', 'zh_cn.json']);
    expect(plan.entries[0]!.status).toBe('skipped');
  });

  it('marks empty mods as discarded instead of failed so they do not prompt for retry', async () => {
    const upload = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, discarded: true, message: 'api-only.jar 不含贴图和语言文件，已自动丢弃', errors: [] }), { status: 200 }))
      .mockImplementation(() => Promise.resolve(success()));
    const { fetcher } = mockBatchFetch(upload);
    useResourceUpload.getState().select([new File(['a'], 'api-only.jar'), new File(['b'], 'b.jar')]);
    await useResourceUpload.getState().start(null, '共享材质库');
    expect(useResourceUpload.getState().entries.map((e) => e.status)).toEqual(['discarded', 'done']);
    expect(useResourceUpload.getState().entries[0]!.message).toContain('自动丢弃');
    expect(uploadCalls(fetcher)).toHaveLength(2);
  });

  it('waits for each import, applies completed files on stop and preserves the destination on resume', async () => {
    let release!: (response: Response) => void;
    const upload = vi.fn().mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve; })).mockImplementation(() => Promise.resolve(success()));
    const { fetcher, finish } = mockBatchFetch(upload);
    useResourceUpload.getState().select([new File(['a'], 'a.jar'), new File(['b'], 'b.jar')]);
    const first = useResourceUpload.getState().start('instance-a', '原来的独立材质');
    await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    useResourceUpload.getState().stop();
    release(success());
    await first;
    expect(useResourceUpload.getState().entries.map((e) => e.status)).toEqual(['done', 'pending']);
    expect(finish).toHaveBeenCalledTimes(1);
    await useResourceUpload.getState().start('instance-b', '别的实例');
    expect(uploadCalls(fetcher)[1]![0]).toContain('instanceId=instance-a');
    expect(uploadCalls(fetcher)[1]![0]).toContain('batchId=test-2');
    expect(useResourceUpload.getState().entries.every((e) => e.status === 'done')).toBe(true);
    expect(finish).toHaveBeenCalledTimes(2);
  });

  it('keeps going after a failed file and retries only failures', async () => {
    const upload = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, errors: ['资源损坏'] }), { status: 422 })).mockImplementation(() => Promise.resolve(success()));
    const { fetcher } = mockBatchFetch(upload);
    useResourceUpload.getState().select([new File(['a'], 'a.jar'), new File(['b'], 'b.jar')]);
    await useResourceUpload.getState().start(null, '共享材质库');
    expect(useResourceUpload.getState().entries.map((e) => e.status)).toEqual(['error', 'done']);
    expect(useResourceUpload.getState().entries[0]!.message).toBe('资源损坏');
    await useResourceUpload.getState().start(null, '共享材质库');
    expect(uploadCalls(fetcher)).toHaveLength(3);
    expect(useResourceUpload.getState().entries.every((e) => e.status === 'done')).toBe(true);
  });

  it('refuses an older backend before sending any files', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetcher);
    useResourceUpload.getState().select([new File(['a'], 'a.jar'), new File(['b'], 'b.jar')]);
    await useResourceUpload.getState().start(null, '共享材质库');
    expect(uploadCalls(fetcher)).toHaveLength(0);
    expect(useResourceUpload.getState().entries.map((e) => e.status)).toEqual(['pending', 'pending']);
    expect(useResourceUpload.getState().error).toContain('新版入口');
  });

  it.each(['network', 'other-batch'])('retries an unconfirmed final application without re-uploading files (%s)', async (mode) => {
    const finish = vi.fn().mockImplementationOnce(() => mode === 'network' ? Promise.reject(new Error('network interrupted')) : Promise.resolve(new Response(JSON.stringify({ ok: true, pending: true }), { status: 202 }))).mockImplementation(() => Promise.resolve(success()));
    const { upload } = mockBatchFetch(undefined, finish);
    useResourceUpload.getState().select([new File(['a'], 'a.jar')]);
    await useResourceUpload.getState().start(null, '共享材质库');
    expect(useResourceUpload.getState().pendingBatchId).toBe('test-1');
    expect(useResourceUpload.getState().error).toContain('尚未确认');
    await useResourceUpload.getState().start(null, '共享材质库');
    expect(upload).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledTimes(2);
    expect(useResourceUpload.getState().pendingBatchId).toBeNull();
  });
});
