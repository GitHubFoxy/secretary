import { voiceEnv } from './voice-env';

function configuration() {
  const key = voiceEnv.SECRETARY_CALL_KEY?.trim();
  const endpoint = voiceEnv.SECRETARY_CALL_ENDPOINT?.trim();
  if (!key || !endpoint || !URL.canParse(endpoint)) return;
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash ||
      !url.pathname.endsWith('/chat/completions')) return;
  const ids = voiceEnv.SECRETARY_CALL_MODELS?.split(',').map(id => id.trim()).filter(Boolean);
  return {key, url, models: new Set(ids)};
}

export function llmCatalog(): {id:string, name:string}[] {
  return Array.from(configuration()?.models ?? [], id => ({id, name:id}));
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('Некорректный поток ответа голосовой модели');
}

async function* events(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel);
  const decoder = new TextDecoder('utf-8', {fatal:true});
  let bytes = 0;
  const pending: string[] = [];
  let data: string[] = [];
  try {
    while (true) {
      signal.throwIfAborted();
      const {done, value} = await reader.read();
      signal.throwIfAborted();
      if (done) throw new Error('Поток голосовой модели оборвался до [DONE]');
      bytes += value.byteLength;
      if (bytes > 512 * 1024) throw new Error('Превышен размер ответа голосовой модели');
      const lines = decoder.decode(value, {stream:true}).split('\n');
      const tail = lines.pop()!;
      for (const raw of lines) {
        signal.throwIfAborted();
        const line = (pending.join('') + raw).replace(/\r$/, '');
        pending.length = 0;
        if (!line) {
          if (data.length) yield data.join('\n');
          data = [];
        } else if (line.startsWith('data:')) {
          data.push(line.slice(5).replace(/^ /, ''));
        } else {
          check(line.startsWith(':') || /^event: *message$/.test(line));
        }
      }
      if (tail) pending.push(tail);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

function parse(value: string) {
  try { return JSON.parse(value); }
  catch { throw new Error('Некорректный JSON голосовой модели'); }
}

async function readAnswer(body: ReadableStream<Uint8Array>, model: string, signal: AbortSignal,
                          onText: (delta:string) => void): Promise<'answer'|'delegate'> {
  let text = '', name = '', args = '', callId = '';
  let tool = false, finished = false;
  for await (const data of events(body, signal)) {
    if (data === '[DONE]') {
      check(finished);
      return tool ? 'delegate' : 'answer';
    }
    const chunk = parse(data);
    check(chunk && !chunk.error && Array.isArray(chunk.choices));
    if (chunk.model !== model) throw new Error('Шлюз не подтвердил точный ID выбранной модели');
    if (!chunk.choices.length && chunk.usage) continue;
    check(!finished && chunk.choices.length === 1);
    const choice = chunk.choices[0];
    const delta = choice?.delta;
    check(choice?.index === 0 && !choice.error && delta && typeof delta === 'object' &&
      !Array.isArray(delta) && !delta.function_call && !delta.refusal &&
      (delta.role == null || delta.role === 'assistant'));
    if (delta.tool_calls != null) {
      check(Array.isArray(delta.tool_calls) && delta.tool_calls.length === 1);
      const call = delta.tool_calls[0];
      check(call?.index === 0 && (call.type == null || call.type === 'function'));
      if (call.id != null) {
        check(typeof call.id === 'string' && (!callId || call.id === callId));
        callId = call.id;
      }
      const fn = call.function;
      check(fn && typeof fn === 'object' && !Array.isArray(fn));
      check((fn.name == null || typeof fn.name === 'string') &&
        (fn.arguments == null || typeof fn.arguments === 'string'));
      name += fn.name ?? '';
      args += fn.arguments ?? '';
      check('delegate'.startsWith(name) && args.length <= 256);
      tool = true;
    }
    if (delta.content != null) {
      check(typeof delta.content === 'string');
      text += delta.content;
      check(text.length <= 16384);
      if (delta.content) onText(delta.content);
    }
    if (choice.finish_reason != null) {
      if (tool) {
        check(choice.finish_reason === 'tool_calls' && name === 'delegate' && /^\s*\{\s*\}\s*$/.test(args));
      } else {
        check(choice.finish_reason === 'stop' && text.trim());
      }
      finished = true;
    }
  }
  throw new Error('Нет ответа голосовой модели');
}

export async function generateCloud(
  model: string, messages: {role:'system'|'assistant'|'user', content:string}[],
  signal: AbortSignal, onText: (delta:string) => void,
): Promise<'answer'|'delegate'> {
  signal.throwIfAborted();
  const config = configuration();
  if (!config?.models.has(model)) throw new Error('Голосовая модель не настроена или запрещена');
  const body = JSON.stringify({
    model, messages, stream:true, max_tokens:1024,
    tools:[{type:'function', function:{
      name:'delegate', description:'Request delegation to the Secretary Agent.',
      parameters:{type:'object', properties:{}, additionalProperties:false},
    }}],
    ...(config.url.hostname === 'openrouter.ai' && {provider:{allow_fallbacks:false, require_parameters:true}}),
  });
  if (Buffer.byteLength(body) > 256 * 1024) throw new Error('Слишком большой запрос голосовой модели');
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  const response = await fetch(config.url, {
    method:'POST', redirect:'error', signal:deadline, body,
    headers:{Authorization:'Bearer ' + config.key, 'Content-Type':'application/json', Accept:'text/event-stream'},
  });
  if (response.status !== 200 || response.redirected || !response.body ||
      response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'text/event-stream') {
    void response.body?.cancel().catch(() => {});
    throw new Error('Ожидался поток голосовой модели, HTTP ' + response.status);
  }
  return readAnswer(response.body, model, deadline, onText);
}
