import { playback } from './speech.js';
import { VAD, microphoneFrame, initialVoiceActivity } from './voice-vad.js';

export const rate = 24000;

function encode(samples) {
  const pcm = new DataView(new ArrayBuffer(samples.length * 2));
  samples.forEach((value, i) => pcm.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(value * 32768))), true));
  return btoa(String.fromCharCode(...new Uint8Array(pcm.buffer)));
}

export function realtimeCall(api, context, update, fail) {
  let closed = false, pending = false, ended, committed;
  let turnId, finished;
  let first, echoUntil = 0;
  const output = playback(context, () => {
    echoUntil = context.currentTime + 0.2;
    confirm();
    state();
  });

  function confirm() {
    if (!finished || output.playing || closed) return;
    finished = false;
    api.played(turnId);
  }

  function state() {
    update({phase:output.playing ? 'Озвучиваю' : pending ? 'Готовлю ответ' : ''});
  }

  function cancel() {
    if (!pending && !output.playing) return;
    pending = finished = false;
    const heard = output.heard;
    output.stop();
    state();
    echoUntil = context.currentTime + 0.2;
    api.cancel(Math.max(0, Math.floor(heard * 1000)), turnId);
  }

  function play(data) {
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
    if (!bytes.length) return;
    if (bytes.length % 2) throw new Error('PCM16');
    const pcm = new DataView(bytes.buffer);
    const buffer = context.createBuffer(1, bytes.length / 2, rate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < channel.length; i++) channel[i] = pcm.getInt16(i * 2, true) / 32768;
    const now = context.currentTime;
    const start = output.add(buffer);
    if (first) {
      first = false;
      const sound = performance.now() + 1000 * (start - now + (context.baseLatency || 0) + (context.outputLatency || 0));
      update({latency:[Math.round(sound - ended), Math.round(sound - committed)]});
    }
    state();
  }

  function event({kind, audio, message, turnId:id}) {
    if (closed) return;
    if (kind === 'error') return fail(message || 'Ошибка голосового соединения');
    if (!pending || (id !== undefined && id !== turnId)) return;
    if (kind === 'audio') {
      try { play(audio); }
      catch { cancel(); fail('Не удалось воспроизвести ответ'); }
    }
    if (kind === 'done') {
      pending = false;
      finished = id === turnId && !first;
      confirm();
      state();
    }
  }

  const input = voiceInput(api, {
    onLevel:rms => update({rms}),
    speaking:() => output.playing || context.currentTime < echoUntil,
    pause:output.pause, begin:cancel,
    commit(lastVoice) {
      pending = first = true;
      output.stop();
      ended = lastVoice;
      committed = performance.now();
      state();
      turnId = crypto.randomUUID();
      api.commit(turnId);
    },
  });

  return {
    start(model, voice) {
      return api.start(model, voice, event);
    },
    frame(samples) { if (!closed) input.frame(samples); },
    cancel,
    get streaming() { return input.streaming; },
    resetInput:input.resetInput,
    stop() {
      if (closed) return;
      closed = true;
      cancel();
      api.stop(event);
    },
  };
}

export function voiceInput(api, {onLevel, speaking, pause, begin, commit}) {
  let streaming = false, vad = initialVoiceActivity(), preroll = [], lastVoice;

  function frame(samples) {
    const echo = !streaming && speaking();
    vad = microphoneFrame(vad, samples, rate, echo, pause);
    onLevel(vad.rms);
    if (!vad.silence) lastVoice = performance.now();
    if (!streaming) {
      preroll.push(samples);
      if (preroll.length > (400 + VAD.speech) / VAD.window) preroll.shift();
      if (!vad.interrupt && vad.speech < VAD.speech) return;
      begin(echo, preroll.length * VAD.window);
      streaming = true;
      for (const chunk of preroll) api.audio(encode(chunk));
      preroll = [];
    } else api.audio(encode(samples));
    if (vad.silence < VAD.silence && vad.speech < 60000) return;
    streaming = false;
    vad = initialVoiceActivity();
    commit(lastVoice);
  }

  return {
    frame,
    get streaming() { return streaming; },
    resetInput() { pause?.(false); preroll = []; vad = initialVoiceActivity(); },
  };
}
