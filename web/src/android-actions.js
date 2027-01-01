import {parseAndroid, inspectionReason} from '../../server/android-command.js';

function refusal(reason) {
  switch (reason) {
    case 'sensitive': case 'protected': return 'Экран защищён или содержит личные данные. Чтение запрещено.';
    case 'expired': return 'Срок доступа истёк. Подтвердите доступ заново.';
    case 'authorization': case 'access_revoked': case 'check_denied': return 'Нет разрешения на чтение.';
    case 'locked': return 'Телефон заблокирован.';
    case 'screen_changed': case 'window_changed': case 'wrong_package': case 'not_foreground':
      return 'Окно изменилось. Чтение остановлено.';
    case 'not_ready': case 'no_root': case 'empty': case 'timeout':
      return 'Экран пока недоступен. Дождитесь загрузки меню.';
    case 'unverified': return 'Результат не подтверждён. Не повторяйте действие.';
    case 'price_unverified': return 'Не удалось надёжно определить цену.';
    default: return 'Не удалось подтвердить безопасную разметку меню.';
  }
}

export function androidActions(plugin, request, show, change = () => {}) {
  let lastRefusal, trusted = false, remembered = false, remote = false, restoring = false, saving = false;
  let stopped = false, forgetting = false;
  let screenshot = false, enabled = false, generation = 0, token, registration, apps, legacy, nextMessage, allApps = false;
  function publish() {
    change({trusted, remembered, remote, restoring, ...(screenshot && {screenshot:true}), active:enabled, pending:!!token && !enabled, legacy:!!legacy, allApps, apps:apps ?? legacy ?? [], ready:!!nextMessage});
  }
  const unregister = () => request({type:'androidState', installed:null}, 5000);
  // Keep consumed ids across reconnects. A lost reply says nothing about the gesture.
  const executions = new Map();
  const ended = new Set();
  async function execute(frame, version) {
    try {
      if (trusted && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(frame.trustTurn))
        return {status:'blocked'};
      if (!allApps && apps && !apps.includes(frame.target)) return {status:'blocked'};
      const scoped = apps || frame.target === 'rostics_demo';
      if (scoped) {
        const check = await request({type:'androidCheck', id:frame.id}, 3000);
        if (!check?.allowed || ended.has(frame.trustTurn) || version !== generation || !enabled || Date.now() >= frame.expires)
          return {status:'blocked'};
      }
      const capture = ['screenshot','screenshot_next'].includes(frame.action);
      if (capture && !screenshot) return {status:'blocked'};
      const {status, screen, elements, reason, image, more} = await plugin.execute({...frame, token});
      if (capture && status === 'verified') {
        if (typeof image !== 'string' || image.length > 450000 || typeof more !== 'boolean' ||
            Date.now() >= frame.expires) return {status:'unverified'};
        return {status,image,more};
      }
      if (scoped && (capture || frame.action === 'inspect') && (status === 'blocked' || status === 'unverified') && inspectionReason(reason))
        return {status, reason};
      if (scoped && status === 'verified') {
        if (!screen || !Array.isArray(elements)) return {status:'unverified'};
        return {status, screen, elements:elements.map(({id, label, actions}) => ({id, label, actions}))};
      }
      return {status};
    } catch { return {status:'unverified'}; }
  }
  function reset() {
    generation++;
    ended.clear();
    lastRefusal = undefined;
    trusted = remote = restoring = saving = false;
    screenshot = enabled = allApps = false;
    token = registration = apps = legacy = nextMessage = undefined;
    publish();
    return plugin?.disable();
  }
  function report(error) { show(error.message); }
  const listener = plugin?.addListener('revoked', event => {
    if (!token || event.token !== token) return;
    if (event.forgetFailed) {
      stopped = remembered = true;
      return revoke('Не удалось удалить разрешение. Повторите отзыв на телефоне.');
    }
    if (event.forgotten) { remembered = false; stopped = true; }
    revoke(remembered ? 'Связь приостановлена. Разблокируйте телефон и откройте Secretary.' : 'Доступ к телефону отозван');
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
  async function forget() {
    if (forgetting) return;
    stopped = forgetting = true;
    const disabled = reset();
    // Revocation belongs to native storage, independent of WebSocket lifetime.
    const host = Promise.resolve().then(unregister).catch(() => {});
    try {
      await plugin.forget();
      remembered = false;
    } catch {
      remembered = true;
    } finally {
      forgetting = false;
      publish();
      show(remembered ? 'Не удалось удалить разрешение. Повторите отзыв на телефоне.' : 'Постоянный доступ отозван');
    }
    await Promise.allSettled([disabled, host]);
  }
  async function configure(mode, options = {}) {
    if (forgetting) return;
    if (!['all','apps','on','off','frames','restore'].includes(mode)) return;
    if (!plugin) return show('Требуется APK с действиями Android');
    if (mode === 'off') return remembered || restoring || saving ? forget() : revoke('Действия отключены');
    const restore = mode === 'restore';
    const persist = restore || options.remember === true;
    if (persist && (!/^[a-f0-9]{64}$/.test(options.scope) || !['apps','all','restore'].includes(mode))) return;
    if (restore && (token || stopped)) return;
    if (!restore && (remembered || restoring || saving)) return show('Сначала отзовите постоянный доступ');
    if (!restore && persist) stopped = false;
    const disabled = reset();
    restoring = restore;
    saving = persist;
    token = crypto.randomUUID();
    publish();
    const version = generation;
    try {
      await Promise.all([disabled, unregister(), listener]);
      if (version !== generation) return;
      const frames = mode === 'frames';
      const universal = frames || persist || mode === 'all' || mode === 'apps';
      const consent = restore ? await plugin.restore({token,scope:options.scope}) :
        await plugin.enable({token, protocol:mode === 'all' ? 4 : universal ? 3 : 2,
          ...(frames && {screenshot:true}),
          ...(persist && {remember:true,scope:options.scope,remote:options.remote === true})});
      if (version !== generation) return;
      if (restore && consent.trusted === false) {
        remembered = consent.remembered === true;
        token = undefined;
        restoring = saving = false;
        publish();
        if (consent.reason === 'changed') {
          stopped = true;
          show(remembered ? 'Условия доступа изменились. Не удалось удалить разрешение. Нажмите «Стоп».' :
            'Условия доступа изменились. Разрешение удалено. Подключите телефон заново.');
        } else if (remembered) show(consent.reason === 'locked' ? 'Телефон заблокирован' :
          'Проверьте службу «Действия Secretary» и разблокировку телефона');
        return;
      }
      const {installed, protocol} = consent;
      const all = restore ? protocol === 4 : mode === 'all';
      const requested = all ? 4 : universal ? 3 : 2;
      if (persist !== (consent.trusted === true) || persist && (consent.scope !== options.scope || typeof consent.remote !== 'boolean' ||
          !restore && consent.remote !== (options.remote === true))) throw Error('Несовместимая версия Android');
      if (persist) remembered = true;
      if (frames !== (consent.screenshot === true) || consent.token !== token || all !== (consent.allApps === true) ||
          (universal ? protocol !== requested : ![undefined,1,2].includes(protocol)))
        throw new Error('Обновите APK Secretary');
      if (!Array.isArray(installed) || (all ? installed.length : universal && !installed.length))
        throw Error('Проверьте доступ на телефоне');
      const state = await request({type:'androidState', installed, protocol,
        ...(persist && {trusted:true, turnRevocation:true, scope:options.scope, remote:consent.remote}), ...(frames && {screenshot:true}), ...(all && {allApps:true})}, 5000);
      if (version !== generation) return;
      registration = state?.registration;
      if ((universal || installed.includes('rostics_demo')) && !registration) throw Error('Обновите Host Secretary');
      trusted = persist;
      remote = persist && consent.remote;
      restoring = saving = false;
      if (universal) { apps = installed; nextMessage = persist ? undefined : registration; }
      else legacy = installed;
      screenshot = frames;
      allApps = all;
      enabled = true;
      publish();
      if (persist) return show('Телефон подключён');
      show(frames ? 'Меню · передача каждого кадра только после подтверждения' : all ? 'Все приложения · один запрос · только безопасные действия' : (apps ? 'Android подключён на один запрос · ' : 'Действия включены · ') + (installed.join(', ') || 'нет приложений'));
    } catch (error) {
      if (version === generation) await revoke(error.message);
    }
  }
  return {
    configure,
    localTrust(saved) {
      if (saved === true && !stopped && !token) {
        remembered = true;
        publish();
      }
    },
    async endTurn(id, trustTurn) {
      if (!trusted || registration !== id || !trustTurn || ended.has(trustTurn)) return;
      ended.add(trustTurn);
      const version = generation;
      try {
        const result = await plugin.revokeTurn({token,trustTurn});
        if (result?.revoked === true) return;
      } catch { /* Without native acknowledgement the connection cannot be reused. */ }
      if (version === generation) {
        stopped = true;
        await revoke('Не удалось подтвердить остановку. Проверьте телефон и нажмите «Стоп».');
      }
    },
    restore:scope => configure('restore',{scope}),
    trustedRegistration:() => trusted && enabled ? registration : undefined,
    takeMessageRegistration() {
      const grant = nextMessage;
      nextMessage = undefined;
      publish();
      return grant;
    },
    revokedByHost(id) {
      if (registration && registration === id) revoke(lastRefusal ? 'Доступ завершён. ' + lastRefusal : 'Управление завершено');
    },
    leaveSession() {
      if (token && !trusted && !restoring) revoke('Доступ отключён при смене чата');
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
      if (!voice && /^\/android (on|off|apps)$/.test(text.trim())) {
        configure(text.trim().slice(9));
        return true;
      }
      const args = enabled && !apps && parseAndroid(text);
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
    async receive({id, target, action, expires, screen, element, text, trustTurn}) {
      const version = generation;
      const frame = {id, target, action, expires, screen, element, text, ...(trusted && {trustTurn})};
      let reply = {status:'blocked'};
      const job = executions.get(id);
      if (enabled && job?.version === version) {
        // Host correlates replies by id alone. A conflict must not settle the original request.
        if (Object.keys(frame).some(key => frame[key] !== job.frame[key])) return;
        if (!job.result) return;
        reply = await job.result;
      } else if (enabled && !job && typeof id === 'string' && id && Number.isFinite(expires) && expires >= Date.now()) {
        const result = execute(frame, version);
        // A duplicate capture must neither scroll again nor retain pixels for replay.
        executions.set(id, {version, frame, result:screenshot ? null : result});
        reply = await result;
        if (version !== generation || ended.has(trustTurn)) return;
        if (reply.status === 'blocked' || reply.status === 'unverified') {
          lastRefusal = reply.reason ? refusal(reply.reason) : reply.status === 'unverified'
            ? refusal('unverified') : 'Телефон отклонил действие и не указал причину.';
          show(lastRefusal);
        } else if (reply.status === 'verified' && lastRefusal) {
          lastRefusal = undefined;
          show('Управление активно');
        }
      }
      if (version !== generation) return;
      await request({type:'androidReply', id, ...reply}, 5000).catch(() => {
        if (version === generation) show('Host не подтвердил получение результата · не повторяйте действие');
      });
    },
  };
}
