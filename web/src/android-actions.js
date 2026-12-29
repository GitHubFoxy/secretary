import {parseAndroid} from '../../server/android-command.js';

export function androidActions(plugin, request, show) {
  let enabled = false, generation = 0, token, registration;
  const unregister = () => request({type:'androidState', installed:null}, 5000);
  // Keep consumed ids across reconnects. A lost reply says nothing about the gesture.
  const executions = new Map();
  async function execute(frame, version) {
    try {
      const demo = frame.target === 'rostics_demo';
      if (demo) {
        const check = await request({type:'androidCheck', id:frame.id}, 3000);
        if (!check?.allowed || version !== generation || !enabled || Date.now() >= frame.expires)
          return {status:'blocked'};
      }
      const {status, screen, elements} = await plugin.execute({...frame, token});
      if (demo && status === 'verified') {
        if (!screen || !Array.isArray(elements)) return {status:'unverified'};
        return {status, screen, elements:elements.map(({id, label, actions}) => ({id, label, actions}))};
      }
      return {status};
    } catch { return {status:'unverified'}; }
  }
  function reset() {
    generation++;
    enabled = false;
    token = registration = undefined;
    return plugin?.disable();
  }
  function report(error) { show(error.message); }
  const listener = plugin?.addListener('revoked', event => {
    if (!token || event.token !== token) return;
    revoke('Служба Android отключена');
  });
  async function revoke(message) {
    const disabled = reset();
    const version = generation;
    try {
      await Promise.all([disabled, unregister()]);
      if (version === generation) show(message);
    } catch (error) {
      if (version === generation) report(error);
    }
  }
  async function configure(on) {
    if (!plugin) return show('Требуется APK с действиями Android');
    if (!on) return revoke('Действия отключены');
    const disabled = reset();
    token = crypto.randomUUID();
    const version = generation;
    try {
      await Promise.all([disabled, unregister(), listener]);
      if (version !== generation) return;
      const consent = await plugin.enable({token, protocol:2});
      if (version !== generation) return;
      if (consent.token !== token) throw new Error('Обновите APK Secretary');
      const {installed, protocol} = consent;
      const state = await request({type:'androidState', installed, protocol}, 5000);
      if (version !== generation) return;
      registration = state?.registration;
      if (installed.includes('rostics_demo') && !registration) throw Error('Обновите Host Secretary');
      enabled = true;
      show('Действия включены · ' + (installed.join(', ') || 'нет приложений'));
    } catch (error) {
      if (version === generation) await revoke(error.message);
    }
  }
  return {
    revokedByHost(id) {
      if (registration && registration === id) revoke('Управление завершено');
    },
    leaveSession() {
      if (token) revoke('Доступ отключён при смене чата');
    },
    reset() {
      if (enabled) show('');
      reset()?.catch(report);
    },
    destroy() {
      reset()?.catch(report);
      listener?.then(handle => handle.remove()).catch(report);
    },
    handle(text, voice = false) {
      if (!voice && /^\/android (on|off)$/.test(text.trim())) {
        configure(text.trim() === '/android on');
        return true;
      }
      const args = enabled && parseAndroid(text);
      if (!args) return false;
      const start = performance.now();
      function report(status) {
        const outcome = status === 'verified' ? 'Подтверждено' : status === 'blocked' ? 'Заблокировано' : 'Результат неизвестен, не повторяйте';
        show(outcome + ' · ' + args.target + ' · ' + Math.round(performance.now()-start) + ' мс');
      }
      request({type:'androidRun', args}, 11000).then(({status}) => report(status), err => {
        if (err.uncertain || err.disconnected) report('unverified');
        else show(err.message);
      });
      return true;
    },
    async receive({id, target, action, expires, screen, element, text}) {
      const version = generation;
      const frame = {id, target, action, expires, screen, element, text};
      let reply = {status:'blocked'};
      const job = executions.get(id);
      if (enabled && job?.version === version) {
        // Host correlates replies by id alone. A conflict must not settle the original request.
        if (Object.keys(frame).some(key => frame[key] !== job.frame[key])) return;
        reply = await job.result;
      } else if (enabled && !job && typeof id === 'string' && id && Number.isFinite(expires) && expires >= Date.now()) {
        const result = execute(frame, version);
        executions.set(id, {version, frame, result});
        reply = await result;
      }
      if (version !== generation) return;
      await request({type:'androidReply', id, ...reply}, 5000).catch(() => {
        if (version === generation) show('Host не подтвердил получение результата · не повторяйте действие');
      });
    },
  };
}
