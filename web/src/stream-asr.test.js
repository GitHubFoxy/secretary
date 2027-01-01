import { test, expect, afterEach } from 'bun:test';
import { streamRecognition } from './stream-recognition.js';

const globals = ['MediaRecorder', 'AudioContext', 'OfflineAudioContext'];
const original = globals.map(name => globalThis[name]);
afterEach(() => globals.forEach((name, i) => {
  if (original[i] === undefined) delete globalThis[name];
  else globalThis[name] = original[i];
}));

function turn(options = {}) {
  const result = [], packets = [], pending = Promise.withResolvers();
  let active = true, commits = 0;
  globalThis.MediaRecorder = class {
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      this.ondataavailable({data:new Blob(['mock'])});
      this.onstop();
    }
  };
  globalThis.OfflineAudioContext = class {
    constructor(_, length, rate) { expect(rate).toBe(16000); }
    async decodeAudioData() { return {length:16000,numberOfChannels:2}; }
    createBufferSource() { return {connect() {}, start() {}}; }
    async startRendering() { return {getChannelData:() => new Float32Array(16000).fill(0.5)}; }
  };
  const call = streamRecognition({
    start() {}, audio(data) { packets.push(atob(data)); },
    commit() { commits++; return pending.promise; }, stop() {},
  }, {}, {
    active:() => active, speaking:() => false, onLevel() {}, recognizing() {}, ...options,
    deliver:item => result.push(item), fail:message => { throw Error(message); },
  });
  return {
    result, packets, pending, call, disconnect() { active = false; },
    async speak() {
      await call.start();
      expect(call.busy).toBe(false);
      const tone = Float32Array.from({length:600}, (_, i) => Math.sin(i * Math.PI / 60) * 0.1);
      for (let i = 0; i < 16; i++) call.frame(tone);
      expect(call.busy).toBe(true);
      for (let i = 0; i < 40; i++) call.frame(new Float32Array(600));
      expect(commits).toBe(1);
      expect(call.busy).toBe(true);
    },
  };
}

test('ASR передаёт PCM и отдаёт текст без WAV', async () => {
  const t = turn();
  await t.speak();
  expect(t.packets).toHaveLength(48);
  expect(t.packets[0]).toHaveLength(1200);
  t.pending.resolve('Привет');
  await t.pending.promise;
  expect(t.result[0].transcript).toBe('Привет');
  expect(t.result[0].wav).toBeUndefined();
});

test('после ошибки commit активный звонок получает WAV 16 кГц', async () => {
  const t = turn();
  await t.speak();
  t.pending.reject(Error());
  await new Promise(setImmediate);
  expect(t.result).toHaveLength(1);
  const wav = new DataView(t.result[0].wav);
  expect(wav.getUint32(0)).toBe(0x52494646);
  expect(wav.getUint32(24, true)).toBe(16000);
});

test('mute и потеря связи блокируют запоздалый текст и WAV', async () => {
  for (const mute of [true, false]) for (const error of [true, false]) {
    const t = turn();
    await t.speak();
    if (mute) t.call.stop();
    else t.disconnect();
    if (error) t.pending.reject(Error());
    else t.pending.resolve('Привет');
    await new Promise(setImmediate);
    expect(t.result).toEqual([]);
  }
});

test('короткое перебивание сохраняет шумный согласный в начале PCM', async () => {
  const events = [];
  const t = turn({speaking:() => true, pause:value => events.push(value), interrupt:() => events.push('stop')});
  await t.call.start();
  let seed = 41;
  const noise = Float32Array.from({length:600}, () => ((seed = seed * 16807 % 2147483647) / 2147483647 - 0.5) * 0.05);
  const tone = noise.map((_, i) => Math.sin(i * Math.PI / 60) * 0.1);
  t.call.frame(noise);
  t.call.frame(tone);
  t.call.frame(tone);
  expect(events).toEqual([true]);
  expect(t.packets).toHaveLength(0);
  t.call.frame(tone);
  expect(events).toEqual([true, 'stop']);
  expect(t.packets).toHaveLength(4);
  expect(t.packets[0]).not.toBe(t.packets[1]);
  for (let i = 0; i < 32; i++) t.call.frame(new Float32Array(600));
  t.pending.resolve('Стоп');
  await t.pending.promise;
  expect(t.result[0].immediate).toBe(true);
});

test('ASR сохраняет тихое начало перебивания на 100-й мс озвучки', async () => {
  const events = [];
  const t = turn({speaking:() => true, pause:value => events.push(value), interrupt:() => events.push('stop')});
  await t.call.start();
  const quiet = Float32Array.from({length:600}, (_, i) => 0.015 * Math.sin(i * Math.PI / 60));
  for (let i = 0; i < 4; i++) t.call.frame(new Float32Array(600));
  const prefix = quiet.map(x => x / 2);
  for (let i = 0; i < 25; i++) t.call.frame(prefix);
  expect(events).toEqual([]);
  for (let i = 0; i < 2; i++) t.call.frame(quiet.map(x => x * 3));
  for (let i = 0; i < 8; i++) t.call.frame(quiet);
  expect(events).toEqual([true, 'stop']);
  const first = new Int16Array(prefix.map(x => Math.round(x * 32768)));
  const pcm = String.fromCharCode(...new Uint8Array(first.buffer));
  expect(t.packets.slice(-35, -10)).toEqual(Array(25).fill(pcm));
  t.call.stop();
});
