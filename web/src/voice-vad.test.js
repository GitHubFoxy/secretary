import { expect, test } from 'bun:test';
import { hasVoice, initialVoiceActivity, voiceActivity, VAD } from './voice-vad.js';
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
