import { voiceInput } from './realtime-call.js';
import { wavFromRecording } from './voice.js';

export function streamRecognition(api, media, {active, speaking, pause, interrupt, onLevel, recognizing, deliver, fail}) {
  const recorder = new MediaRecorder(media);
  const chunks = [];
  let stopped = false, committing = false, immediate = false, started;
  recorder.ondataavailable = event => chunks.push(event.data);
  const recorded = new Promise(resolve => { recorder.onstop = resolve; });
  recorder.onerror = () => { if (!stopped) fail('Запись прервалась'); };
  const current = () => !stopped && active();

  async function commit(end) {
    committing = true;
    recognizing();
    const seconds = (performance.now() - started) / 1000;
    recorder.stop();
    let transcript;
    try { transcript = await api.commit(); }
    catch {
      if (!current()) return;
      await recorded;
      if (!current()) return;
      let wav;
      try { wav = await wavFromRecording(chunks, {trim:false, lastSeconds:seconds}); }
      catch { if (current()) fail('Не удалось подготовить запись'); return; }
      if (!current()) return;
      deliver({end, seconds, immediate, wav});
      return;
    }
    if (current()) deliver({end, seconds, immediate, transcript});
  }

  const input = voiceInput(api, {
    onLevel, speaking, pause,
    begin(interrupted, bufferedMs) {
      started = Math.max(started, performance.now() - bufferedMs);
      immediate = interrupted;
      if (immediate) interrupt();
    },
    commit,
  });

  return {
    get busy() { return input.streaming || committing; },
    async start() {
      await api.start();
      if (stopped) return;
      started = performance.now();
      recorder.start();
    },
    frame(samples) {
      if (current() && !committing) input.frame(samples);
    },
    stop() {
      stopped = true;
      if (recorder.state !== 'inactive') recorder.stop();
      api.stop();
    },
  };
}
