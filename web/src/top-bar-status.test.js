import { expect, test } from 'bun:test';
import { topBarStatus, workingAgents } from './top-bar-status.js';

const turn = { secretary:true, status:'running', experimentalMode:true, connected:true, sessionsReceived:true };
const online = { label:'На связи', pulse:false };
const active = { label:'Работаю…', pulse:true };

test('в Мессенджере пульсирует только активный ход Secretary', () => {
  expect(topBarStatus(turn)).toEqual(active);
  for (const status of ['idle', 'stopped', 'interrupted']) {
    expect(topBarStatus({...turn, status})).toEqual(online);
  }
});

test('работа Specialist и Worker не включает пульсацию в главном чате и их собственных чатах', () => {
  const secretary = { id:1, secretary:true, status:'idle' };
  const specialist = { id:2, secretary:false, status:'running' };
  const worker = { id:3, secretary:false, status:'running' };
  const sessions = [secretary, specialist, worker];
  expect(workingAgents(sessions)).toEqual([specialist, worker]);
  expect(topBarStatus({...turn, ...secretary})).toEqual(online);
  expect(topBarStatus({...turn, ...specialist})).toEqual({label:'Работаю…', pulse:false});
  secretary.status = 'running';
  expect(workingAgents(sessions)).toEqual([specialist, worker]);
  expect(topBarStatus({...turn, ...secretary})).toEqual(active);
});

test('в обычном режиме Secretary остаётся на связи во время хода', () => {
  expect(topBarStatus({...turn, experimentalMode:false})).toEqual(online);
});

test('нет связи важнее активного хода, после переподключения ждём свежего статуса', () => {
  expect(topBarStatus({...turn, connected:false})).toEqual({label:'Нет связи', pulse:false});
  expect(topBarStatus({...turn, sessionsReceived:false})).toEqual(online);
  expect(topBarStatus({...turn, status:'idle'})).toEqual(online);
  expect(topBarStatus(turn)).toEqual(active);
});
