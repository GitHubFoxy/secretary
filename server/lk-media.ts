import {asrLimitMs, decodePcm} from './cloud-pcm';

// Wire format: livekit-agents 1.9.7, livekit/agents/inference/{_utils,stt,tts}.py.
// https://docs.livekit.io/agents/models/{stt/deepgram,tts/inworld}/
// https://inworld.ai/voices/lev and https://inworld.ai/voices/vadim
const nova = 'deepgram/nova-3';
const inworld = 'inworld/inworld-tts-2';
const voices = ['Lev', 'Vadim'];
const format = {encoding:'pcm_s16le', sample_rate:'24000', language:'ru', extra:{}};

export function lkMedia() {
  return {
    asr:[{id:nova, name:'Deepgram Nova-3'}],
    tts:[{id:inworld, name:'Inworld TTS 2', voices:[...voices]}],
  };
}

function connect(kind:'stt'|'tts', model:string, token:string) {
  if (typeof token !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token))
    throw Error('Нужен JWT LiveKit Inference');
  try {
    return new WebSocket('wss://agent-gateway.livekit.cloud/v1/'+kind+'?'+new URLSearchParams({model}), {
      followRedirects:false, headers:{Authorization:'Bearer '+token},
    });
  } catch {
    throw Error('Не удалось подключиться к LiveKit Inference');
  }
}

export function lkAsr(model:string, token:string) {
  if (model !== nova) throw Error('Неизвестная модель распознавания LiveKit');
  const ws = connect('stt', model, token);
  const ready = Promise.withResolvers<void>();
  let result:ReturnType<typeof Promise.withResolvers<string>> | undefined;
  let closed = false, started = false, bytes = 0, answered = false, pending = false;
  const finals:string[] = [];
  let timer = setTimeout(stop, 5000);
  let drain:ReturnType<typeof setTimeout> | undefined;

  function end() {
    closed = true;
    clearTimeout(timer);
    clearTimeout(drain);
    if (ws.readyState < 2) ws.close();
  }
  function stop() {
    if (closed) return;
    const error = Error('Поток распознавания LiveKit прерван');
    ready.reject(error);
    result?.reject(error);
    end();
  }
  function complete() {
    if (closed) return;
    if (!result || pending) return stop();
    result.resolve(finals.join(' '));
    end();
  }
  function send(frame:object) {
    try {
      if (ws.readyState !== 1) return stop();
      ws.send(JSON.stringify(frame));
    } catch { stop(); }
  }

  ws.onopen = () => {
    if (closed) return;
    send({type:'session.create',model,settings:format});
    if (closed) return;
    started = true;
    clearTimeout(timer);
    timer = setTimeout(stop, asrLimitMs);
    ready.resolve();
  };
  ws.onerror = stop;
  ws.onclose = e => {
    if (result && (answered || e.code === 1000)) complete();
    else stop();
  };
  ws.onmessage = ({data}) => {
    if (closed) return;
    try {
      const frame = JSON.parse(String(data));
      switch (frame.type) {
        case 'session.created':
        case 'session.finalized':
        case 'start_of_speech': return;
        case 'interim_transcript':
        case 'preflight_transcript':
          pending = true;
          clearTimeout(drain);
          return;
        case 'final_transcript': {
          pending = false;
          const text = frame.transcript === undefined ? '' : frame.transcript.trim();
          if (text) finals.push(text);
          if (result) {
            answered = true;
            // session.finalize has no guaranteed terminal event. Drain late finals
            // for the SDK's FINAL_TRANSCRIPT_INACTIVITY_TIMEOUT, bounded by 10 s.
            clearTimeout(drain);
            drain = setTimeout(complete, 3000);
          }
          return;
        }
        case 'session.closed': return complete();
        default: stop();
      }
    } catch { stop(); }
  };
  return {
    ready:ready.promise, stop,
    audio(audio:string) {
      if (!started || closed || result) throw Error('Поток не принимает звук');
      bytes += decodePcm(audio, bytes).length;
      send({type:'input_audio',audio});
      if (closed) throw Error('Ошибка передачи звука LiveKit');
    },
    async finish() {
      if (closed || !bytes || result) throw Error('Нет активной записи');
      result = Promise.withResolvers<string>();
      clearTimeout(timer);
      timer = setTimeout(() => finals.length || answered ? complete() : stop(), 10000);
      send({type:'session.finalize'});
      return result.promise;
    },
  };
}

export async function lkSpeak(model:string, token:string, voice:string, text:string,
  signal:AbortSignal, emit:(pcm:string)=>void):Promise<void> {
  signal.throwIfAborted();
  if (model !== inworld || !voices.includes(voice) || !text.trim())
    throw Error('Неверные параметры синтеза LiveKit');
  const ws = connect('tts', model, token);
  await new Promise<void>((resolve,reject) => {
    let closed = false, sent = false;
    let tail = Buffer.alloc(0);
    let timer = setTimeout(fail, 5000);
    function end(error?:unknown) {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (ws.readyState < 2) ws.close();
      if (error !== undefined) reject(error);
      else resolve();
    }
    function fail() { end(Error('Поток синтеза LiveKit прерван')); }
    function abort() { end(signal.reason); }
    signal.addEventListener('abort',abort,{once:true});
    ws.onerror = ws.onclose = fail;
    ws.onopen = () => {
      if (closed) return;
      clearTimeout(timer);
      timer = setTimeout(fail, 60000);
      try {
        ws.send(JSON.stringify({type:'session.create',...format,model,voice,
          fallback:{models:[],disable_system_default_fallback:true}}));
        ws.send(JSON.stringify({type:'input_transcript',transcript:text+' ',
          generation_config:{voice,model,language:format.language},extra:{}}));
        ws.send(JSON.stringify({type:'session.flush'}));
      } catch { fail(); }
    };
    ws.onmessage = ({data}) => {
      if (closed) return;
      try {
        const frame = JSON.parse(String(data));
        switch (frame.type) {
          case 'session.created':
          case 'output_alignment': return;
          case 'output_audio': {
            if (typeof frame.audio !== 'string' || !frame.audio) return fail();
            const chunk = Buffer.from(frame.audio,'base64');
            if (chunk.toString('base64') !== frame.audio) return fail();
            // The SDK feeds a byte stream to its audio emitter. Preserve split samples.
            const pcm = tail.length ? Buffer.concat([tail,chunk]) : chunk;
            const size = pcm.length - pcm.length % 2;
            tail = size === pcm.length ? Buffer.alloc(0) : pcm.subarray(size);
            if (size) {
              sent = true;
              emit(pcm.toString('base64',0,size));
            }
            return;
          }
          case 'done': return sent && !tail.length ? end() : fail();
          default: fail();
        }
      } catch { fail(); }
    };
  });
}
