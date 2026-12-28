import { transcription } from './cloud-pcm';

export function openDeepgram(key: string) {
  const query = new URLSearchParams({
    model:'nova-3', language:'ru', encoding:'linear16', sample_rate:'24000', channels:'1',
    interim_results:'false', punctuate:'true',
  });
  const ws = new WebSocket('wss://api.deepgram.com/v1/listen?' + query, {
    headers:{Authorization:'Token ' + key},
  });
  const finals: string[] = [];
  return transcription(ws, {
    error: 'Поток Deepgram прерван',
    audio: (_, pcm) => pcm,
    commit: {type:'CloseStream'},
    receive(frame, committing) {
      if (frame.type === 'Metadata' && committing) return finals.join(' ');
      if (frame.type !== 'Results') return null;
      if (!frame.is_final) return;
      const text = frame.channel.alternatives[0].transcript.trim();
      if (text) finals.push(text);
    },
  }).stream;
}
