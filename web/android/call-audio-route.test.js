import { expect, test } from 'bun:test';
import { watchCallAudioRoute } from '../src/call-audio-route.js';

function call() {
  const view = new EventTarget();
  view.document = new EventTarget();
  const events = [];
  const bridge = view.SecretaryCallAudio = {postMessage:action => events.push(action)};
  const connect = () => watchCallAudioRoute({
    recover:() => events.push('resume'),
    onFocus:value => events.push(value),
  }, view);
  const close = connect();
  return {view, bridge, events, connect, close, receive:data => bridge.onmessage({data})};
}

test('отключение и повторное подключение освобождают маршрут и старые обработчики', () => {
  const {view, bridge, events, connect, close} = call();
  const stale = bridge.onmessage;
  close();
  view.dispatchEvent(new Event('pageshow'));
  expect(bridge.onmessage).toBeNull();
  const finish = connect();
  stale({data:'ready'});
  view.dispatchEvent(new Event('pagehide'));
  view.dispatchEvent(new Event('pageshow'));
  finish();
  expect(events).toEqual(['start', 'stop', 'start', 'stop', 'start', 'stop']);
});

test('смена выхода восстанавливает звук только при активном фокусе', () => {
  const {view, events, receive, close} = call();
  receive('ready');
  receive('route');
  receive('interrupted');
  receive('route');
  view.dispatchEvent(new Event('focus'));
  view.dispatchEvent(new Event('pointerup'));
  expect(events).toEqual(['start', true, 'resume', 'resume', false]);
  view.document.hidden = true;
  receive('ready');
  expect(events.at(-1)).toBe(true);
  view.document.hidden = false;
  view.document.dispatchEvent(new Event('visibilitychange'));
  expect(events.at(-1)).toBe('resume');
  close();
});

test('после потери фокуса повторный запрос требует жеста, без циклического захвата', () => {
  const {view, events, receive, close} = call();
  receive('lost');
  view.dispatchEvent(new Event('focus'));
  expect(events).toEqual(['start', false]);
  view.dispatchEvent(new Event('pointerup'));
  view.dispatchEvent(new Event('pointerup'));
  receive('ready');
  expect(events).toEqual(['start', false, 'start', true, 'resume']);
  close();
});

test('переход с динамика на Bluetooth и обратно не меняет выбор системы и не перезапускает звонок', () => {
  const view = new EventTarget(), commands = [], resumed = [];
  view.document = new EventTarget();
  const bridge = view.SecretaryCallAudio = {postMessage:action => commands.push(action)};
  let sink = 'speaker';
  const close = watchCallAudioRoute({
    recover:() => resumed.push(sink),
    onFocus:() => {},
  }, view);
  bridge.onmessage({data:'ready'});
  for (sink of ['A2DP', 'SCO', 'BLE', 'speaker']) bridge.onmessage({data:'route'});
  close();
  expect(resumed).toEqual(['speaker', 'A2DP', 'SCO', 'BLE', 'speaker']);
  expect(commands).toEqual(['start', 'stop']);
});

test('старый APK управляет громкостью только в Cascade, новый мост имеет приоритет', () => {
  const view = new EventTarget();
  view.document = new EventTarget();
  const events = [];
  view.SecretaryCallVolume = {postMessage: action => events.push(action)};
  const connect = cascade => watchCallAudioRoute({cascade, recover() {}, onFocus() {}}, view);
  expect(connect(false)).toBeUndefined();
  const close = connect(true);
  expect(events).toEqual(['start']);
  view.dispatchEvent(new Event('pagehide'));
  view.dispatchEvent(new Event('pageshow'));
  close();
  view.dispatchEvent(new Event('pageshow'));
  expect(events).toEqual(['start','stop','start','stop']);
  view.SecretaryCallAudio = {postMessage: action => events.push('new:'+action)};
  connect(true)();
  expect(events.slice(4)).toEqual(['new:start','new:stop']);
});

test('после pagehide звук ждёт новое подтверждение аудиофокуса', () => {
  const {view, events, receive, close} = call();
  receive('ready');
  view.dispatchEvent(new Event('pagehide'));
  receive('ready');
  view.dispatchEvent(new Event('pageshow'));
  view.dispatchEvent(new Event('focus'));
  expect(events).toEqual(['start', true, 'resume', false, 'stop', 'start']);
  receive('ready');
  expect(events.slice(-2)).toEqual([true, 'resume']);
  close();
});
