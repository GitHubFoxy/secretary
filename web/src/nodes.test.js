import { expect, test } from 'bun:test';
import { machineLabel, pairingOrigin } from './nodes.js';

test('адрес для команды сопряжения ограничен HTTPS origin', () => {
  for (const origin of ['https://host.test:8443', 'https://[::1]']) expect(pairingOrigin(origin)).toBe(origin);
  for (const unsafe of ['http://host', 'https://a@b', 'https://a/path', 'https://a;id', 'https://a$(id)', 'https://a?code=x']) {
    expect(pairingOrigin(unsafe)).toBeNull();
  }
});

test('пропавшая машина не становится Host, потеря связи с Host не подтверждает статус Node', () => {
  const nodes = [{id:'n1', name:'Laptop', online:true}];
  expect(machineLabel(null, nodes)).toBe('Host');
  expect(machineLabel('n1', nodes, false)).toBe('Laptop · Статус неизвестен');
  expect(machineLabel('n1', [])).toBe('Машина · Статус неизвестен');
});

test('повторное подключение с тем же именем не меняет статус старого треда', () => {
  const revoked = [{id:'old', name:'Laptop'}];
  const nodes = [{id:'new', name:'Laptop', online:false}];
  expect(machineLabel('old', nodes, true, revoked)).toBe('Laptop · Доступ отозван');
  expect(machineLabel('new', nodes, true, revoked)).toBe('Laptop · Не в сети');
  nodes[0].online = true;
  expect(machineLabel('old', nodes, true, revoked)).toBe('Laptop · Доступ отозван');
  expect(machineLabel('new', nodes, true, revoked)).toBe('Laptop · В сети');
  expect(machineLabel('old', [], true, [{id:'old', name:''}])).toBe('Машина · Доступ отозван');
});
