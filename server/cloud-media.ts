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

export function mediaCatalog() {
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
  return {asr, tts};
}

function connect(id: string) {
  if (id === inworldModel) return openInworld();
  if (id === realtimeModel) {
    const key = realtimeKey();
    if (key) return openRealtime(key);
  }
  if (id === 'deepgram') {
    const key = env.SECRETARY_DEEPGRAM_KEY?.trim();
    if (key) return openDeepgram(key);
  }
}

export function openAsr(id: string) {
  const stream = connect(id);
  if (!stream) throw new Error('Распознавание речи не настроено');
  return {
    ready:stream.ready, stop:stream.stop,
    audio(base64: string) { stream.audio(base64); },
    async finish() { return stream.commit(); },
  };
}

export async function speakCloud(tts: string, voice: string, text: string, signal: AbortSignal,
  emit: (pcmBase64: string) => void): Promise<void> {
  signal.throwIfAborted();
  if (tts === 'inworld' && inworldVoices.includes(voice) && inworldKey()) {
    await speakInworld(voice, text, signal, emit);
    signal.throwIfAborted();
    return;
  }
  const key = env.SECRETARY_CARTESIA_KEY?.trim();
  if (tts !== 'cartesia' || !key || !cartesiaVoices().includes(voice))
    throw new Error('Синтез речи или голос не настроен');

  const response = await fetch('https://api.cartesia.ai/tts/bytes', {
    method:'POST', signal, redirect:'error',
    headers:{'X-API-Key':key, 'Cartesia-Version':'2025-04-16', 'Content-Type':'application/json'},
    body:JSON.stringify({
      model_id:'sonic-3', transcript:text, language:'ru', voice:{mode:'id', id:voice},
      output_format:{container:'raw', encoding:'pcm_s16le', sample_rate:24000},
    }),
  });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error(`Cartesia: HTTP ${response.status}`);
  }
  // HTTP chunks can split a PCM16 sample.
  let tail = Buffer.alloc(0);
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    const bytes = tail.length ? Buffer.concat([tail, chunk]) : Buffer.from(chunk);
    const end = bytes.length - bytes.length % 2;
    if (end) emit(bytes.toString('base64', 0, end));
    tail = bytes.subarray(end);
  }
  signal.throwIfAborted();
  if (tail.length) throw new Error('Неполный сэмпл PCM16 от Cartesia');
}
