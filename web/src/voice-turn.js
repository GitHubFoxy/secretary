export async function isTurnComplete(wav, send = fetch, signal) {
  try {
    if (signal?.aborted) return false;
    const timeout = AbortSignal.timeout(2000);
    const response = await send('/voice/turn', {method:'POST', headers:{'Content-Type':'audio/wav'}, body:wav, signal:signal ? AbortSignal.any([signal, timeout]) : timeout});
    if (!response.ok) return true;
    return (await response.json()).complete !== false;
  } catch { return !signal?.aborted; }
}
