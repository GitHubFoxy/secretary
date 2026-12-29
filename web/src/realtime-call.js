import { playback, resumeAudio, watchCallAudio } from './speech.js';
import { VAD, microphoneFrame, initialVoiceActivity } from './voice-vad.js';

export const rate = 24000;

function encode(samples) {
  const pcm = new DataView(new ArrayBuffer(samples.length * 2));
  samples.forEach((value, i) => pcm.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(value * 32768))), true));
  const bytes = new Uint8Array(pcm.buffer);
  return bytes.toBase64 ? bytes.toBase64() : btoa(String.fromCharCode(...bytes));
}

export function realtimeCall(api, context, update, fail) {
  let closed = false, pending = false, ended, committed;
  let turnId, finished, receivedAudio;
  const seenTurns = new Set();
  // Local synthesis may span several packets and pauses, independently of done.
  const closedLocal = new Set();
  const openLocal = new Set();
  const deferred = [];
  let localPlaying = false, localTurn;
  let cascade = false, repeatRequested = false;
  let gemini = false, live = false, lastPacket = 0, quiet = 0, interrupted = false, vad = initialVoiceActivity();
  let first, echoUntil = 0;
  const unwatch = typeof document === "undefined" ? null : watchCallAudio(document, window, () => resumeAudio(context));
  const output = playback(context, () => {
    echoUntil = context.currentTime + 0.2;
    localPlaying = false;
    if (closedLocal.has(localTurn)) localTurn = undefined;
    confirm();
    flushLocal();
    state();
  });

  function confirm() {
    if (!finished || output.playing || closed) return;
    finished = false;
    api.played(turnId);
  }

  let phase = '';
  function state() {
    const next = output.playing ? 'Озвучиваю' : pending || localTurn ? 'Готовлю ответ' : '';
    if (next === phase) return;
    phase = next;
    update({phase});
  }

  function interruptLocal() {
    for (const id of openLocal) closedLocal.add(id);
    openLocal.clear();
    deferred.length = 0;
  }

  function cancel() {
    interruptLocal();
    if (turnId) closedLocal.add(turnId);
    if (!pending && !output.playing && !localTurn) return;
    const cancelLocal = !!localTurn && !!turnId;
    localTurn = undefined;
    pending = finished = first = false;
    const heard = output.heard;
    output.stop();
    state();
    echoUntil = context.currentTime + 0.2;
    if (cancelLocal || !localPlaying) api.cancel(Math.max(0, Math.floor(heard * 1000)), turnId);
    localPlaying = false;
  }

  function flushLocal() {
    if (!deferred.length || pending || input.streaming || (output.playing && !localPlaying)) return;
    try {
      for (const audio of deferred) play(audio, true);
    } catch {
      fail('Не удалось воспроизвести ответ');
    }
    deferred.length = 0;
  }

  function play(data, local = false) {
    const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(data) : Uint8Array.from(atob(data), c => c.charCodeAt(0));
    if (!bytes.length) return;
    if (bytes.length % 2) throw new Error('PCM16');
    const pcm = new DataView(bytes.buffer);
    const buffer = context.createBuffer(1, bytes.length / 2, rate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < channel.length; i++) channel[i] = pcm.getInt16(i * 2, true) / 32768;
    const onset = first || (live && !local) ? channel.findIndex(x => Math.abs(x) > 0.008) : -1;
    if (live && !local) {
      // Continuous PCM also contains silence. Don't animate the face during pauses.
      if (onset >= 0) quiet = 0;
      else quiet += buffer.duration;
      if (quiet >= 0.2 || context.currentTime - lastPacket >= 0.3) interrupted = false;
      lastPacket = context.currentTime;
      if (interrupted || quiet >= 0.2) return;
    }
    const measure = first && onset >= 0;
    if (measure) first = false;
    // A focus change may reschedule a block before its first audible sample.
    output.add(buffer, !measure ? undefined : (start, offset) => {
      if (offset > onset / rate) return;
      const sound = performance.now() + 1000 * (start + onset / rate - offset - context.currentTime + (context.baseLatency || 0) + (context.outputLatency || 0));
      update({latency:[Math.round(sound - ended), Math.round(sound - committed)]});
    });
    localPlaying = local;
    if (!local) receivedAudio = true;
    state();
  }

  function event({kind, audio, message, turnId:id, parentTurnId, utterances}) {
    if (closed) return;
    if (kind === 'ready' && utterances) live = gemini = false;
    if (parentTurnId && (parentTurnId !== turnId || closedLocal.has(parentTurnId))) return;
    if (kind === 'deviceAborted') {
      if (id && id === localTurn) {
        interruptLocal();
        closedLocal.add(id);
        localTurn = undefined;
        localPlaying = first = false;
        output.stop();
        state();
      }
      return;
    }
    if (kind === 'devicePending' || kind === 'secretaryStart') {
      if (id && id === turnId && !closedLocal.has(id)) {
        localTurn = id;
        state();
      }
      return;
    }
    if (kind === 'secretaryEnd') {
      if (!id) return;
      openLocal.delete(id);
      closedLocal.add(id);
      if (id === localTurn && (parentTurnId || (!output.playing && !deferred.length))) {
        localTurn = undefined;
        state();
      }
      return;
    }
    if (kind === 'secretaryAudio') {
      if (!id || closedLocal.has(id) || (localTurn && id !== localTurn)) return;
      if (parentTurnId) localTurn = id;
      openLocal.add(id);
      deferred.push(audio);
      flushLocal();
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
      if (!id || seenTurns.has(id) || closedLocal.has(id) || openLocal.has(id)) return false;
      seenTurns.add(id);
      if (pending || input.streaming || output.playing) return false;
      pending = true;
      receivedAudio = finished = first = false;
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
      finished = id === turnId && receivedAudio;
      confirm();
      flushLocal();
      state();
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
      cancel();
      if (repeatRequested) {
        repeatRequested = false;
        update({task:''});
      }
      return crypto.randomUUID();
    },
    commit(lastVoice, inputId) {
      pending = first = true;
      receivedAudio = false;
      seenTurns.add(inputId);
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
      if (vad.interrupt) {
        interruptLocal();
        vad = initialVoiceActivity();
        output.stop();
        if (gemini) api.cancel(0);
        interrupted = true;
        state();
      }
      update({rms:vad.rms});
      api.audio(encode(samples));
    },
    cancel,
    get streaming() { return input.streaming; },
    resetInput() {
      vad = initialVoiceActivity();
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
    if (!vad.silence && !vad.weakGap) lastVoice = performance.now();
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
    if (!vad.end) {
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
