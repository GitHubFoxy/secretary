import { asrLimitMs, decodePcm } from './cloud-pcm';
import { voiceEnv } from './voice-env';
export const realtimeModel = 'realtime';

export function realtimeKey() {
  return voiceEnv.SECRETARY_OPENAI_ASR_KEY?.trim();
}

// One transcription session per utterance. The browser's VAD owns the boundary.
export function openRealtime(key: string) {
  const ws = new WebSocket('wss://api.openai.com/v1/realtime?intent=transcription', {
    headers: {Authorization: 'Bearer ' + key},
  });
  const ready = Promise.withResolvers<void>();
  let result: ReturnType<typeof Promise.withResolvers<string>> | undefined;
  let closed = false, configured = false, bytes = 0;
  let timer = setTimeout(stop, 5000);

  function stop() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    const error = new Error('Поток распознавания прерван');
    ready.reject(error);
    result?.reject(error);
    ws.close();
  }

  function send(message: object) {
    try {
      if (ws.readyState !== 1) return stop();
      ws.send(JSON.stringify(message));
    } catch { stop(); }
  }

  ws.onerror = ws.onclose = stop;
  ws.onopen = () => send({
    type:'session.update',
    session:{type:'transcription', audio:{input:{
      format:{type:'audio/pcm', rate:24000},
      transcription:{model:'gpt-4o-transcribe', language:'ru'},
      turn_detection:null,
    }}},
  });
  ws.onmessage = ({data}) => {
    if (closed) return;
    try {
      const event = JSON.parse(String(data));
      switch (event.type) {
        case 'session.updated':
          if (configured) return;
          configured = true;
          clearTimeout(timer);
          timer = setTimeout(stop, asrLimitMs);
          ready.resolve();
          break;
        case 'conversation.item.input_audio_transcription.completed':
          if (!result || typeof event.transcript !== 'string') return stop();
          result.resolve(event.transcript.trim());
          stop();
          break;
        case 'conversation.item.input_audio_transcription.failed':
        case 'error':
          stop();
      }
    } catch { stop(); }
  };

  return {
    ready: ready.promise, stop,
    audio(audio: unknown) {
      if (closed || !configured || result) throw new Error('Поток не принимает звук');
      const pcm = decodePcm(audio, bytes);
      bytes += pcm.length;
      send({type:'input_audio_buffer.append', audio});
      if (closed) throw new Error('Ошибка передачи звука');
    },
    commit() {
      if (closed || !bytes || result) throw new Error('Нет активной записи');
      clearTimeout(timer);
      timer = setTimeout(stop, 12000);
      result = Promise.withResolvers<string>();
      send({type:'input_audio_buffer.commit'});
      return result.promise;
    },
  };
}

export async function realtimeAvailable() {
  const key = realtimeKey();
  if (!key) return false;
  try {
    const stream = openRealtime(key);
    await stream.ready;
    stream.stop();
    return true;
  } catch { return false; }
}
