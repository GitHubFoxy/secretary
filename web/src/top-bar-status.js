const offline = 'Нет связи';
const labels = { idle:'На связи', running:'Работаю…', stopped:'Остановлено', interrupted:'Прервано' };

export const messengerLabels = [labels.idle, labels.running, offline];

export function workingAgents(sessions) {
  return sessions.filter(s => !s.secretary && s.status === 'running');
}

export function topBarStatus({ secretary, status, connected, experimentalMode, sessionsReceived }) {
  if (!connected) return { label:offline, pulse:false };
  if (!secretary) return { label:labels[status] ?? status, pulse:false };
  const pulse = experimentalMode && sessionsReceived && status === 'running';
  return { label:pulse ? labels.running : labels.idle, pulse };
}
