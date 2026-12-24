export const asrLimitMs = 60_000;
export const asrLimitBytes = 48 * asrLimitMs; // 24 kHz mono PCM16

export function decodePcm(audio: unknown, bytes: number) {
  if (typeof audio !== 'string' || !audio.length || audio.length > 64000)
    throw new Error('Некорректный размер фрагмента');
  const pcm = Buffer.from(audio, 'base64');
  if (pcm.length % 2 || pcm.toString('base64') !== audio || bytes + pcm.length > asrLimitBytes)
    throw new Error('Некорректный PCM16 или превышена длительность');
  return pcm;
}

type Protocol = {
  error: string;
  config?: object;
  readyWhen?: (frame: any) => boolean;
  close?: () => void;
  audio: (base64: string, pcm: Buffer) => object;
  commit: object;
  // undefined continues, null aborts, a string completes the stream.
  receive: (frame: any, committing: boolean) => string | null | undefined;
};

export function transcription(ws: WebSocket, protocol: Protocol) {
  const ready = Promise.withResolvers<void>();
  let result: ReturnType<typeof Promise.withResolvers<string>> | undefined;
  let closed = false, configured = false, bytes = 0;
  let timer = setTimeout(stop, 5000);

  function stop() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    const error = new Error(protocol.error);
    ready.reject(error);
    result?.reject(error);
    if (protocol.close) protocol.close();
    else if (ws.readyState < 2) ws.close();
  }

  function send(frame: object) {
    try {
      if (ws.readyState !== 1) return stop();
      ws.send(Buffer.isBuffer(frame) ? frame : JSON.stringify(frame));
    } catch { stop(); }
  }

  ws.onerror = stop;
  ws.onopen = () => {
    if (closed) return;
    if (protocol.config) send(protocol.config);
    if (!protocol.readyWhen) configure();
  };
  function configure() {
    if (closed || configured) return;
    configured = true;
    clearTimeout(timer);
    timer = setTimeout(stop, asrLimitMs);
    ready.resolve();
  };
  ws.onmessage = ({data}) => {
    if (closed) return;
    try {
      const frame = JSON.parse(String(data));
      if (protocol.readyWhen?.(frame)) return configure();
      const text = protocol.receive(frame, !!result);
      if (text === null) return stop();
      if (text !== undefined) {
        result?.resolve(text);
        stop();
      }
    } catch { stop(); }
  };
  ws.onclose = stop;

  function finish(timeout: number) {
    clearTimeout(timer);
    timer = setTimeout(stop, timeout);
    result = Promise.withResolvers<string>();
    send(protocol.commit);
    return result.promise;
  }

  const stream = {
    ready: ready.promise, stop,
    audio(audio: unknown) {
      if (closed || !configured || result) throw new Error('Поток не принимает звук');
      const pcm = decodePcm(audio, bytes);
      bytes += pcm.length;
      send(protocol.audio(audio as string, pcm));
      if (closed) throw new Error('Ошибка передачи звука');
    },
    commit() {
      if (closed || !bytes || result) throw new Error('Нет активной записи');
      return finish(12000);
    },
  };
  async function probe() {
      await ready.promise;
      if (closed) throw new Error(protocol.error);
      // An empty stream receives no acknowledgement. Use synthetic silence only.
      stream.audio(Buffer.alloc(12000).toString('base64'));
      await finish(5000);
  }
  return {stream, probe};
}
