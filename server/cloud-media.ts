import { accountOptions, resolveAccount, type CascadeAccount, type CloudRequest } from './cloud-llm';
import { openDeepgram } from './deepgram-asr';
import { inworldEnabled, inworldKey, inworldModel, openInworld } from './inworld-asr';
import { openRealtime, realtimeKey, realtimeModel } from './realtime-asr';
import { inworldVoices, speakInworld } from './speech';
import { voiceEnv } from './voice-env';

const env: Record<string, string | undefined> = voiceEnv;

function cartesiaVoices() {
  const ids = env.SECRETARY_CARTESIA_VOICES?.split(',').map(id => id.trim()).filter(Boolean);
  return [...new Set(ids)];
}

const legacyAsr = [inworldModel,realtimeModel,'deepgram'];
const legacyTts = ['inworld','cartesia'];
const classic = ['alloy','ash','coral','echo','fable','onyx','nova','sage','shimmer'];
function voicesFor(model:string) {
  return model==='tts-1' ? [...classic] : [...classic,'ballad','verse','marin','cedar'];
}

export function mediaCatalog(account?:CascadeAccount) {
  const asr: {id:string, name:string}[] = [];
  const tts: {id:string, name:string, voices:string[]}[] = [];
  if (inworldKey()) {
    if (inworldEnabled()) asr.push({id:inworldModel, name:'Inworld STT 1.5'});
    tts.push({id:'inworld', name:'Inworld TTS', voices:[...inworldVoices]});
  }
  if (realtimeKey()) asr.push({id:realtimeModel, name:'OpenAI Realtime'});
  if (env.SECRETARY_DEEPGRAM_KEY?.trim()) asr.push({id:'deepgram', name:'Deepgram Nova-3'});
  const voices = cartesiaVoices();
  if (env.SECRETARY_CARTESIA_KEY?.trim() && voices.length)
    tts.push({id:'cartesia', name:'Cartesia Sonic 3', voices});
  asr.push(...accountOptions(account,'asr').filter(o=>!legacyAsr.includes(o.id)));
  for (const option of accountOptions(account,'tts')) {
    if (!legacyTts.includes(option.id)) tts.push({...option,voices:voicesFor(option.name)});
  }
  return {asr, tts};
}

function connect(id:string, Socket?:typeof WebSocket) {
  if (id === inworldModel) return openInworld();
  if (id === realtimeModel) {
    const key = realtimeKey();
    if (key) return openRealtime(key,undefined,Socket);
  }
  if (id === 'deepgram') {
    const key = env.SECRETARY_DEEPGRAM_KEY?.trim();
    if (key) return openDeepgram(key);
  }
}

export function cloudAsr(Socket?:typeof WebSocket) {
  return function openAsr(id:string, account?:CascadeAccount) {
    const route = legacyAsr.includes(id) ? undefined : resolveAccount(account,'asr',id);
    const stream = route ? openRealtime(route.key,route.model,Socket) : connect(id,Socket);
    if (!stream) throw new Error('Распознавание речи не настроено');
    return {
      ready:stream.ready, stop:stream.stop,
      audio(base64: string) { stream.audio(base64); },
      async finish() { return stream.commit(); },
    };
  };
}

export const openAsr = cloudAsr();

export function cloudSpeaker(request:CloudRequest) {
  return async function speakCloud(tts: string, voice: string, text: string, signal: AbortSignal,
    emit: (pcmBase64: string) => void, account?:CascadeAccount): Promise<void> {
    signal.throwIfAborted();
    if (tts === 'inworld' && inworldVoices.includes(voice) && inworldKey()) {
      await speakInworld(voice, text, signal, emit);
      signal.throwIfAborted();
      return;
    }
    if (!legacyTts.includes(tts)) {
      const {key,model} = resolveAccount(account,'tts',tts);
      if (!voicesFor(model).includes(voice)) throw Error('Голос OpenAI недоступен');
      const response = await request('https://api.openai.com/v1/audio/speech',{
        method:'POST',signal,redirect:'error',
        headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
        body:JSON.stringify({model,voice,input:text,response_format:'pcm'}),
      }).catch(()=>{
        signal.throwIfAborted();
        throw Error('Нет соединения с синтезом речи OpenAI');
      });
      return pcm(response,'OpenAI',signal,emit);
    }
    const key = env.SECRETARY_CARTESIA_KEY?.trim();
    if (tts !== 'cartesia' || !key || !cartesiaVoices().includes(voice))
      throw new Error('Синтез речи или голос не настроен');

    const response = await request('https://api.cartesia.ai/tts/bytes', {
      method:'POST', signal, redirect:'error',
      headers:{'X-API-Key':key, 'Cartesia-Version':'2025-04-16', 'Content-Type':'application/json'},
      body:JSON.stringify({
        model_id:'sonic-3', transcript:text, language:'ru', voice:{mode:'id', id:voice},
        output_format:{container:'raw', encoding:'pcm_s16le', sample_rate:24000},
      }),
    });
    return pcm(response,'Cartesia',signal,emit);
  };
}

export const speakCloud = cloudSpeaker((url,init)=>fetch(url,init));

async function pcm(response:Response, provider:string, signal:AbortSignal, emit:(chunk:string)=>void) {
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (response.status!==200 || response.redirected || !response.body ||
      (provider==='OpenAI' && type!=='audio/pcm' && type!=='application/octet-stream')) {
    await response.body?.cancel().catch(()=>{});
    throw new Error(`${provider}: HTTP ${response.status}`);
  }
  // HTTP chunks can split a PCM16 sample.
  let tail = Buffer.alloc(0), sent = false;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    const bytes = tail.length ? Buffer.concat([tail, chunk]) : Buffer.from(chunk);
    const end = bytes.length - bytes.length % 2;
    if (end) { emit(bytes.toString('base64', 0, end)); sent = true; }
    tail = bytes.subarray(end);
  }
  signal.throwIfAborted();
  if (tail.length || !sent) throw new Error(`Некорректный поток PCM16 от ${provider}`);
}
