import {parseAndroid} from '../../server/android-command.js';

export function androidActions(plugin, request, show) {
  let enabled = false, generation = 0;
  function reset() {
    generation++;
    enabled = false;
    plugin?.disable().catch(() => show('Проверьте отключение службы Android'));
  }
  async function configure(on) {
    reset();
    const version = generation;
    if (!plugin) return show('Требуется APK с действиями Android');
    const installed = on ? (await plugin.enable()).installed : null;
    if (version !== generation) return;
    await request({type:'androidState', installed}, 5000);
    if (version !== generation) return;
    enabled = on;
    show(on ? 'Действия включены · ' + (installed.join(', ') || 'нет приложений') : 'Действия отключены');
  }
  return {
    reset,
    handle(text, voice = false) {
      if (!voice && /^\/android (on|off)$/.test(text.trim())) {
        configure(text.trim() === '/android on').catch(err => show(err.message));
        return true;
      }
      const args = enabled && parseAndroid(text);
      if (!args) return false;
      const start = performance.now();
      request({type:'androidRun', args}, 11000).then(({status}) => {
        const outcome = status === 'verified' ? 'Подтверждено' : status === 'blocked' ? 'Заблокировано' : 'Результат неизвестен';
        show(outcome + ' · ' + args.target + ' · ' + Math.round(performance.now()-start) + ' мс');
      }).catch(err => show(err.message));
      return true;
    },
    async receive({id, target, action, expires}) {
      let status = 'blocked';
      if (enabled && expires >= Date.now()) {
        try { ({status} = await plugin.execute({target, action})); }
        catch { status = 'unverified'; }
      }
      await request({type:'androidReply', id, status}, 5000).catch(err => show(err.message));
    },
  };
}
