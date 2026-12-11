/** Shared action errors and abortable delays; independent of the game connection. */
export class ActionError extends Error {
  constructor(msg: string, public code: 'abort' | 'timeout' | 'rejected' | 'blocked' | 'unknown' | 'invalid' = 'rejected') { super(msg); }
}

export function abortReasonError(signal?: AbortSignal, fallback = '已中止'): ActionError {
  const r = signal?.reason;
  if (r instanceof ActionError) return r;
  if (r instanceof Error && r.message) return new ActionError(r.message, 'abort');
  if (typeof r === 'string' && r.trim()) return new ActionError(r.trim(), 'abort');
  return new ActionError(fallback, 'abort');
}

function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((res, rej) => {
    if (signal?.aborted) return rej(abortReasonError(signal));
    const t = setTimeout(() => { signal?.removeEventListener('abort', on); res(); }, ms);
    const on = () => { clearTimeout(t); rej(abortReasonError(signal)); };
    signal?.addEventListener('abort', on, { once: true });
  });
}
export { sleep };

