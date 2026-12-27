import { supported as allowed } from './voice-account';
import { voiceEnv } from './voice-env';

type Option = {id:string; name:string};
type Kind = 'asr'|'llm'|'tts';
export type CascadeAccount = {
  options(kind:Kind):Option[];
  resolve(id:string):{key:string; model:string}|undefined;
};

export function accountOptions(account:CascadeAccount|undefined, kind:Kind):Option[] {
  try {
    const options = account?.options(kind) ?? [];
    return options.filter(({id,name})=>typeof id==='string' && id.length>0 && allowed[kind].includes(name)
      && options.filter(option=>option.id===id).length===1).map(({id,name})=>({id,name}));
  } catch { return []; }
}

export function resolveAccount(account:CascadeAccount|undefined, kind:Kind, id:string) {
  const option = accountOptions(account,kind).find(item=>item.id===id);
  if (option) {
    try {
      const resolved = account?.resolve(id);
      if (resolved?.model===option.name && typeof resolved.key==='string' && /^[!-~]+$/.test(resolved.key))
        return {key:resolved.key,model:option.name};
    } catch { /* Never propagate credential storage errors. */ }
  }
  throw Error('Модель OpenAI недоступна');
}

export type CloudRequest = (url:string|URL, init:RequestInit)=>Promise<Response>;

function configuration() {
  const key = voiceEnv.SECRETARY_CALL_KEY?.trim();
  const endpoint = voiceEnv.SECRETARY_CALL_ENDPOINT?.trim();
  if (!key || !endpoint || !URL.canParse(endpoint)) return;
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash ||
      !url.pathname.endsWith('/chat/completions')) return;
  const ids = voiceEnv.SECRETARY_CALL_MODELS?.split(',').map(id => id.trim()).filter(id => id && !id.startsWith('voice-pag/'));
  return {key, url, models: new Set(ids)};
}

export function llmCatalog(account?:CascadeAccount):Option[] {
  const models = configuration()?.models ?? new Set<string>();
  return [...Array.from(models,id=>({id,name:id})), ...accountOptions(account,'llm').filter(o=>!models.has(o.id))];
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
                          onText: (delta:string) => void, aliases:string[] = []): Promise<'answer'|'delegate'> {
  let text = '', name = '', args = '', callId = '';
  let tool = false, finished = false;
  for await (const data of events(body, signal)) {
    if (data === '[DONE]') {
      check(finished);
      return tool ? 'delegate' : 'answer';
    }
    const chunk = parse(data);
    check(chunk && !chunk.error && Array.isArray(chunk.choices));
    if (chunk.model !== model && !aliases.includes(chunk.model)) throw new Error('Шлюз не подтвердил точный ID выбранной модели');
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

export function cloudGenerator(request:CloudRequest) {
  return async function generateCloud(
    id: string, messages: {role:'system'|'assistant'|'user', content:string}[],
    signal: AbortSignal, onText: (delta:string) => void, account?:CascadeAccount,
  ): Promise<'answer'|'delegate'> {
    signal.throwIfAborted();
    const legacy = configuration();
    const config = legacy?.models.has(id) ? {...legacy,model:id} : {
      ...resolveAccount(account,'llm',id), url:new URL('https://api.openai.com/v1/chat/completions'),
    };
    return complete(request,config,messages,signal,onText);
  };
}

type Messages = {role:'system'|'assistant'|'user', content:string}[];

export function gatewayAnswer(auth:{provider:'groq'|'livekit';model:string;key:string},
  messages:Messages,signal:AbortSignal,onText:(delta:string)=>void,request:CloudRequest=fetch) {
  const url = new URL(auth.provider==='groq' ? 'https://api.groq.com/openai/v1/chat/completions'
    : 'https://agent-gateway.livekit.cloud/v1/chat/completions');
  return complete(request,{...auth,url},messages,signal,onText);
}

export async function complete(request:CloudRequest,config:{url:URL;model:string;key:string;provider?:string},
  messages:Messages,signal:AbortSignal,onText:(delta:string)=>void):Promise<'answer'|'delegate'> {
    signal.throwIfAborted();
    const livekit=config.provider==='livekit';
    const {model} = config;
    const body = JSON.stringify({
      model, messages, stream:true,
      ...(livekit ? {max_completion_tokens:1024,stream_options:{include_usage:true}} : {max_tokens:1024}),
      tools:[{type:'function', function:{
        name:'delegate', description:'Request delegation to the Secretary Agent.',
        parameters:{type:'object', properties:{}, additionalProperties:false},
      }}],
      ...(config.url.hostname === 'openrouter.ai' && {provider:{allow_fallbacks:false, require_parameters:true}}),
    });
    if (Buffer.byteLength(body) > 256 * 1024) throw new Error('Слишком большой запрос голосовой модели');
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
    const response = await request(config.url, {
      method:'POST', redirect:'error', signal:deadline, body,
      headers:{Authorization:'Bearer ' + config.key, 'Content-Type':'application/json', Accept:'text/event-stream'},
    }).catch(()=>{
      deadline.throwIfAborted();
      throw Error('Нет соединения с голосовой моделью');
    });
    if (response.status !== 200 || response.redirected || !response.body ||
        response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'text/event-stream') {
      void response.body?.cancel().catch(() => {});
      throw new Error('Ожидался поток голосовой модели, HTTP ' + response.status);
    }
    const name=model.replace(/^openai\//,'');
    const snapshot=name==='gpt-5.4' ? 'gpt-5.4-2026-03-05' : 'gpt-5.4-mini-2026-03-17';
    const aliases=livekit ? [name,snapshot,'openai/'+snapshot] : [];
    return readAnswer(response.body, model, deadline, onText, aliases);
}

export const generateCloud = cloudGenerator((url,init)=>fetch(url,init));
