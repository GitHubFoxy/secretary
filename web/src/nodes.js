export function isVMDisabling(node) {
  return !!node?.parentNodeId && node.vmState === 'stopping';
}

export function machineInfo(nodeId, nodes, connected = true, revoked = []) {
  if (nodeId == null) return {name:'Host', label:'Host'};
  const node = nodes.find(n => n.id === nodeId);
  const former = !node && revoked.find(n => n.id === nodeId);
  const name = node?.name || former?.name || 'Машина';
  const vmStatus = node?.parentNodeId && {
    checking:'Проверяем', running:'Работает', stopped:'Спит', starting:'Запускается', error:'Ошибка запуска',
    stopping:node.vmError ? 'Ошибка отключения' : 'Ждём подтверждения отключения',
  }[node.vmState];
  const status = former ? 'Доступ отозван'
    : !node || !connected ? 'Статус неизвестен'
    : vmStatus || (node.online ? 'В сети' : 'Не в сети');
  return {name, label:`${name} · ${status}`};
}

export function machineLabel(nodeId, nodes, connected, revoked) {
  return machineInfo(nodeId, nodes, connected, revoked).label;
}

export function pairingOrigin(origin) {
  return /^https:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d+)?$/i.test(origin) ? origin : null;
}

export async function changeNode(request, node, name, desktop = false) {
  const command = node ? {type:'revokeNode', nodeId:node.id} : {type:desktop ? 'pairDesktopNode' : 'pairNode', name:name.trim()};
  try {
    return await request(command, 15000);
  } catch (error) {
    if (!error.uncertain && !(error.disconnected && error.dispatched)) throw error;
    throw new Error(node
      ? 'Отзыв доступа не подтверждён. Проверьте список устройств после переподключения.'
      : 'Host не подтвердил выдачу кода. Получите новый код.');
  }
}
