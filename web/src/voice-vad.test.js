import { expect, test } from 'bun:test';
import { microphoneFrame, hasVoice, initialVoiceActivity, voiceActivity, VAD } from './voice-vad.js';
function frames(state, rms, count, speaking = false, voiced = true) {
  for (let i = 0; i < count; i++) state = voiceActivity(state, rms, speaking, voiced);
  return state;
}
test('реплика заканчивается только после достаточной речи и паузы', () => {
  let state = frames(initialVoiceActivity(), 0.05, 11);
  state = frames(state, 0, 32);
  expect(state.end).toBe(false);
  state = frames(state, 0.05, 1);
  state = frames(state, 0, 31);
  expect(state.end).toBe(false);
  expect(frames(state, 0, 1).end).toBe(true);
});
test('перебивание требует непрерывной речи, порог при озвучке выше', () => {
  let state = frames(initialVoiceActivity(), VAD.floor * 1.5, 20, true);
  expect(state.interrupt).toBe(false);
  state = frames(state, 0.08, 9, true);
  expect(state.interrupt).toBe(false);
  expect(frames(state, 0.08, 1, true).interrupt).toBe(true);
  expect(frames(state, 0, 1, true).continuous).toBe(0);
});
test('уровень шума адаптируется к тихому фону', () => {
  const state = frames(initialVoiceActivity(), 0.01, 300, false, false);
  expect(state.noise).toBeGreaterThan(0.009);
  expect(frames(state, 0.02, 40).end).toBe(false);
});

test('разрозненные щелчки и короткие отголоски озвучки не складываются в реплику', () => {
  for (const speaking of [false, true]) {
    let state = initialVoiceActivity();
    for (let i = 0; i < 20; i++) {
      state = frames(state, 0.08, speaking ? 8 : 2, speaking);
      state = frames(state, 0, 4, speaking);
    }
    expect(frames(state, 0, 32).end).toBe(false);
  }
});

test('широкополосный шум не запускает VAD, тихий голос после него сохраняется', () => {
  let seed = 42, state = initialVoiceActivity();
  for (let i = 0; i < 80; i++) {
    const samples = Float32Array.from({length:1024}, () => (seed = seed * 16807 % 2147483647) / 2147483647 - 0.5);
    state = voiceActivity(state, 0.03, false, hasVoice(samples, 48000));
  }
  state = frames(state, 0, 12);
  expect(state.end).toBe(false);
  const quiet = Float32Array.from({length:1024}, (_, i) => 0.008 * Math.sin(2 * Math.PI * 180 * i / 48000));
  state = frames(state, 0.0056, 12, false, hasVoice(quiet, 48000));
  expect(frames(state, 0, 32).end).toBe(true);
});

test('гул сети не считается голосом', () => {
  for (const hz of [50, 60]) {
    const hum = Float32Array.from({length:1024}, (_, i) => 0.1 * Math.sin(2 * Math.PI * hz * i / 48000));
    expect(hasVoice(hum, 48000)).toBe(false);
  }
});

test('короткая речь после шумного согласного завершается даже без 300 мс тона', () => {
  const onset = voiceActivity(initialVoiceActivity(), 0.02, true, false, true);
  const candidate = frames(onset, 0.08, 2, true);
  expect(candidate.candidate).toBe(true);
  expect(candidate.interrupt).toBe(false);
  const confirmed = frames(candidate, 0.08, 1, true);
  expect(confirmed.interrupt).toBe(true);
  expect(frames(confirmed, 0, 32).end).toBe(true);
  expect(frames(candidate, 0, 32, true).end).toBe(false);
});

test('шумовой импульс, длинный шум, слабое эхо и короткий тон не отменяют ответ', () => {
  let seed = 43;
  const noise = () => Float32Array.from({length:600}, () => ((seed = seed * 16807 % 2147483647) / 2147483647 - 0.5) * 0.2);
  const tone = amplitude => Float32Array.from({length:600}, (_, i) => amplitude * Math.sin(i * Math.PI / 60));
  for (const [sample, count] of [[noise, 3], [noise, 20], [() => tone(0.02), 20], [() => tone(0.1), 6]]) {
    let state = initialVoiceActivity();
    const pauses = [];
    for (let i = 0; i < count + 32; i++) {
      state = microphoneFrame(state, i < count ? sample() : new Float32Array(600), 24000, true, value => pauses.push(value));
    }
    expect(state.interrupted).toBe(false);
    expect(pauses).toEqual([]);
  }
});

test('mini #369 normal: потеря тона внутри громкого «Аааааааааа» не возвращает озвучку', () => {
  // 25 ms windows from the synthetic normal.wav, resampled to 24 and 48 kHz.
  for (const gap of [2, 5]) {
    let state = frames(initialVoiceActivity(), 0.1, 8, true);
    expect(state.candidate).toBe(true);
    state = frames(state, 0.1, gap, true, false);
    expect(state.candidate).toBe(true);
    expect(state.interrupt).toBe(false);
    state = frames(state, 0.1, 2, true);
    expect(state.interrupt).toBe(true);
    expect(frames(state, 0, 32).end).toBe(true);
  }
});

test('тишина и затянувшийся шум сбрасывают кандидата на перебивание', () => {
  for (const [level, count] of [[0, 4], [0.1, 8]]) {
    let state = frames(initialVoiceActivity(), 0.1, 8, true);
    state = frames(state, level, count, true, false);
    expect(state.candidate).toBe(false);
    expect(frames(state, 0.1, 2, true).interrupt).toBe(false);
  }
});

test('#369 390-barge: короткие потери тона суммарно ограничены 150 мс', () => {
  // Left channel, run 1. Each '+' is voiced, 'x' is loud but lacks pitch.
  function replay(trace) {
    let state = initialVoiceActivity();
    for (const window of trace) state = voiceActivity(state, 0.1, true, window === '+');
    return state;
  }
  expect(replay('++x+++xxx++').candidate).toBe(true);
  expect(replay('++x+++xxx++x+x++').interrupt).toBe(true);
  expect(replay('++x+++xxx++x+xx++').interrupt).toBe(false);
});

test('шумный импульс с периодической составляющей не подтверждает сам себя как речь', () => {
  let seed = 6, state = initialVoiceActivity();
  for (let i = 0; i < 7; i++) {
    const burst = Float32Array.from({length:600}, (_, j) => {
      seed = seed * 16807 % 2147483647;
      return 0.1 * Math.sin(j * Math.PI / 60) + 0.2 * (seed / 2147483647 - 0.5);
    });
    state = microphoneFrame(state, burst, 24000, true);
  }
  expect(state.interrupted).toBe(false);
});

test('#369 early/390-stop: затухание гласной после шипения не теряет третий голосовой кадр', () => {
  for (const rate of [24000, 44100, 48000]) {
    let seed = 12;
    const size = rate === 24000 ? 600 : 1024;
    const hiss = Float32Array.from({length:size}, () => ((seed = seed * 16807 % 2147483647) / 2147483647 - 0.5) * 0.05);
    const tone = hiss.map((_, i) => 0.2 * Math.sin(2 * Math.PI * 180 * i / rate));
    const fading = tone.map((x, i) => x * (1 - i / size) ** 5);
    let state = initialVoiceActivity();
    for (const frame of [hiss, tone, tone]) state = microphoneFrame(state, frame, rate, true);
    expect(state.candidate).toBe(true);
    expect(state.interrupt).toBe(false);
    expect(microphoneFrame(state, fading, rate, true).interrupt).toBe(true);
  }
});

test('самостоятельное «семь» с короткой гласной завершается после паузы', () => {
  let state = frames(initialVoiceActivity(), 0.05, 4, false, false);
  for (const rms of [0.08, 0.15, 0.19, 0.19]) state = voiceActivity(state, rms, false);
  expect(state.interrupted).toBe(false);
  expect(frames(state, 0, 31).end).toBe(false);
  expect(frames(state, 0, 32).end).toBe(true);
});

test('затухающий кашель с шумовым хвостом не считается коротким ответом', () => {
  let state = initialVoiceActivity();
  for (const rms of [0.03, 0.28, 0.25, 0.24, 0.23, 0.21, 0.19, 0.18, 0.13]) {
    state = voiceActivity(state, rms, false);
  }
  state = frames(state, 0.03, 6, false, false);
  expect(frames(state, 0, 32).end).toBe(false);
});

test('нарастание громкости при озвучке не подтверждает самостоятельную реплику', () => {
  let state = initialVoiceActivity();
  for (const rms of [0.04, 0.06, 0.1, 0.12]) state = voiceActivity(state, rms, true);
  state = frames(state, 0.15, 2);
  expect(frames(state, 0, 32).end).toBe(false);
});

test('при озвучке тихий промежуток между громкими слогами не склеивает их в перебивание', () => {
  for (const [first, dip, last] of [[2, 0.02, 5], [4, 0.009, 4]]) {
    let state = frames(initialVoiceActivity(), 0.12, first, true);
    state = frames(state, dip, 3, true);
    state = frames(state, 0.1, last, true);
    expect(state.interrupted).toBe(false);
    expect(state.candidate).toBe(false);
  }
});

test('слабый отголосок после шипения и двух пиков не подтверждает короткую команду', () => {
  let state = voiceActivity(initialVoiceActivity(), 0.01, true, false, true);
  state = frames(state, 0.035, 2, true);
  expect(state.candidate).toBe(true);
  state = frames(state, 0.014, 6, true);
  expect(state.interrupted).toBe(false);
  expect(state.candidate).toBe(false);
});
