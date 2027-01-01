const title = document.querySelector('#title');
const status = document.querySelector('#status');
const buttons = document.querySelector('div');
const label = document.querySelector('label');
const input = document.querySelector('input');
document.querySelector('#domain').textContent = location.origin;

async function send(op, data = {}) {
  const response = await fetch('/api/connect', {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({op,...data}),
  });
  if (!response.ok) throw Error();
  return response.json();
}

function show(heading, text, actions = {}) {
  title.textContent = heading;
  status.textContent = text;
  label.hidden = true;
  buttons.replaceChildren();
  for (const [name, action] of Object.entries(actions)) {
    const button = document.createElement('button');
    button.textContent = name;
    button.onclick = async () => {
      for (const child of buttons.children) child.disabled = true;
      try { await action(); } catch { failure(); }
      finally { for (const child of buttons.children) child.disabled = false; }
    };
    buttons.append(button);
  }
}

function failure() {
  show('Проверка не завершена', 'Проверьте соединение и откройте страницу на своём Host по HTTPS.', {'Обновить':init});
}

function result({status}) {
  const messages = {
    approved:'Вход одобрен. Завершите его на исходном устройстве.',
    cancelled:'Запрос отменён.', revoked:'Ключ отозван. Уже открытые сессии сохраняются.',
    bound:'Ключ привязан к этой сессии телефона.', limited:'Слишком много запросов. Подождите минуту.',
    stale:'Запрос уже закрыт или истёк.', invalid:'Подпись отклонена.',
  };
  show('Secretary Connect', messages[status] ?? 'Запрос недоступен. Проверьте привязку на телефоне.', {'Продолжить':init});
}

async function start() {
  const r = await send('start');
  if (r.status !== 'waiting') return result(r);
  const claim = async () => {
    const answer = await send('claim',{id:r.id});
    if (answer.status === 'signed-in') return location.replace('/?login');
    if (answer.status === 'waiting') status.textContent = 'Ещё нет подтверждения. ' + instructions;
    else result(answer);
  };
  const instructions = 'На телефоне откройте Профиль → Secretary Connect. Введите номер ' + r.id +
    ' и сверьте адрес и устройство. Запрос действует до ' + new Date(r.expiresAt).toLocaleTimeString() + '.';
  show(r.device,instructions,{'Завершить вход':claim,'Отменить':async()=>result(await send('cancel',{id:r.id}))});
}

async function confirmRequest(r) {
  if (r.status !== 'confirm') return result(r);
  const {request,id} = r;
  const cancel = async () => result(await send('cancel',{id}));
  const approve = async () => {
    let proof;
    try {
      proof = await window.Capacitor.nativePromise('SecretaryConnect','approve',request);
    } catch {
      return cancel();
    }
    result(await send('finish',{id,challenge:request.challenge,publicKey:proof.publicKey,signature:proof.signature}));
  };
  const login = request.action === 'login';
  show(login ? request.device : 'Привязать этот телефон?', (login ?
    'Разрешите вход только если адрес, устройство и номер совпадают с вашим запросом. ' :
    'Этот ключ позволит подтверждать вход с других устройств. ') +
    'До ' + new Date(request.expiresAt).toLocaleTimeString() + '.',
    {'Подтвердить в Android':approve,'Отменить':cancel});
}

async function init() {
  const {status} = await send('state');
  if (status === 'guest') return show('Войти с телефоном', 'Понадобится телефон с привязанным ключом.', {'Создать запрос':start});
  if (status === 'other') return show('Другая сессия', 'Откройте Connect на телефоне, где привязали ключ.');
  const native = window.Capacitor?.isPluginAvailable?.('SecretaryConnect');
  if (status === 'unbound' && native)
    return show('Привязка телефона', 'Подтверждайте вход отпечатком или системным кодом.',
      {'Привязать':async()=>confirmRequest(await send('bind'))});
  if (status !== 'bound') return show('Нужен Android', 'Откройте этот Host в приложении с поддержкой Secretary Connect на Android 11 или новее.');
  const revoke = () => show('Отозвать ключ?', 'Запросы входа будут отменены. Открытые сессии сохранятся.',
    {'Отозвать':async()=>result(await send('revoke')),'Назад':init});
  show('Ключ привязан', native ? 'Введите номер со своего второго устройства.' : 'Для подтверждения обновите приложение.',
    {...(native ? {'Проверить запрос':async()=>confirmRequest(await send('inspect',{id:input.value.trim().toUpperCase()}))} : {}),
      'Отозвать ключ':revoke});
  label.hidden = !native;
  input.value = '';
}

init().catch(failure);
