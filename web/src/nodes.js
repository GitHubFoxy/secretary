export function machineLabel(nodeId, nodes, connected = true) {
  if (nodeId == null) return 'Host';
  const node = nodes.find(n => n.id === nodeId);
  const status = !connected ? 'Статус неизвестен' : node?.online ? 'В сети' : 'Не в сети';
  return `${node?.name ?? nodeId} · ${status}`;
}

export function pairingOrigin(origin) {
  return /^https:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d+)?$/i.test(origin) ? origin : null;
}
