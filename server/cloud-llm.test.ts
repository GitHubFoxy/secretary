import {afterEach, beforeEach, expect, spyOn, test} from 'bun:test';
import {generateCloud, llmCatalog} from './cloud-llm';
import {voiceEnv} from './voice-env';

const original = {...voiceEnv};
const model = 'google/gemini-3.5-flash-lite';
const qwen = 'qwen/qwen3.8-27b';
const endpoint = 'https://openrouter.ai/api/v1/chat/completions';
const headers = {'Content-Type':'text/event-stream; charset=utf-8'};
let controller: AbortController;
let output: string;
let reply: Response;
const intercept = () => spyOn(globalThis, 'fetch').mockImplementation(async () => reply);
let request: ReturnType<typeof intercept>;

beforeEach(() => {
  Object.assign(voiceEnv, {
    SECRETARY_CALL_KEY:'fake', SECRETARY_CALL_MODELS:model + ', ' + qwen + ',,' + model,
    SECRETARY_CALL_ENDPOINT:endpoint,
  });
  controller = new AbortController();
  output = '';
  request = intercept();
});
afterEach(() => {
  request.mockRestore();
  Object.assign(voiceEnv, original);
});

function generate(id = model, content = 'Привет') {
  return generateCloud(id, [{role:'user', content}], controller.signal, delta => { output += delta; });
}

function event(delta: object, finish_reason: string|null = null, id = model) {
  return 'data: ' + JSON.stringify({model:id, choices:[{index:0, delta, finish_reason}]}) + '\r\n\r\n';
}
const done = 'data: [DONE]\n\n';
const answer = event({content:'Да'}, 'stop');
function tool(name: string, args: string) {
  return {tool_calls:[{index:0, type:'function', function:{name, arguments:args}}]};
}

test('catalog is local and exact, invalid configuration fails closed', async () => {
  expect(llmCatalog()).toEqual([model, qwen].map(id => ({id, name:id})));
  await expect(generate('gemini')).rejects.toThrow();
  await expect(generate(model, 'a'.repeat(300000))).rejects.toThrow();
  for (const url of ['http://example.org/chat/completions', 'https://a@b/chat/completions', 'https://example.org/']) {
    voiceEnv.SECRETARY_CALL_ENDPOINT = url;
    expect(llmCatalog()).toEqual([]);
    await expect(generate()).rejects.toThrow();
  }
  voiceEnv.SECRETARY_CALL_ENDPOINT = endpoint;
  voiceEnv.SECRETARY_CALL_KEY = '';
  expect(llmCatalog()).toEqual([]);
  expect(request).not.toHaveBeenCalled();
});

test('streams split UTF-8 and CRLF, sends only delegate and disables redirects', async () => {
  const bytes = new TextEncoder().encode(': ping\n\n' + event({content:'Привет'}, null, qwen) +
    event({content:'!'}, 'stop', qwen) + done);
  reply = new Response(new ReadableStream({
    start(stream) {
      for (const byte of bytes) stream.enqueue(Uint8Array.of(byte));
      stream.close();
    },
  }), {headers});
  expect(await generate(qwen)).toBe('answer');
  expect(output).toBe('Привет!');
  const [url, options] = request.mock.calls[0];
  expect(String(url)).toBe(endpoint);
  expect(options?.redirect).toBe('error');
  expect(new Headers(options?.headers).get('authorization')).toBe('Bearer fake');
  const body = JSON.parse(String(options?.body));
  expect(body.model).toBe(qwen);
  expect(body.stream).toBe(true);
  expect(body.provider.allow_fallbacks).toBe(false);
  expect(body.tools.map((t:any) => t.function.name)).toEqual(['delegate']);
});

test('a fragmented empty delegate call returns intent only', async () => {
  reply = new Response(event(tool('dele', '{')) + event(tool('gate', '}'), 'tool_calls') + done, {headers});
  expect(await generate()).toBe('delegate');
  expect(output).toBe('');
});

test('rejects substitution even mid-stream before emitting mismatched text', async () => {
  reply = new Response(event({content:'a'}) + event({content:'b'}, 'stop', qwen) + done, {headers});
  await expect(generate()).rejects.toThrow('ID');
  expect(output).toBe('a');
  expect(request).toHaveBeenCalledTimes(1);
});

test('rejects invalid HTTP, SSE, incomplete answers and unsafe tool calls without retries', async () => {
  const responses = [
    new Response(answer + done), new Response(null, {status:307, headers:{Location:endpoint}}),
    new Response(answer, {headers}),
    ...['', answer + answer, 'data: {\n\n', 'data: {"error":{}}\n\n',
      event({content:1}, 'stop'), event({content:'x'}, 'length'), event({content:'x'.repeat(16385)}, 'stop'),
      event(tool('shell', '{}'), 'tool_calls'), event(tool('delegate', '{"x":1}'), 'tool_calls'),
      event(tool('delegate', '{}'), 'stop'), event({}, 'tool_calls'),
      event({tool_calls:[...tool('delegate', '{}').tool_calls, ...tool('delegate', '{}').tool_calls]}, 'tool_calls'),
      ':' + 'a'.repeat(524288) + '\n\n' + answer,
    ].map(s => new Response(s + done, {headers})),
  ];
  for (reply of responses) await expect(generate()).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(responses.length);
});

test('abort before fetch and during a stalled stream', async () => {
  controller.abort();
  await expect(generate()).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  controller = new AbortController();
  let cancelled = false;
  reply = new Response(new ReadableStream({
    start(stream) { stream.enqueue(new TextEncoder().encode(event({content:'Да'}))); },
    cancel() { cancelled = true; },
  }), {headers});
  const first = Promise.withResolvers<string>();
  const result = generateCloud(model, [], controller.signal, first.resolve);
  expect(await first.promise).toBe('Да');
  controller.abort();
  await expect(result).rejects.toThrow();
  expect(cancelled).toBe(true);
});

test('deadline cancels a stalled response independently of caller', async () => {
  const timeout = AbortSignal.timeout(10);
  const timer = spyOn(AbortSignal, 'timeout').mockReturnValue(timeout);
  try {
    reply = new Response(new ReadableStream(), {headers});
    await expect(generate()).rejects.toMatchObject({name:'TimeoutError'});
    expect(controller.signal.aborted).toBe(false);
  } finally {
    timer.mockRestore();
  }
});
