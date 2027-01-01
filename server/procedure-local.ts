import { request } from 'node:http';
import type { IsolatedProcedure } from './harness';

// Dedicated single-model llama-server. No HTTP proxy, redirects, CLI profile or tool loop.
export function localProcedure(port?: string): IsolatedProcedure | undefined {
  if (!port || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) return;
  return async ({ systemPrompt, text, signal }) => {
    const body = JSON.stringify({
      model: 'procedure',
      stream: false,
      max_tokens: 2048,
      temperature: 0,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: text },
      ],
    });
    const data = await new Promise<Buffer>((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          method: 'POST',
          path: '/v1/chat/completions',
          agent: false,
          signal,
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('error', reject);
          if (res.statusCode !== 200) {
            res.destroy();
            reject(Error('Локальная модель недоступна'));
            return;
          }
          res.on('data', (chunk) => {
            size += chunk.length;
            if (size > 65536) res.destroy(Error('Слишком большой ответ'));
            else chunks.push(chunk);
          });
          res.on('end', () => resolve(Buffer.concat(chunks)));
        },
      );
      req.on('error', reject);
      req.end(body);
    });
    const { choices, usage } = JSON.parse(data.toString());
    const choice = choices?.[0],
      message = choice?.message;
    if (
      !Array.isArray(choices) ||
      choices.length !== 1 ||
      choice?.finish_reason !== 'stop' ||
      message?.role !== 'assistant' ||
      message.tool_calls?.length ||
      message.function_call ||
      typeof message.content !== 'string' ||
      !Number.isSafeInteger(usage?.prompt_tokens) ||
      usage.prompt_tokens < 0 ||
      !Number.isSafeInteger(usage.completion_tokens) ||
      usage.completion_tokens < 0 ||
      usage.completion_tokens > 2048
    )
      throw Error('Некорректный ответ локальной модели');
    return { text: message.content, input: usage.prompt_tokens, output: usage.completion_tokens };
  };
}
