import { testHost } from './onboarding.js';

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
const connectButton = document.getElementById('connect');
const connectError = document.getElementById('connect-error');
const backButton = document.getElementById('back');

let name = '';
let hostTested = false;

function status(text, kind = '') {
  testStatus.textContent = text;
  testStatus.dataset.kind = kind;
}

function setStep(step) {
  nameStep.hidden = step !== 'name';
  hostStep.hidden = step !== 'host';
}

function setTested(value) {
  hostTested = value;
  connectButton.disabled = !value;
}

async function runTest() {
  setTested(false);
  connectError.textContent = '';
  status('Проверяю…', 'testing');
  testButton.disabled = true;
  try {
    await testHost(hostInput.value);
    setTested(true);
    status('Host отвечает.', 'success');
  } catch (error) {
    status(error.message, 'error');
  } finally {
    testButton.disabled = false;
  }
}

nameForm.addEventListener('submit', event => {
  event.preventDefault();
  const value = nameInput.value.trim();
  if (!value) { nameError.textContent = 'Введите имя'; return; }
  nameError.textContent = '';
  name = value;
  ownerLabel.textContent = name;
  setStep('host');
  hostInput.focus();
});

hostInput.addEventListener('input', () => { setTested(false); status('', ''); });

testButton.addEventListener('click', runTest);

hostForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (!hostTested) return;
  const plugin = window.Capacitor?.Plugins?.Host;
  if (!plugin?.connect) { connectError.textContent = 'Откройте подключение в приложении Secretary.'; return; }
  connectError.textContent = '';
  connectButton.disabled = true;
  try {
    await plugin.connect({ url: hostInput.value.trim(), name });
  } catch (error) {
    connectError.textContent = error.message;
    connectButton.disabled = false;
  }
});

backButton.addEventListener('click', () => {
  setTested(false);
  setStep('name');
  nameInput.focus();
});

setStep('name');
nameInput.focus();
