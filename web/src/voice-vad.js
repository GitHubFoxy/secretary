export const VAD = { preroll:1375, window:25, speech:300, interrupt:250, silence:800, floor:0.004, noiseFactor:2, echoFloor:0.024, noiseRate:0.02 };

// Ищем повторение звуковой волны в диапазоне основного тона речи.
// Для оценки достаточно примерно 8 кГц даже на входе 48 кГц.
export function hasVoice(samples, rate, correlation = 0.6, normalize = false) {
  const step = Math.max(1, Math.round(rate / 8000));
  const size = Math.floor(samples.length / step);
  const maxLag = Math.min(Math.floor(size / 2), Math.floor(rate / step / 80));
  let crossedZero = false;
  for (let lag = Math.floor(rate / step / 800); lag <= maxLag; lag++) {
    let cross = 0, energy = 0, delayedEnergy = 0;
    for (let i = lag * step; i < samples.length; i += step) {
      const a = samples[i], b = samples[i - lag * step];
      cross += a * b;
      energy += a * a;
      delayedEnergy += b * b;
    }
    if (cross < 0) crossedZero = true;
    if (!crossedZero || lag < rate / step / 400) continue;
    // После шумного согласного амплитуда гласной может резко измениться за один период.
    const scale = normalize ? Math.sqrt(energy * delayedEnergy) : (energy + delayedEnergy) / 2;
    if (cross > correlation * scale) return true;
  }
  return false;
}

export function microphoneFrame(state, samples, rate, speaking, pause) {
  const step = Math.max(1, Math.round(rate / 24000));
  let energy = 0, difference = 0, quiet = 0;
  for (let i = 0; i < samples.length; i++) {
    energy += samples[i] ** 2;
    quiet = Math.abs(samples[i]) < VAD.floor ? quiet + 1 : 0;
    if (speaking && i >= step) difference += (samples[i] - samples[i - step]) ** 2;
  }
  const rms = Math.sqrt(energy / samples.length);
  const noisy = difference > 0.6 * energy;
  const voiced = rms >= VAD.floor && hasVoice(samples, rate, state.onset ? 0.5 : undefined, !!state.onset && !noisy);
  const hiss = noisy && !voiced && rms > Math.max(VAD.floor, state.noise * VAD.noiseFactor);
  const next = voiceActivity(state, rms, speaking, voiced && !noisy, hiss);
  if (!next.interrupted && next.candidate !== state.candidate) pause?.(next.candidate);
  // Only credit the partial last window if the entire following pause
  // is quiet. Even a short onset in the boundary window vetoes early commit.
  const quietTail = !speaking && (next.silence === 0
    ? quiet >= rate * 0.010
    : state.quietTail && quiet === samples.length);
  const end = next.end || (quietTail && next.accepted && next.silence === VAD.silence - VAD.window);
  return {...next, rms, quietTail, end};
}

// A short syllable can have only 75 ms of pitch. Look for a rise into
// the vowel, ignoring the first, possibly partial frame of a loud burst.
function shortReply(frames) {
  return frames.filter(frame => frame.active).length >= 3 &&
    frames.slice(2).some(frame => frame.active && frame.rms > frames[1].rms * 1.4);
}

function playbackFloor(state) {
  if (!state.voicedMs) return VAD.echoFloor;
  // A single peak must not turn a quiet gap between loud syllables into speech.
  if (state.transition) return VAD.floor;
  if (state.onset) return VAD.echoFloor * 0.75;
  return state.loud ? VAD.echoFloor : VAD.floor;
}

export function voiceActivity(state, rms, speaking, voiced = true, hiss = false) {
  const threshold = Math.max(speaking ? playbackFloor(state) : VAD.floor, state.noise * VAD.noiseFactor);
  const active = voiced && rms > threshold;
  const rate = rms < state.noise ? 0.25 : VAD.noiseRate;
  const noise = active || speaking ? state.noise : state.noise + (rms - state.noise) * rate;
  // Playback can resume between PCM packets while a new utterance is
  // already in progress. Never carry playback echo into the quiet mode.
  const resume = speaking && !state.speaking && state.continuous >= 75;
  const continuous = active ? (speaking === state.speaking || resume ? state.continuous : 0) + VAD.window : 0;
  // A single weak pitch window surrounded by silence can be a reflection.
  // Wait for the next window before restoring the gap: speech may resume
  // even in the final 25 ms. Never discount a frame while interrupting.
  const weakGap = !speaking && state.accepted && active && rms < 2 * VAD.floor &&
    state.silence >= VAD.speech && state.silence <= VAD.silence - VAD.speech
    ? state.silence + VAD.window : 0;
  const isolated = !speaking && rms < VAD.floor && state.weakGap > 0;
  const silence = active ? 0 : (isolated ? state.weakGap : state.silence) + VAD.window;
  // Pitch can disappear inside a sustained vowel. Keep the candidate briefly,
  // but only voiced windows count towards cancellation.
  const gap = state.gap + (active ? 0 : VAD.window);
  const keep = speaking && rms > threshold && state.voicedMs > 0 && gap <= 150;
  const voicedMs = keep ? state.voicedMs + (active ? VAD.window : 0) : speaking ? continuous : 0;
  // Retain quiet syllables after a transition between voice and a fricative.
  const peak = rms >= 2 * VAD.echoFloor;
  const loud = voicedMs > 0 && (state.loud || peak);
  const transition = voicedMs > 0 && (state.transition || (state.voicedMs > 0 && hiss) || (state.onset > 0 && peak));
  const onset = !speaking ? 0 : hiss ? 200 : Math.max(0, state.onset - VAD.window);
  const recentVoice = !speaking ? 0 : continuous >= 125 ? 125 : Math.max(0, state.recentVoice - VAD.window);
  const vowels = onset && !hiss ? state.vowels + (active ? VAD.window : 0) : 0;
  const interrupt = speaking && (voicedMs >= VAD.interrupt || vowels >= 75 || (hiss && state.recentVoice > 0));
  const candidate = speaking && (voicedMs >= 175 || vowels >= 50 || (state.candidate && silence > 0 && silence <= 50));
  const interrupted = state.interrupted || interrupt;
  const confirm = speaking ? VAD.interrupt : state.speech ? VAD.window : 75;
  const added = continuous < confirm ? 0 : continuous === confirm ? continuous : VAD.window;
  const speech = state.speech + added;
  const syllable = speaking || interrupted || state.accepted || rms <= threshold
    ? [] : [...state.syllable.slice(-5), {rms, active}];
  const accepted = state.accepted || speech >= VAD.speech || shortReply(syllable);
  return {noise, speech, accepted, syllable, continuous, silence, weakGap, speaking, voicedMs, loud, transition, gap:keep ? gap : 0, recentVoice, onset, vowels, candidate, interrupt, interrupted,
    end:(interrupted || accepted) && silence >= VAD.silence};
}

export const initialVoiceActivity = () => ({accepted:false, syllable:[], noise:VAD.floor / VAD.noiseFactor, voicedMs:0, loud:false, transition:false, gap:0, recentVoice:0, onset:0, vowels:0, candidate:false, interrupted:false, speech:0, continuous:0, silence:0, weakGap:0, quietTail:false, speaking:false});
