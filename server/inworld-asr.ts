import { asrLimitMs, decodePcm } from './cloud-pcm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { secretaryFolder } from './config';

export const inworldModel = 'inworld-realtime';

export function inworldKey() {
  try {
    const key = readFileSync(join(secretaryFolder, 'inworld-key'), 'utf8').trim();
    if (key && !/\s/.test(key)) return key;
  } catch (error) {
    if (!['ENOENT', 'EACCES', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

export function inworldEnabled() {
  return process.env.SECRETARY_INWORLD_ASR === '1';
}

export function openInworld() {
  if (!inworldEnabled()) return;
  const key = inworldKey();
  if (!key) return;
  const ws = new WebSocket('wss://api.inworld.ai/stt/v1/transcribe:streamBidirectional', {
    headers: {Authorization:'Basic ' + key},
  });
  const ready = Promise.withResolvers<void>();
  let result: ReturnType<typeof Promise.withResolvers<string>> | undefined;
  const finals: string[] = [];
  let closed = false, configured = false, interim = false, bytes = 0;
  let timer = setTimeout(stop, 5000);

  function stop() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    const error = new Error('Поток распознавания прерван');
    ready.reject(error);
    result?.reject(error);
    if (ws.readyState < 2) ws.close();
  }

  function send(frame: object) {
    try {
      if (ws.readyState !== 1) return stop();
      ws.send(JSON.stringify(frame));
    } catch { stop(); }
  }

  ws.onerror = stop;
  ws.onopen = () => {
    if (closed) return;
    send({transcribeConfig:{
      modelId:'inworld/inworld-stt-1.5', language:'ru',
      audioEncoding:'LINEAR16', sampleRateHertz:24000, numberOfChannels:1,
    }});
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
      if (frame.error || !frame.result || frame.result.error) return stop();
      // closeStream ends with a usage frame. The WebSocket may stay open.
      if (frame.result.usage && result) {
        if (!interim) result.resolve(finals.join(' '));
        return stop();
      }
      const text = frame.result.transcription;
      if (!text) return;
      if (typeof text.transcript !== 'string') return stop();
      interim = text.isFinal !== true && !!text.transcript.trim();
      if (text.isFinal === true && text.transcript.trim()) finals.push(text.transcript.trim());
    } catch { stop(); }
  };
  ws.onclose = stop;

  function finish(timeout: number) {
    clearTimeout(timer);
    timer = setTimeout(stop, timeout);
    result = Promise.withResolvers<string>();
    send({closeStream:{}});
    return result.promise;
  }

  return {
    ready: ready.promise, stop,
    audio(audio: unknown) {
      if (closed || !configured || result) throw new Error('Поток не принимает звук');
      const pcm = decodePcm(audio, bytes);
      bytes += pcm.length;
      send({audioChunk:{content:audio}});
      if (closed) throw new Error('Ошибка передачи звука');
    },
    commit() {
      if (closed || !bytes || result) throw new Error('Нет активной записи');
      return finish(12000);
    },
    async probe() {
      await ready.promise;
      if (closed) throw new Error('Поток распознавания прерван');
      // An empty stream receives no acknowledgement. Use synthetic silence only.
      this.audio(Buffer.alloc(12000).toString('base64'));
      await finish(5000);
    },
  };
}

// Do not send billable silence every time a client reopens the model selector.
let probe: Promise<boolean> | undefined;
let expires = 0;
export function inworldAvailable() {
  if (!inworldEnabled()) return Promise.resolve(false);
  if (!probe || performance.now() >= expires) {
    expires = performance.now() + 60_000;
    probe = checkInworld().then(ok => {
      if (!ok) expires = 0;
      return ok;
    });
  }
  return probe;
}

async function checkInworld() {
  try {
    const stream = openInworld();
    if (!stream) return false;
    await stream.probe();
    return true;
  } catch { return false; }
}
