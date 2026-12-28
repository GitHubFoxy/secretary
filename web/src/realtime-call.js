import { playback, resumeAudio, watchCallAudio } from './speech.js';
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
  let cascade = false, repeatRequested = false;
  let gemini = false, live = false, lastPacket = 0, quiet = 0, interrupted = false, vad = initialVoiceActivity();
  let first, echoUntil = 0;
  const unwatch = typeof document === "undefined" ? null : watchCallAudio(document, window, () => resumeAudio(context));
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

  let localId, discarded, liveInput;
  const deferred=[];
  function interruptLocal() {
    discarded=localId;
    localId=undefined;
  }
  function play(data,local=false) {
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
    if (!bytes.length) return;
    if (bytes.length % 2) throw new Error('PCM16');
    const pcm = new DataView(bytes.buffer);
    const buffer = context.createBuffer(1, bytes.length / 2, rate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < channel.length; i++) channel[i] = pcm.getInt16(i * 2, true) / 32768;
    if (live && !local) {
      // Continuous PCM also contains silence. Don't animate the face during pauses.
      if (channel.some(x => Math.abs(x) > 0.008)) quiet = 0;
      else quiet += buffer.duration;
      if (quiet >= 0.2 || context.currentTime - lastPacket >= 0.3) interrupted = false;
      lastPacket = context.currentTime;
      if (interrupted || quiet >= 0.2) return;
    }
    const now = context.currentTime;
    const start = output.add(buffer);
    if (first) {
      first = false;
      if (start === undefined) { state(); return; }
      const sound = performance.now() + 1000 * (start - now + (context.baseLatency || 0) + (context.outputLatency || 0));
      update({latency:[Math.round(sound - ended), Math.round(sound - committed)]});
    }
    state();
  }

  function event({kind, audio, message, turnId:id}) {
    if (closed) return;
    if(kind==='secretaryAudio'){
      if(!id || id===discarded) return;
      if(input.streaming || pending) { deferred.push({kind,audio,turnId:id});return; }
      localId=id;
      try {play(audio,true);} catch {fail('Не удалось воспроизвести ответ');}
      return;
    }
    if (kind === 'error') return fail(message || 'Ошибка голосового соединения');
    if (kind === 'task') {
      repeatRequested = false;
      return update({task:message});
    }
    if (gemini && kind === 'interrupted') {
      output.stop();
      state();
      return;
    }
    if (live && kind === 'liveAudio') {
      try { play(audio); } catch { fail('Не удалось воспроизвести ответ'); }
      return;
    }
    if (!live && kind === 'answer') {
      if (!id || pending || input.streaming || output.playing) return false;
      pending = true;
      finished = first = false;
      turnId = id;
      state();
      return true;
    }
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
      for(const frame of deferred.splice(0))event(frame);
    }
  }

  const input = voiceInput(api, {
    overflow(inputId) {
      repeatRequested = true;
      update({task:'Реплика слишком длинная. Повторите короче.'});
      api.discard(inputId);
    },
    cascade:()=>cascade,
    onLevel:rms => update({rms}),
    speaking:() => output.playing || context.currentTime < echoUntil,
    pause:output.pause,
    begin() {
      interruptLocal();
      cancel();
      if (repeatRequested) {
        repeatRequested = false;
        update({task:''});
      }
      return crypto.randomUUID();
    },
    commit(lastVoice, inputId) {
      pending = first = true;
      output.stop();
      ended = lastVoice;
      committed = performance.now();
      state();
      turnId = inputId;
      api.commit(turnId);
    },
  });

  return {
    focus:output.focus,
    start(model, voice) {
      cascade = model?.mode === 'cascade';
      gemini = model === 'google/gemini-live-1' || model === 'voice-vercel/google/gemini-live-1';
      live = gemini || ['openai/gpt-live-1','gpt-live-1','voice-vercel/openai/gpt-live-1'].includes(model);
      return api.start(model, voice, event);
    },
    frame(samples) {
      if (closed) return;
      if (!live) return input.frame(samples);
      // Live detects speech on the server. Local interruption stops playback only.
      vad = microphoneFrame(vad, samples, rate, output.playing, output.pause);
      if (!liveInput && (vad.accepted || vad.interrupt)) liveInput=crypto.randomUUID();
      if (vad.end) {
        liveInput=undefined;
        vad=initialVoiceActivity();
      }
      if (vad.interrupt) {
        interruptLocal();
        vad = initialVoiceActivity();
        output.stop();
        if (gemini) api.cancel(0);
        interrupted = true;
        state();
      }
      update({rms:vad.rms});
      api.audio(encode(samples), liveInput);
    },
    cancel,
    get streaming() { return input.streaming; },
    resetInput() {
      vad = initialVoiceActivity();
      liveInput=undefined;
      input.resetInput();
    },
    stop() {
      if (closed) return;
      closed = true;
      unwatch?.();
      cancel();
      api.stop(event);
    },
  };
}

export function voiceInput(api, {cascade, overflow, onLevel, speaking, pause, begin, commit}) {
  let captured = 0, inputId, discarding = false;
  let streaming = false, vad = initialVoiceActivity(), preroll = [], lastVoice;

  function frame(samples) {
    const echo = !streaming && speaking();
    vad = microphoneFrame(vad, samples, rate, echo, pause);
    onLevel(vad.rms);
    if (discarding) {
      if (vad.silence >= VAD.silence) {
        discarding = streaming = false;
        vad = initialVoiceActivity();
      }
      return;
    }
    if (!vad.silence) lastVoice = performance.now();
    if (!streaming) {
      preroll.push(samples);
      if (preroll.length > VAD.preroll / VAD.window) preroll.shift();
      if (!vad.interrupt && !vad.accepted) return;
      inputId = begin(echo, preroll.length * VAD.window);
      streaming = true;
      captured = preroll.length - 1;
      for (const chunk of preroll) api.audio(encode(chunk), inputId);
      preroll = [];
    } else api.audio(encode(samples), inputId);
    // Include preroll and pauses, leaving two seconds for transport before ASR expires.
    captured++;
    if (vad.silence < VAD.silence) {
      if (cascade?.()) {
        if (captured * VAD.window < 58000) return;
        discarding = true;
        return overflow(inputId);
      }
      if (vad.speech < 60000) return;
    }
    streaming = false;
    vad = initialVoiceActivity();
    commit(lastVoice, inputId);
  }

  return {
    frame,
    get streaming() { return streaming; },
    resetInput() { streaming = false; pause?.(false); preroll = []; vad = initialVoiceActivity(); },
  };
}
