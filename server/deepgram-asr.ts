import { asrLimitMs, decodePcm } from './cloud-pcm';

export function openDeepgram(key: string) {
  const query = new URLSearchParams({
    model:'nova-3', language:'ru', encoding:'linear16', sample_rate:'24000', channels:'1',
    interim_results:'false', punctuate:'true',
  });
  const ws = new WebSocket('wss://api.deepgram.com/v1/listen?' + query, {
    headers:{Authorization:'Token ' + key},
  });
  const ready = Promise.withResolvers<void>();
  let result: ReturnType<typeof Promise.withResolvers<string>> | undefined;
  const finals: string[] = [];
  let closed = false, configured = false, bytes = 0;
  let timer = setTimeout(stop, 5000);

  function stop() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    const error = new Error('Поток Deepgram прерван');
    ready.reject(error);
    result?.reject(error);
    if (ws.readyState < 2) ws.close();
  }

  function send(data: string | Buffer) {
    try {
      if (ws.readyState !== 1) return stop();
      ws.send(data);
    } catch { stop(); }
  }

  ws.onclose = ws.onerror = stop;
  ws.onopen = () => {
    if (closed) return;
    configured = true;
    clearTimeout(timer);
    timer = setTimeout(stop, asrLimitMs);
    ready.resolve();
  };
  ws.onmessage = ({data}) => {
    if (closed) return;
    try {
      const frame = JSON.parse(String(data));
      // CloseStream flushes all remaining Results before the final Metadata.
      if (frame.type === 'Metadata' && result) {
        result.resolve(finals.join(' '));
        return stop();
      }
      if (frame.type !== 'Results') return stop();
      if (!frame.is_final) return;
      const text = frame.channel.alternatives[0].transcript.trim();
      if (text) finals.push(text);
    } catch { stop(); }
  };

  return {
    ready: ready.promise, stop,
    audio(audio: string) {
      if (closed || !configured || result) throw new Error('Поток не принимает звук');
      const pcm = decodePcm(audio, bytes);
      bytes += pcm.length;
      send(pcm);
      if (closed) throw new Error('Ошибка передачи звука');
    },
    commit() {
      if (closed || !bytes || result) throw new Error('Нет активной записи');
      clearTimeout(timer);
      timer = setTimeout(stop, 12000);
      result = Promise.withResolvers<string>();
      send(JSON.stringify({type:'CloseStream'}));
      return result.promise;
    },
  };
}
