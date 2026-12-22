import { expect, test } from 'bun:test';
import { createSpeechPlayer, watchCallAudio } from './speech.js';

test('планирует PCM по порядку, сохраняет неполный сэмпл и останавливает звук', () => {
  const played = [], states = [], playing = [];
  class FakeAudioContext {
    state = 'running'; currentTime = 1; destination = {};
    createBuffer(_, count, rate) { return {duration:count / rate, getChannelData:() => new Float32Array(count)}; }
    createBufferSource() {
      const source = {connect() {}, start:time => played.push({time, source}), stop() { source.stopped = true; }};
      return source;
    }
  }
  const player = createSpeechPlayer(value => states.push(value), FakeAudioContext, value => playing.push(value));
  player.start();
  expect(playing.at(-1)).toBe(false);
  expect(player.audio(btoa('\x00\x00\x01'), 2)).toBe(true);
  expect(playing.at(-1)).toBe(true);
  player.audio(btoa('\x00\x00\x00'), 2);
  expect(played.map(item => item.time)).toEqual([1, 1.5]);
  player.done();
  expect(states.at(-1)).toBe(true);
  player.stop();
  expect(played.every(item => item.source.stopped)).toBe(true);
  expect(states.at(-1)).toBe(false);
  expect(playing.at(-1)).toBe(false);
  player.audio(btoa('\x00\x00'), 2);
  expect(played).toHaveLength(2);
});

test('каскад сохраняет PCM на паузе и сбрасывает его при разрыве связи', () => {
  const starts = [], playing = [];
  class Context {
    currentTime = 0;
    createBuffer(_, length, rate) { return {duration:length / rate, getChannelData:() => new Float32Array(length)}; }
    createBufferSource() { return {connect() {}, stop() {}, start(at, offset) { starts.push([at, offset]); }}; }
  }
  const player = createSpeechPlayer(() => {}, Context, value => playing.push(value));
  player.start();
  player.audio('AAAA', 2);
  player.pause(true);
  player.audio('AAAA', 2);
  player.done();
  expect(playing.at(-1)).toBe(true);
  expect(starts).toHaveLength(1);
  player.pause(false);
  expect(starts).toEqual([[0, 0], [0, 0], [0.5, 0]]);
  player.pause(true);
  player.stop();
  player.pause(false);
  expect(starts).toHaveLength(3);
  expect(playing.at(-1)).toBe(false);
});

test('после speech_done возврат в звонок возобновляет остаток ответа без повторного запуска', () => {
  const page = new EventTarget(), view = new EventTarget();
  let context, starts = 0, resumes = 0;
  class Context {
    constructor() { context = this; }
    currentTime = 0;
    state = 'running';
    resume() { resumes++; this.state = 'running'; return Promise.resolve(); }
    createBuffer() { return {duration:1, getChannelData:() => new Float32Array(1)}; }
    createBufferSource() { return {connect() {}, stop() {}, start() { starts++; }}; }
  }
  const player = createSpeechPlayer(() => {}, Context);
  player.start();
  player.audio('AAA=', 1);
  player.done();
  const dispose = watchCallAudio(page, view, player.recover);
  context.state = 'suspended';
  page.hidden = true;
  page.dispatchEvent(new Event('visibilitychange'));
  expect(resumes).toBe(0);
  page.hidden = false;
  page.dispatchEvent(new Event('visibilitychange'));
  expect(context.state).toBe('running');
  context.state = 'interrupted';
  view.dispatchEvent(new Event('focus'));
  expect(context.state).toBe('running');
  context.state = 'suspended';
  page.dispatchEvent(new Event('pointerup'));
  expect(resumes).toBe(3);
  expect(starts).toBe(1);
  dispose();
  context.state = 'suspended';
  page.dispatchEvent(new Event('pointerup'));
  expect(resumes).toBe(3);
});

test('возврат после остановки не активирует аудиовыход', () => {
  let resumes = 0;
  class Context {
    state = 'suspended';
    resume() { resumes++; return Promise.resolve(); }
  }
  const player = createSpeechPlayer(() => {}, Context);
  player.unlock();
  player.start();
  player.stop();
  player.recover();
  expect(resumes).toBe(1);
});

test('фокус Android и пауза распознавания независимо удерживают остаток PCM', async()=>{
  const {playback} = await import('./speech.js');
  const starts = [];
  const ctx = {currentTime:0,createBufferSource:()=>({connect(){},stop(){},start(at,offset){starts.push([at,offset]);}})};
  const output = playback(ctx,()=>{});
  output.focus(false);
  output.add({duration:2});
  expect(starts).toEqual([]);
  output.focus(true);
  ctx.currentTime = 0.75;
  output.pause(true);
  output.focus(false);
  output.add({duration:1});
  output.pause(false);
  ctx.currentTime = 3;
  expect(output.heard).toBe(0.75);
  expect(starts).toEqual([[0,0]]);
  output.focus(true);
  expect(starts).toEqual([[0,0],[3,0.75],[4.25,0]]);
  output.focus(false);
  output.stop();
  output.add({duration:1});
  expect(starts).toHaveLength(3);
  output.pause(true);
  output.focus(true);
  expect(starts).toHaveLength(3);
  output.pause(false);
  expect(starts.at(-1)).toEqual([3,0]);
});
