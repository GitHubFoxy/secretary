import { expect, test } from 'bun:test';
import { createConnection } from './connection.js';
import { changeNode, machineLabel, pairingOrigin } from './nodes.js';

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

test('сопряжение и отзыв: потерянный ответ не оставляет ожидание, не повторяет команду и не показывает поздний код', async () => {
  for (const [node, command, notice, desktop] of [
    [null, {type:'pairNode', name:'Laptop'}, 'Получите новый код'],
    [null, {type:'pairDesktopNode', name:'Laptop'}, 'Получите новый код', true],
    [{id:'existing'}, {type:'revokeNode', nodeId:'existing'}, 'Проверьте список'],
  ]) {
    const sent = [], timers = [], late = [];
    let socket;
    class Socket {
      constructor() { socket = this; this.readyState = 1; }
      send(data) { sent.push(JSON.parse(data)); }
      close() {}
    }
    const connection = createConnection({
      url:'ws://example/ws', WebSocketImpl:Socket, onMessage:m => late.push(m),
      schedule:(fn, delay) => timers.push({fn, delay}),
    });
    connection.connect();
    const result = changeNode(connection.request, node, ' Laptop ', desktop);
    expect(sent[0]).toMatchObject(command);
    expect(timers[0].delay).toBe(15000);
    timers[0].fn();
    await expect(result).rejects.toThrow(notice);
    socket.onmessage({data:JSON.stringify({type:'reply', requestId:sent[0].requestId, code:'late'})});
    expect(connection.pending).toBe(false);
    expect(sent).toHaveLength(1);
    expect(late).toHaveLength(0);
    connection.stop();
  }
});
