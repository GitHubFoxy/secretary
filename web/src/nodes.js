export function machineLabel(nodeId, nodes, connected = true, revoked = []) {
  if (nodeId == null) return 'Host';
  const node = nodes.find(n => n.id === nodeId);
  if (!node) {
    const former = revoked.find(n => n.id === nodeId);
    return former ? (former.name || 'Машина') + ' · Доступ отозван' : 'Машина · Статус неизвестен';
  }
  const status = !connected ? 'Статус неизвестен' : node.online ? 'В сети' : 'Не в сети';
  return `${node.name} · ${status}`;
}

export function pairingOrigin(origin) {
  return /^https:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d+)?$/i.test(origin) ? origin : null;
}
