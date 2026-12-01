import { normalizeHost, pairingEnabled, pairDevice, saveOwnerName, testHost } from './onboarding.js';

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
const codeInput = document.getElementById('code');
const pairButton = document.getElementById('pair');
const pairError = document.getElementById('pair-error');
const backButton = document.getElementById('back');

const storageKey = 'secretary-setup-name';
const nativeHost = () => window.Capacitor?.Plugins?.Host;
let name = '';
let hostTested = false;
let paired = false;
let saving = false;

function status(text, kind = '') {
  testStatus.textContent = text;
  testStatus.dataset.kind = kind;
}

function setStep(step) {
  nameStep.hidden = step !== 'name';
  hostStep.hidden = step !== 'host';
}

function setName(value) {
  name = String(value ?? '').trim();
  ownerLabel.textContent = name;
  if (name) sessionStorage.setItem(storageKey, name);
}

function setTested(value) {
  hostTested = value;
  codeInput.disabled = !pairingEnabled(value ? 'success' : 'idle');
  pairButton.disabled = codeInput.disabled;
}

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

async function clearPendingName() {
  const plugin = nativeHost();
  if (!plugin?.clearPendingName) return;
  try { await plugin.clearPendingName(); } catch {}
}

async function runTest() {
  setTested(false);
  status('Проверяю…', 'testing');
  testButton.disabled = true;
  try {
    const origin = await testHost(hostInput.value);
    if (origin !== location.origin) {
      if (window.Capacitor?.isNativePlatform?.()) {
        await nativeHost().connect({ url: origin, name });
      } else {
        location.assign(`${origin}/#name=${encodeURIComponent(name)}`);
      }
      return;
    }
    setTested(true);
    status('Host отвечает. Введите код сопряжения.', 'success');
    if (!codeInput.value) codeInput.focus();
  } catch (error) {
    status(error.message, 'error');
  } finally {
    testButton.disabled = false;
  }
}

async function finish() {
  if (saving) return;
  saving = true;
  pairButton.disabled = true;
  pairError.textContent = '';
  pairButton.textContent = paired ? 'Сохраняю…' : 'Подключаю…';
  try {
    if (!paired) {
      await pairDevice(codeInput.value);
      paired = true;
    }
    await saveOwnerName(name);
    await clearPendingName();
    sessionStorage.removeItem(storageKey);
    location.replace('/');
  } catch (error) {
    pairError.textContent = error.message;
    pairButton.disabled = false;
  } finally {
    saving = false;
    pairButton.textContent = 'Подключить';
  }
}

nameForm.addEventListener('submit', event => {
  event.preventDefault();
  const value = nameInput.value.trim();
  if (!value) { nameError.textContent = 'Введите имя'; return; }
  nameError.textContent = '';
  setName(value);
  setStep('host');
  if (!hostInput.value) hostInput.value = location.origin;
  status('', '');
  hostInput.focus();
  runTest();
});

hostInput.addEventListener('input', () => { setTested(false); status('', ''); });

testButton.addEventListener('click', runTest);

hostForm.addEventListener('submit', event => {
  event.preventDefault();
  if (hostTested) finish();
});

backButton.addEventListener('click', () => {
  setTested(false);
  setStep('name');
  nameInput.focus();
});

(async () => {
  const initial = await pendingName();
  if (!initial) { setStep('name'); nameInput.focus(); return; }
  setName(initial);
  setStep('host');
  hostInput.value = location.origin;
  runTest();
})();
