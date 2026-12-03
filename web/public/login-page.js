import { claimHosted, hostedStatus, pairDevice, saveOwnerName, testHost } from './onboarding.js';

const storageKey = 'secretary-setup-name';
// Страница одна и та же: Host отдаёт её на '/', приложение без настроенного Host открывает '/setup.html'.
const isSetup = () => location.pathname.endsWith('/setup.html');
const nativeHost = () => window.Capacitor?.Plugins?.Host;
const gatewayOrigin = 'https://app.scrtrbot.ru';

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
  const edition = document.getElementById('edition');
  const editionField = document.getElementById('edition-field');
  const hostedPanel = document.getElementById('hosted-panel');
  const hostedCode = document.getElementById('hosted-code');
  const hostedButton = document.getElementById('hosted-claim');
  const hostedStatusLabel = document.getElementById('hosted-status');
  const hostedError = document.getElementById('hosted-error');

  let name = '';
  let testedOrigin = '';
  let paired = false;
  let saving = false;
  let testGeneration = 0;
  let hostedRunning = false;

  function selectEdition() {
    const hosted = edition.value === 'hosted';
    hostForm.hidden = hosted;
    hostedPanel.hidden = !hosted;
  }

  async function startHosted() {
    if (hostedRunning) return;
    if (location.origin !== gatewayOrigin) {
      try {
        if (window.Capacitor?.isNativePlatform?.()) await nativeHost().connect({ url: gatewayOrigin, name });
        else location.assign(gatewayOrigin);
      } catch (error) { hostedError.textContent = error.message; }
      return;
    }
    hostedRunning = true;
    hostedButton.disabled = true;
    hostedError.textContent = '';
    hostedCode.removeAttribute('aria-invalid');
    hostedStatusLabel.textContent = 'Создаю Hosted…';
    try {
      await claimHosted(hostedCode.value, fetchImpl, state => { hostedStatusLabel.textContent = state === 'provisioning' ? 'Создаю Hosted…' : state === 'ready' ? 'Готово. Открываю чат…' : 'Создание завершено.'; });
      let state = await hostedStatus(fetchImpl);
      while (state === 'provisioning') {
        await new Promise(resolve => setTimeout(resolve, 1500));
        state = await hostedStatus(fetchImpl);
        hostedStatusLabel.textContent = state === 'provisioning' ? 'Создаю Hosted…' : state === 'ready' ? 'Готово. Открываю чат…' : 'Создание завершено.';
      }
      if (state === 'ready') location.replace('/');
      else throw new Error(state === 'expired' ? 'Срок действия приглашения истёк.' : 'Не удалось создать Hosted.');
    } catch (error) {
      hostedError.textContent = error.message;
      hostedCode.setAttribute('aria-invalid', 'true');
      hostedStatusLabel.textContent = '';
      hostedButton.disabled = false;
    } finally { hostedRunning = false; }
  }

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

  function invalidateTest() {
    testGeneration++;
    setTested('');
    status('', '');
    testButton.disabled = false;
  }

  async function runTest() {
    const generation = ++testGeneration;
    setTested('');
    status('Проверяю…', 'testing');
    testButton.disabled = true;
    try {
      const origin = await testHost(hostInput.value, fetchImpl);
      if (generation !== testGeneration) return;
      setTested(origin);
      status(testedOrigin === location.origin ? 'Host отвечает. Введите код сопряжения.' : 'Host отвечает. Продолжите подключение.', 'success');
      if (!codeInput.disabled) codeInput.focus();
    } catch (error) {
      if (generation === testGeneration) status(error.message, 'error');
    } finally {
      if (generation === testGeneration) testButton.disabled = false;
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
    invalidateTest();
    // В setup адрес Host всегда вводят; на Host он и так текущий.
    if (!hostInput.value && !isSetup()) hostInput.value = location.origin;
    if (hostInput.value) runTest();
    else hostInput.focus();
  });

  hostInput.addEventListener('input', invalidateTest);
  edition.addEventListener('change', selectEdition);
  hostedPanel.addEventListener('submit', event => { event.preventDefault(); startHosted(); });

  testButton.addEventListener('click', runTest);

  hostForm.addEventListener('submit', event => {
    event.preventDefault();
    if (testedOrigin) finish();
    else runTest();
  });

  backButton.addEventListener('click', () => {
    invalidateTest();
    setStep('name');
    nameInput.focus();
  });

  setStep('name');
  selectEdition();
  if (location.origin === gatewayOrigin) {
    editionField.hidden = true;
    edition.value = 'hosted';
    selectEdition();
    hostedStatus(fetchImpl).then(state => {
      if (state === 'ready') location.replace('/');
      else if (state === 'provisioning') {
        hostedStatusLabel.textContent = 'Создаю Hosted…';
        hostedRunning = true;
        const poll = async () => {
          try {
            let current = 'provisioning';
            while (current === 'provisioning') {
              await new Promise(resolve => setTimeout(resolve, 1500));
              current = await hostedStatus(fetchImpl);
              hostedStatusLabel.textContent = current === 'provisioning' ? 'Создаю Hosted…' : current === 'ready' ? 'Готово. Открываю чат…' : 'Создание завершено.';
            }
            if (current === 'ready') location.replace('/');
            else throw new Error(current === 'expired' ? 'Срок действия приглашения истёк.' : 'Не удалось создать Hosted.');
          } catch (error) { hostedError.textContent = error.message; hostedStatusLabel.textContent = ''; }
          finally { hostedRunning = false; }
        };
        poll();
      }
    }).catch(() => {});
  }
  pendingName().then(initial => {
    if (initial) nameInput.value = initial;
    nameInput.focus();
  });
}
