import { transcription } from './cloud-pcm';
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
  return transcription(ws, {
    error: 'Поток распознавания прерван',
    close: () => ws.close(),
    config: {
      type:'session.update',
      session:{type:'transcription', audio:{input:{
        format:{type:'audio/pcm', rate:24000},
        transcription:{model:'gpt-4o-transcribe', language:'ru'},
        turn_detection:null,
      }}},
    },
    readyWhen: event => event.type === 'session.updated',
    audio: audio => ({type:'input_audio_buffer.append', audio}),
    commit: {type:'input_audio_buffer.commit'},
    receive(event, committing) {
      switch (event.type) {
        case 'conversation.item.input_audio_transcription.completed':
          return committing && typeof event.transcript === 'string' ? event.transcript.trim() : null;
        case 'conversation.item.input_audio_transcription.failed':
        case 'error':
          return null;
      }
    },
  }).stream;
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
