export type McpResult = {
  type: 'mcpResult'; turnId: string; requestId: string; status: number; body: string;
};

export function nodeProxy(turnId: string, send: (frame: object) => void) {
  const token = crypto.randomUUID();
  const pending = new Map<string, (response: Response) => void>();
  let closed = false;
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0, idleTimeout: 0,
    async fetch(req, server) {
      if (req.headers.get('host') !== `127.0.0.1:${server.port}` || req.headers.has('origin'))
        return new Response(null, { status: 403 });
      if (req.method !== 'POST' || new URL(req.url).pathname !== '/mcp') return new Response(null, { status: 405 });
      if (req.headers.get('authorization') !== `Bearer ${token}`) return new Response(null, { status: 401 });
      const body = await req.json().catch(() => null);
      if (!body || typeof body !== 'object' || Array.isArray(body)) return new Response(null, { status: 400 });
      if (closed || req.signal.aborted) return new Response(null, { status: 503 });
      const requestId = crypto.randomUUID();
      const { promise, resolve } = Promise.withResolvers<Response>();
      pending.set(requestId, resolve);
      const cancel = () => resolve(new Response(null, { status: 503 }));
      req.signal.addEventListener('abort', cancel);
      try {
        send({ type: 'mcp', turnId, requestId, body });
        return await promise;
      } finally {
        pending.delete(requestId);
        req.signal.removeEventListener('abort', cancel);
      }
    },
  });
  return {
    mcpUrl: `http://127.0.0.1:${server.port}/mcp`, mcpToken: token,
    result(frame: McpResult) {
      if (frame.turnId !== turnId) return;
      pending.get(frame.requestId)?.(new Response(frame.body || null, {
        status: frame.status, headers: { 'Content-Type': 'application/json' },
      }));
    },
    close() {
      closed = true;
      for (const resolve of pending.values()) resolve(new Response(null, { status: 503 }));
      return server.stop(true);
    },
  };
}
