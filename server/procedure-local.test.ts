import { expect, test } from 'bun:test';
import { localProcedure } from './procedure-local';

test('local inference sends only two messages and refuses redirects, tools and truncated answers', async () => {
  for (const port of ['0', '65536', 'localhost', '80/path', '-1']) expect(localProcedure(port)).toBeUndefined();
  const calls: any[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      calls.push({ path: new URL(req.url).pathname, auth: req.headers.get('authorization'), body: await req.json() });
      const n = calls.length;
      if (n === 2) return Response.redirect(new URL('/other', req.url));
      return Response.json({
        choices: [
          {
            finish_reason: n === 3 ? 'length' : 'stop',
            message: { role: 'assistant', content: 'Ответ', tool_calls: n === 4 ? [{}] : undefined },
          },
        ],
        usage: { prompt_tokens: 2, completion_tokens: 1 },
      });
    },
  });
  try {
    const call = localProcedure(String(server.port))!;
    const input = {
      model: 'personal-profile',
      systemPrompt: 'Задание',
      text: 'Пример',
      signal: AbortSignal.timeout(5000),
    };
    expect(await call(input)).toEqual({ text: 'Ответ', input: 2, output: 1 });
    for (let i = 0; i < 3; i++) await expect(call(input)).rejects.toThrow();
    expect(calls).toHaveLength(4);
    expect(calls[0]).toEqual({
      path: '/v1/chat/completions',
      auth: null,
      body: {
        model: 'procedure',
        stream: false,
        max_tokens: 2048,
        temperature: 0,
        messages: [
          { role: 'system', content: 'Задание' },
          { role: 'user', content: 'Пример' },
        ],
      },
    });
  } finally {
    server.stop(true);
  }
});
