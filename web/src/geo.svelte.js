import { Capacitor, registerPlugin } from '@capacitor/core';

const plugin = Capacitor.isPluginAvailable('GeoReminders') ? registerPlugin('GeoReminders') : null;

export function createGeo(hostFetch) {
  const state = $state({reminders:[], devices:[], deviceId:null, busy:false, error:''});
  let host, timer, generation = 0, queued = false;

  function connect(nextHost) {
    generation++;
    host = nextHost;
    queued = false;
    clearInterval(timer);
    document.removeEventListener('visibilitychange', refresh);
    Object.assign(state, {reminders:[], devices:[], deviceId:null, busy:false, error:''});
    if (!host) return;
    document.addEventListener('visibilitychange', refresh);
    timer = setInterval(refresh, 15000);
    refresh();
  }

  function refresh() {
    if (host && !document.hidden) run();
  }

  async function run(command) {
    if (!host) return;
    if (state.busy) { queued = true; return; }
    const current = generation;
    state.busy = true;
    try {
      if (command?.action) {
        await plugin.open({host,...command});
        if (generation !== current) return;
        command = null;
      }
      let warning = '';
      if (!command && plugin) {
        try {
          const result = await plugin.sync({host});
          if (generation !== current) return;
          state.deviceId = result.deviceId;
        } catch {
          if (generation !== current) return;
          warning = 'Телефон не синхронизирован';
        }
      }
      const options = {cache:'no-store',signal:AbortSignal.timeout(15000)};
      let response = await hostFetch('/api/geo', command ? {
        ...options,
        method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(command)
      } : options);
      if (generation !== current) return;
      if (response.status === 409 && command) {
        warning = 'Напоминание изменилось. Проверь актуальную версию.';
        response = await hostFetch('/api/geo', options);
        if (generation !== current) return;
      }
      if (response.status === 401) return connect(null);
      if (!response.ok) throw new Error();
      const snapshot = await response.json();
      if (generation !== current || snapshot.host !== host) return;
      state.reminders = snapshot.reminders;
      state.devices = snapshot.devices;
      state.error = warning;
      if (command && plugin && !warning) queued = true;
    } catch {
      if (generation === current) state.error = command?.action
        ? 'Телефон не открыл настройки.'
        : command ? 'Изменение не подтверждено. Обнови список.' : 'Не удалось обновить напоминания';
    } finally {
      if (generation === current) {
        state.busy = false;
        if (queued) { queued = false; refresh(); }
      }
    }
  }

  return {state, connect, run, refresh};
}
