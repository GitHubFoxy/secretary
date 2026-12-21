export const VAD = { window:25, speech:300, interrupt:250, silence:800, floor:0.004, noiseFactor:2, echoFloor:0.024, noiseRate:0.02 };

// Ищем повторение звуковой волны в диапазоне основного тона речи.
// Для оценки достаточно примерно 8 кГц даже на входе 48 кГц.
export function hasVoice(samples, rate) {
  const step = Math.max(1, Math.round(rate / 8000));
  const size = Math.floor(samples.length / step);
  const maxLag = Math.min(Math.floor(size / 2), Math.floor(rate / step / 80));
  let crossedZero = false;
  for (let lag = Math.floor(rate / step / 800); lag <= maxLag; lag++) {
    let cross = 0, energy = 0;
    for (let i = lag * step; i < samples.length; i += step) {
      const a = samples[i], b = samples[i - lag * step];
      cross += a * b;
      energy += a * a + b * b;
    }
    if (cross < 0) crossedZero = true;
    if (crossedZero && lag >= rate / step / 400 && 2 * cross > 0.6 * energy) return true;
  }
  return false;
}

export function voiceActivity(state, rms, speaking, voiced = true) {
  const threshold = Math.max(speaking ? VAD.echoFloor : VAD.floor, state.noise * VAD.noiseFactor);
  const active = voiced && rms > threshold;
  const rate = rms < state.noise ? 0.25 : VAD.noiseRate;
  const noise = active || speaking ? state.noise : state.noise + (rms - state.noise) * rate;
  const continuous = active ? (speaking === state.speaking ? state.continuous : 0) + VAD.window : 0;
  const interrupt = speaking && continuous >= VAD.interrupt;
  const confirm = speaking ? VAD.interrupt : state.speech ? VAD.window : 75;
  const added = continuous < confirm ? 0 : continuous === confirm ? continuous : VAD.window;
  const speech = state.speech + added;
  const silence = active ? 0 : state.silence + VAD.window;
  return {noise, speech, continuous, silence, speaking, interrupt, end:speech >= VAD.speech && silence >= VAD.silence};
}

export const initialVoiceActivity = () => ({noise:VAD.floor / VAD.noiseFactor, speech:0, continuous:0, silence:0, speaking:false});
