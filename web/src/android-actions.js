export function parseAndroid(text) {
  const match = /^(открой|свайп вверх|свайп вниз|прокрути вверх|прокрути вниз) (?:в )?(телеграмм?|telegram|ютуб|youtube)[.!]?$/iu.exec(text.trim().toLowerCase());
  if (!match) return;
  const actions = {'открой':'open', 'свайп вверх':'swipe_up', 'свайп вниз':'swipe_down', 'прокрути вверх':'scroll_up', 'прокрути вниз':'scroll_down'};
  return {action:actions[match[1]], target:/^(т|t)/.test(match[2]) ? 'telegram' : 'youtube'};
}

export function androidActions(plugin, request, show) {
  let enabled = false, generation = 0, token;
  const unregister = () => request({type:'androidState', installed:null}, 5000);
  // Keep consumed ids across reconnects. A lost reply says nothing about the gesture.
  const executions = new Map();
  async function execute(target, action) {
    try { return (await plugin.execute({target, action, token})).status; }
    catch { return 'unverified'; }
  }
  function reset() {
    generation++;
    enabled = false;
    token = undefined;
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
    const version = generation;
    try {
      await Promise.all([disabled, unregister(), listener]);
      if (version !== generation) return;
      token = crypto.randomUUID();
      const consent = await plugin.enable({token});
      if (version !== generation) return;
      if (consent.token !== token) throw new Error('Обновите APK Secretary');
      const installed = consent.installed;
      await request({type:'androidState', installed}, 5000);
      if (version !== generation) return;
      enabled = true;
      show('Действия включены · ' + (installed.join(', ') || 'нет приложений'));
    } catch (error) {
      if (version === generation) await revoke(error.message);
    }
  }
  return {
    reset() { reset()?.catch(report); },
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
    async receive({id, target, action, expires}) {
      const version = generation;
      let status = 'blocked';
      if (enabled && typeof id === 'string' && id && Number.isFinite(expires) && expires >= Date.now()) {
        let job = executions.get(id);
        if (!job) {
          job = {version, target, action, expires, result:execute(target, action)};
          executions.set(id, job);
        }
        if (job.version === version && job.target === target && job.action === action && job.expires === expires)
          status = await job.result;
      }
      if (version !== generation) return;
      await request({type:'androidReply', id, status}, 5000).catch(() => {
        if (version === generation) show('Host не подтвердил получение результата · не повторяйте действие');
      });
    },
  };
}
