import { expect, test } from 'bun:test';
import { audioBody } from './audio';

test('Gateway forwards the exact WAV bytes with a known length', async () => {
  const wav = new Uint8Array([82, 73, 70, 70, 0, 255]);
  const host = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    return Response.json([request.headers.get('content-length'), ...new Uint8Array(await request.arrayBuffer())]);
  }});
  try {
    const body = await audioBody(new Request(host.url, {
      method: 'POST', headers: { 'content-length': String(wav.length) }, body: wav,
    }));
    if (body instanceof Response) throw Error('valid recording rejected');
    const result = await fetch(host.url, { method: 'POST', body });
    expect(await result.json()).toEqual([String(wav.length), ...wav]);
  } finally { host.stop(true); }
});

test('rejects missing, invalid, oversized and truncated recordings', async () => {
  for (const [size, status] of [['', 413], ['NaN', 413], ['0', 413], ['20971521', 413], ['4', 400]] as const) {
    const result = await audioBody(new Request('https://example.test/voice', {
      method: 'POST', headers: size ? { 'content-length': size } : {}, body: 'abc',
    }));
    expect(result instanceof Response && result.status).toBe(status);
  }
});
