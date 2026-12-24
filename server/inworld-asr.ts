import { transcription } from './cloud-pcm';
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
  const finals: string[] = [];
  let interim = false;
  const {stream, probe} = transcription(ws, {
    error: 'Поток распознавания прерван',
    config: {transcribeConfig:{
      modelId:'inworld/inworld-stt-1.5', language:'ru',
      audioEncoding:'LINEAR16', sampleRateHertz:24000, numberOfChannels:1,
    }},
    audio: content => ({audioChunk:{content}}),
    commit: {closeStream:{}},
    receive(frame, committing) {
      if (frame.error || !frame.result || frame.result.error) return null;
      if (frame.result.usage && committing) return interim ? null : finals.join(' ');
      const text = frame.result.transcription;
      if (!text) return;
      if (typeof text.transcript !== 'string') return null;
      interim = text.isFinal !== true && !!text.transcript.trim();
      if (text.isFinal === true && text.transcript.trim()) finals.push(text.transcript.trim());
    },
  });
  return {...stream, probe};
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
