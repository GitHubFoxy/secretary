import { asrLimitBytes, asrLimitMs, decodePcm } from './cloud-pcm';

const supported = new Set(['whisper-large-v3-turbo','whisper-large-v3']);
export const groqModels:string[] = [...supported];
const endpoint = 'https://api.groq.com/openai/v1/audio/transcriptions';
const rate = 24000;
const header = 44;
const maxResponse = 64 * 1024;

function wav(buffer:Buffer, size:number) {
  buffer.write('RIFF',0);
  buffer.writeUInt32LE(size+36,4);
  buffer.write('WAVEfmt ',8);
  buffer.writeUInt32LE(16,16);
  buffer.writeUInt16LE(1,20); // Linear PCM
  buffer.writeUInt16LE(1,22);
  buffer.writeUInt32LE(rate,24);
  buffer.writeUInt32LE(rate*2,28);
  buffer.writeUInt16LE(2,32);
  buffer.writeUInt16LE(16,34);
  buffer.write('data',36);
  buffer.writeUInt32LE(size,40);
  return new Blob([buffer.subarray(0,header+size)],{type:'audio/wav'});
}

async function transcript(response:Response, signal:AbortSignal) {
  if (response.status!==200 || response.redirected || !response.body ||
      response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json' ||
      Number(response.headers.get('content-length'))>maxResponse) {
    void response.body?.cancel().catch(()=>{});
    throw Error('Некорректный ответ Groq');
  }
  const reader = response.body.getReader();
  const cancel = ()=>{ void reader.cancel().catch(()=>{}); };
  signal.addEventListener('abort',cancel);
  try {
    const bytes = Buffer.alloc(maxResponse);
    let offset = 0;
    for (;;) {
      signal.throwIfAborted();
      const {done,value} = await reader.read();
      if (done) break;
      if (offset+value.length>maxResponse) throw Error('Превышен размер ответа Groq');
      bytes.set(value,offset);
      offset += value.length;
    }
    signal.throwIfAborted();
    const data = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,offset)));
    if (data?.error || typeof data?.text!=='string' || data.text.length>4000) throw Error('Нет расшифровки');
    return data.text.trim();
  } finally {
    signal.removeEventListener('abort',cancel);
    cancel();
  }
}

type Request = (url:string, init:RequestInit)=>Promise<Response>;

// One upload per committed utterance. Keep even a fragmented recording bounded in memory.
export function groqAsr(model:string, key:string, request:Request=fetch) {
  if (!supported.has(model) || typeof key!=='string' || !/^[!-~]+$/.test(key))
    throw Error('Распознавание Groq не настроено');
  const control = new AbortController();
  const {signal} = control;
  let buffer:Buffer|undefined = Buffer.alloc(header+asrLimitBytes);
  let size = 0;
  let timer = setTimeout(stop,asrLimitMs);

  function stop() {
    clearTimeout(timer);
    buffer = undefined;
    control.abort();
  }

  function audio(base64:string) {
    if (!buffer) throw Error('Поток не принимает звук');
    try {
      const packet = decodePcm(base64,size);
      buffer.set(packet,header+size);
      size += packet.length;
    } catch (error) {
      stop();
      throw error;
    }
  }

  async function finish() {
    if (!buffer) throw Error('Нет активной записи');
    // Groq requires at least 10 ms of audio.
    if (size<rate*2/100) {
      stop();
      throw Error('Слишком короткая запись');
    }
    clearTimeout(timer);
    timer = setTimeout(stop,12000);
    const cancelled = Promise.withResolvers<never>();
    const abort = ()=>cancelled.reject(signal.reason);
    signal.addEventListener('abort',abort);
    try {
      const form = new FormData();
      form.set('model',model);
      form.set('language','ru');
      form.set('response_format','json');
      form.set('file',wav(buffer,size),'speech.wav');
      buffer = undefined;
      const upload = request(endpoint,{
        method:'POST', redirect:'error', signal, body:form,
        headers:{Authorization:'Bearer '+key,Accept:'application/json'},
      });
      const response = await Promise.race([upload,cancelled.promise]);
      signal.throwIfAborted();
      const text = await transcript(response,signal);
      signal.throwIfAborted();
      return text;
    } catch {
      signal.throwIfAborted();
      throw Error('Не удалось распознать речь через Groq');
    } finally {
      signal.removeEventListener('abort',abort);
      clearTimeout(timer);
      buffer = undefined;
    }
  }

  return {ready:Promise.resolve(),audio,finish,stop};
}
