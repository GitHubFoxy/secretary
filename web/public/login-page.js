import { pairDevice, saveOwnerName, testHost } from './onboarding.js';

const storageKey = 'secretary-setup-name';
// Страница одна и та же: Host отдаёт её на '/', приложение без настроенного Host открывает '/setup.html'.
const isSetup = () => location.pathname.endsWith('/setup.html');
const nativeHost = () => window.Capacitor?.Plugins?.Host;

// Общий поток подключения: имя → проверка Host → pairing на этом Host или переход к нему.
// Различие только в финале: pairing через код либо Host.connect нативного приложения.
export function initOnboardingPage({ fetchImpl = fetch } = {}) {
  const nameStep = document.getElementById('name-step');
  const hostStep = document.getElementById('host-step');
  const nameForm = document.getElementById('name-form');
  const nameInput = document.getElementById('name');
  const nameError = document.getElementById('name-error');
  const ownerLabel = document.getElementById('owner-label');
  const hostForm = document.getElementById('host-form');
  const hostInput = document.getElementById('host');
  const testButton = document.getElementById('test');
  const testStatus = document.getElementById('test-status');
  const codeField = document.getElementById('code-field');
  const codeInput = document.getElementById('code');
  const pairHint = document.getElementById('pair-hint');
  const pairButton = document.getElementById('pair');
  const pairError = document.getElementById('pair-error');
  const backButton = document.getElementById('back');

  let name = '';
  let testedOrigin = '';
  let paired = false;
  let saving = false;
  let testVersion = 0;

  function status(text, kind = '') {
    testStatus.textContent = text;
    testStatus.dataset.kind = kind;
  }

  function setStep(step) {
    nameStep.hidden = step !== 'name';
    hostStep.hidden = step !== 'host';
  }

  // '' сбрасывает результат проверки. На своём Host открывается код сопряжения,
  // на чужом — кнопка продолжения: pairing возможен только на самом Host.
  function setTested(origin) {
    testedOrigin = origin;
    const sameHost = !!origin && origin === location.origin;
    codeField.hidden = !sameHost;
    pairHint.hidden = !sameHost;
    pairButton.textContent = origin && !sameHost ? 'Продолжить' : 'Подключить';
    pairButton.disabled = !origin;
    codeInput.disabled = !sameHost;
  }

  async function runTest() {
    const version = ++testVersion;
    setTested('');
    status('Проверяю…', 'testing');
    testButton.disabled = true;
    try {
      const origin = await testHost(hostInput.value, fetchImpl);
      if (version !== testVersion) return;
      setTested(origin);
      status(testedOrigin === location.origin ? 'Host отвечает. Введите код сопряжения.' : 'Host отвечает. Продолжите подключение.', 'success');
      if (!codeInput.disabled) codeInput.focus();
    } catch (error) {
      if (version === testVersion) status(error.message, 'error');
    } finally {
      if (version === testVersion) testButton.disabled = false;
    }
  }

  async function clearPendingName() {
    if (!nativeHost()?.clearPendingName) return;
    try { await nativeHost().clearPendingName(); } catch {}
  }

  async function finish() {
    if (saving || !testedOrigin) return;
    saving = true;
    pairButton.disabled = true;
    pairError.textContent = '';
    codeInput.removeAttribute('aria-invalid');
    const label = pairButton.textContent;
    pairButton.textContent = 'Подключаю…';
    try {
      if (testedOrigin !== location.origin) {
        if (window.Capacitor?.isNativePlatform?.()) await nativeHost().connect({ url: testedOrigin, name });
        else location.assign(`${testedOrigin}/#${new URLSearchParams({ name })}`);
        return;
      }
      if (!paired) {
        await pairDevice(codeInput.value, fetchImpl);
        paired = true;
        pairButton.textContent = 'Сохраняю…';
      }
      await saveOwnerName(name, fetchImpl);
      await clearPendingName();
      sessionStorage.removeItem(storageKey);
      location.replace('/');
    } catch (error) {
      pairError.textContent = error.message;
      if (!paired && testedOrigin === location.origin) codeInput.setAttribute('aria-invalid', 'true');
      pairButton.textContent = label;
      pairButton.disabled = false;
    } finally {
      saving = false;
    }
  }

  // Имя на этот шаг может прийти из ссылки (#name), нативного приложения или прошлого
  // захода, но подтверждение обязательно: шаг имени не пропускается никогда.
  async function pendingName() {
    if (location.hash) {
      const value = new URLSearchParams(location.hash.slice(1)).get('name');
      history.replaceState(null, '', location.pathname + location.search);
      if (value) return value;
    }
    const plugin = nativeHost();
    if (plugin?.pendingName) {
      try {
        const value = (await plugin.pendingName())?.name;
        if (value) return value;
      } catch {}
    }
    return sessionStorage.getItem(storageKey) || '';
  }

  nameForm.addEventListener('submit', event => {
    event.preventDefault();
    const value = nameInput.value.trim();
    if (!value) { nameError.textContent = 'Введите имя'; nameInput.setAttribute('aria-invalid', 'true'); return; }
    nameError.textContent = '';
    nameInput.removeAttribute('aria-invalid');
    name = value;
    ownerLabel.textContent = name;
    sessionStorage.setItem(storageKey, name);
    setStep('host');
    setTested('');
    status('', '');
    // В setup адрес Host всегда вводят; на Host он и так текущий.
    if (!hostInput.value && !isSetup()) hostInput.value = location.origin;
    if (hostInput.value) runTest();
    else hostInput.focus();
  });

  hostInput.addEventListener('input', () => { testVersion++; testButton.disabled = false; setTested(''); status('', ''); });

  testButton.addEventListener('click', runTest);

  hostForm.addEventListener('submit', event => {
    event.preventDefault();
    if (testedOrigin) finish();
    else runTest();
  });

  backButton.addEventListener('click', () => {
    testVersion++;
    testButton.disabled = false;
    setTested('');
    status('', '');
    setStep('name');
    nameInput.focus();
  });

  setStep('name');
  pendingName().then(initial => {
    if (initial) nameInput.value = initial;
    nameInput.focus();
  });
}
