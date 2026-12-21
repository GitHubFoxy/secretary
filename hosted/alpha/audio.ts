// Bun can reframe a forwarded ReadableStream as chunked. The Host checks
// Content-Length before reading audio, so forward the exact bounded bytes.
export async function audioBody(request: Request) {
  const size = Number(request.headers.get('content-length'));
  if (!Number.isSafeInteger(size) || size <= 0 || size > 20 * 1024 * 1024) {
    return new Response('Запись слишком большая или неизвестной длины', { status: 413 });
  }
  const bytes = await request.arrayBuffer();
  return bytes.byteLength === size ? bytes : new Response('Неполная запись', { status: 400 });
}
