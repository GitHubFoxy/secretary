// Проверка умной предзагрузки истории: кнопки «Загрузить предыдущие сообщения» нет,
// окно 30 при открытии, догрузка фоном при прокрутке вверх, тихий автоповтор без кнопки.
const cdp = process.env.HISTORY_TEST_CDP || "http://127.0.0.1:9782";
const server = process.env.HISTORY_TEST_SERVER || "http://127.0.0.1:5198";
const tabs = await (await fetch(cdp + "/json")).json(),
  ws = new WebSocket(tabs.find((t) => t.type === "page").webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
const pageErrors = [];
let n = 0,
  p = new Map();
ws.onmessage = (e) => {
  let m = JSON.parse(e.data);
  if (m.method === "Runtime.exceptionThrown") pageErrors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  if (p.has(m.id)) {
    p.get(m.id)(m);
    p.delete(m.id);
  }
};
const send = (method, params = {}) =>
  new Promise((r) => {
    let id = ++n;
    p.set(id, r);
    ws.send(JSON.stringify({ id, method, params }));
  });
await send("Runtime.enable");
const ev = async (expression) => {
  let r = await send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r.result.exceptionDetails)
    throw Error(JSON.stringify(r.result.exceptionDetails));
  return r.result.result.value;
};
const until = async (expr, label) => {
  for (let i = 0; i < 150; i++) {
    if (await ev(`document.body && (${expr})`)) {
      console.log("PASS", label);
      return;
    }
    await Bun.sleep(50);
  }
  throw Error(label);
};
const mode = async (m) =>
  await (await fetch(server + "/control?mode=" + m)).json();
const historyButtons = () =>
  ev(
    `[...document.querySelectorAll('button')].filter(b=>b.textContent.includes('предыдущие сообщения')||b.textContent.includes('Повторить')).length`,
  );
const scrollTop = () =>
  ev(
    `(()=>{let s=document.querySelector('.overscroll-contain'); s.scrollTop=0; s.dispatchEvent(new Event('scroll')); return s.scrollTop})()`,
  );
const reset = async (m) => {
  await mode(m);
  await ev("localStorage.clear()");
  await send("Page.navigate", { url: server + "/" });
  await Bun.sleep(600);
};
// Ширина 390px по задаче.
await send("Emulation.setDeviceMetricsOverride", {
  width: 390,
  height: 700,
  deviceScaleFactor: 1,
  mobile: true,
});

// При сворачивании шагов остаток прокрутки уменьшается без события scroll.
await reset("bottom");
const arrow = `document.querySelector('[aria-label="К последнему сообщению"]')`;
await until(`!!document.querySelector('.overscroll-contain button[aria-expanded]')`, "steps loaded");
await ev(`window.list = document.querySelector('.overscroll-contain');
  window.collapsedBottom = list.scrollHeight - list.clientHeight;
  window.steps = list.querySelector('button[aria-expanded]');
  steps.click()`);
await until(`list.querySelector("ol") && !${arrow}`, "expanded at bottom");
await ev('list.scrollTop = collapsedBottom');
await until(arrow, "scroll up shows arrow");
await ev("window.readTop = list.scrollTop; steps.click()");
await until(`!list.querySelector("ol") && !${arrow}`, "collapse hides stale arrow");
if (await ev("list.scrollTop !== readTop")) throw Error("collapse moved reading position");

// --- Открытие: сразу окно ~30+ (две страницы), кнопок нет ---
await send("Page.enable");
const offlineHint = await send("Page.addScriptToEvaluateOnNewDocument", {
  source: "Object.defineProperty(navigator, 'onLine', {value:false})",
});
await reset("ok");
await until(`!navigator.onLine && document.body.innerText.includes('synthetic 60')`, "reachable Host while browser reports offline");
await send('Page.removeScriptToEvaluateOnNewDocument', {identifier:offlineHint.result.identifier});
await reset("ok");
await until(`document.body.innerText.includes('synthetic 60')`, "initial page");
await until(
  `document.body.innerText.includes('synthetic 21') && !document.body.innerText.includes('synthetic 20')`,
  "initial window prefetches second page",
);
let reqs = await mode("ok");
if (JSON.stringify(reqs.slice(-2)) !== JSON.stringify([null, 41]))
  throw Error("initial reads " + JSON.stringify(reqs));
console.log("PASS initial window is two pages");
if ((await historyButtons()) !== 0) throw Error("history button still present");
console.log("PASS no load-more button");
let initialCount = await ev(`document.querySelectorAll('[data-message]').length`);
if (initialCount < 30) throw Error("initial window too small: " + initialCount);
console.log("PASS initial window shows", initialCount);

// --- Быстрая прокрутка вверх: один фоновый запрос, спиннер, позиция не прыгает ---
await mode("hold");
await scrollTop();
await scrollTop();
await scrollTop();
await until(
  `document.body.innerText.includes('Загрузка…')`,
  "fast scroll starts background prefetch",
);
await Bun.sleep(300);
reqs = await mode("hold");
if (reqs.filter((b) => b === 21).length !== 1)
  throw Error("duplicate prefetch: " + JSON.stringify(reqs));
console.log("PASS single prefetch on fast scroll");
let anchor = await ev(
  `(()=>{let s=document.querySelector('.overscroll-contain'), a=[...s.querySelectorAll('[data-message]')].find(x=>x.getBoundingClientRect().bottom>s.getBoundingClientRect().top);window.testAnchor=a;return a.getBoundingClientRect().top})()`,
);
await mode("release");
await until(
  `document.body.innerText.includes('synthetic 1')`,
  "prefetch loads third page",
);
let restored = await ev(`window.testAnchor.getBoundingClientRect().top`);
if (Math.abs(anchor - restored) > 2)
  throw Error(`scroll position shifted ${anchor} to ${restored}`);
console.log("PASS scroll position preserved");
let counts = await ev(
  `Array.from({length:60},(_,i)=>[...document.querySelectorAll('[data-message]')].filter(e=>e.textContent.trim()==='synthetic '+(i+1)).length)`,
);
if (counts.some((x) => x !== 1))
  throw Error("duplicates or missing messages " + JSON.stringify(counts));
console.log("PASS no duplicates");
if ((await historyButtons()) !== 0) throw Error("history button appeared");
reqs = await mode("ok");
await scrollTop();
await Bun.sleep(400);
if ((await mode("ok")).length !== reqs.length)
  throw Error("request after full history loaded");
console.log("PASS no requests when history exhausted");

// --- Ошибка older: тихий автоповтор без кнопки, затем успех ---
await reset("ok");
await until(`document.body.innerText.includes('synthetic 21')`, "retry setup");
await mode("fail");
await scrollTop();
await until(
  `document.body.innerText.includes('Загрузка…')`,
  "older error keeps spinner",
);
await Bun.sleep(2500);
if ((await historyButtons()) !== 0) throw Error("retry button appeared");
if (await ev(`document.body.innerText.includes('synthetic failure')`))
  throw Error("failure text shown to user");
reqs = await mode("fail");
if (reqs.filter((b) => b === 21).length < 2)
  throw Error("no silent auto-retry: " + JSON.stringify(reqs));
console.log("PASS silent auto-retry without button");
await mode("ok");
await until(
  `document.body.innerText.includes('synthetic 1')`,
  "auto-retry succeeds",
);
if ((await historyButtons()) !== 0) throw Error("history button appeared");
console.log("PASS retry recovers history");

// --- Ошибка первички: открытие в fail, автоповтор, затем успех ---
await reset("fail");
await until(
  `document.body.innerText.includes('Загрузка сообщений')`,
  "initial load spinner on failure",
);
await Bun.sleep(2500);
if ((await historyButtons()) !== 0) throw Error("retry button on initial load");
reqs = await mode("fail");
if (reqs.filter((b) => b === null).length < 2)
  throw Error("no initial auto-retry: " + JSON.stringify(reqs.slice(-6)));
console.log("PASS initial load auto-retries");
await mode("ok");
await until(
  `document.body.innerText.includes('synthetic 21')`,
  "initial auto-retry recovers",
);
console.log("PASS initial recovery");

// --- Переподключение посреди фоновой догрузки ---
await reset("ok");
await until(`document.body.innerText.includes('synthetic 21')`, "reconnect setup");
await mode("hold");
await scrollTop();
await until(
  `document.body.innerText.includes('Загрузка…')`,
  "older request pending",
);
await mode("disconnect");
await mode("ok");
await Bun.sleep(1800);
await until(
  `!document.body.innerText.includes('Загрузка…') && document.body.innerText.includes('synthetic 60')`,
  "reconnect after interrupted request",
);
await scrollTop();
await until(
  `document.body.innerText.includes('synthetic 1')`,
  "load after reconnect",
);
let unique = await ev(
  `[...document.querySelectorAll('[data-message]')].map(e=>e.textContent.trim())`,
);
if (new Set(unique).size !== unique.length)
  throw Error("duplicates after reconnect");
console.log("PASS reconnect without duplicates");

// --- Переключение Session посреди догрузки: без ошибок и утечек ---
await reset("ok");
await until(`document.body.innerText.includes('synthetic 60')`, "switch setup");
await ev(
  `window.testErrors=[]; window.addEventListener('error', e => window.testErrors.push(String(e.error?.stack || e.message))); window.addEventListener('unhandledrejection', e => window.testErrors.push(String(e.reason?.stack || e.reason)))`,
);
await mode("hold");
await scrollTop();
await until(
  `document.body.innerText.includes('Загрузка…')`,
  "older request held before switch",
);
await ev(
  `window.oldScroller=document.querySelector('.overscroll-contain'); document.querySelector('[aria-label="Список сессий"]').click()`,
);
await ev(
  `[...document.querySelectorAll('aside a')].find(b=>b.textContent.includes('Other')).click()`,
);
await until(
  `document.body.innerText.includes('other session') && !window.oldScroller.isConnected`,
  "switch unmounts old list",
);
await mode("release");
await Bun.sleep(300);
if (await ev(`window.testErrors.length`))
  throw Error(
    "browser error after unmount: " +
      JSON.stringify(await ev(`window.testErrors`)),
  );
if (await ev(`document.body.innerText.includes('synthetic 21')`))
  throw Error("old page leaked into other session");
console.log("PASS delayed reply after unmount");

await ev(`document.querySelector('[aria-label="Список сессий"]').click()`);
await ev(
  `[...document.querySelectorAll('aside a')].find(b=>b.textContent.includes('History')).click()`,
);
await until(
  `document.body.innerText.includes('synthetic 60')`,
  "error isolation setup",
);
await mode("fail");
await scrollTop();
await until(
  `document.body.innerText.includes('Загрузка…')`,
  "older error pending before reconnect",
);
await mode("disconnect");
await mode("ok");
await Bun.sleep(1800);
await until(
  `document.body.innerText.includes('synthetic 60') && !document.body.innerText.includes('Загрузка сообщений')`,
  "reconnected after older error",
);
await ev(`document.querySelector('[aria-label="Список сессий"]').click()`);
await ev(
  `[...document.querySelectorAll('aside a')].find(b=>b.textContent.includes('Other')).click()`,
);
await until(
  `document.body.innerText.includes('other session')`,
  "other session after reconnect",
);
if (await ev(`document.body.innerText.includes('synthetic failure')`))
  throw Error("older error leaked into other session");
console.log("PASS older error does not leak after reconnect");

// --- URL удерживает Session при переходах и перезагрузке без кэша ---
const sessionInUrl = id => `new URLSearchParams(location.search).get('session') === '${id}'`;
await until(sessionInUrl(2), "selected Session is in the URL");
await ev("history.back()");
await until(
  `location.search === '' && document.body.innerText.includes('synthetic 60')`,
  "Back restores the previous Session",
);
await ev("history.forward()");
await until(
  `${sessionInUrl(2)} && document.body.innerText.includes('other session')`,
  "Forward restores the selected Session",
);
await ev(`localStorage.removeItem('last-chat')`);
await send("Page.reload");
await until(
  `${sessionInUrl(2)} && document.body.innerText.includes('other session')`,
  "reload restores Session from URL without cache",
);

// --- Корень и старый URL session=1 всегда открывают Secretary Agent ---
await ev(`localStorage.setItem('last-chat', JSON.stringify({selected:2, sessions:[{id:1,secretary:true,name:'Secretary'},{id:2,name:'Other'}], history:[], hasMore:false}))`);
await send("Page.navigate", {url: server + "/?session=1"});
await until(
  `location.search === '' && document.body.innerText.includes('synthetic 60')`,
  "legacy Secretary URL canonicalizes with replaceState",
);
await ev(`localStorage.setItem('last-chat', JSON.stringify({selected:2, sessions:[{id:1,secretary:true,name:'Secretary'},{id:2,name:'Other'}], history:[], hasMore:false}))`);
await send("Page.navigate", {url: server + "/"});
await until(
  `location.search === '' && document.body.innerText.includes('synthetic 60')`,
  "clean root opens Secretary despite cached Specialist",
);
// Back/forward must retain ordinary Session URLs and restore the corresponding chat.
await ev(`document.querySelector('[aria-label="Список сессий"]').click()`);
await ev(`[...document.querySelectorAll('aside a')].find(b=>b.textContent.includes('Other')).click()`);
await until(
  `${sessionInUrl(2)} && document.body.innerText.includes('other session')`,
  "selecting another Session keeps its URL",
);
await ev("history.back()");
await until(
  `location.search === '' && document.body.innerText.includes('synthetic 60')`,
  "Back restores Secretary Agent",
);
await ev("history.forward()");
await until(
  `${sessionInUrl(2)} && document.body.innerText.includes('other session')`,
  "Forward restores other Session",
);

// Переход из системного уведомления за пределы двух начальных страниц.
await mode("replies");
await send("Page.navigate", {url: server + "/?secretary&reply=7"});
await until(
  `(() => {
    const row = [...document.querySelectorAll('[data-message]')].find(el => el.textContent.trim() === 'synthetic 7');
    if (!row) return false;
    const rect = row.getBoundingClientRect();
    return rect.top >= document.querySelector('header').getBoundingClientRect().bottom &&
      rect.bottom <= document.querySelector('#message').getBoundingClientRect().top;
  })()`,
  "notification opens the exact older reply above the composer",
);

const failures = [];
await ev(`document.querySelector('[data-reply="6"]').style.height = '1300px'`);
await Bun.sleep(300);
if (await ev(`document.querySelector('[data-reply="7"]').getBoundingClientRect().top > 120`))
  failures.push("late image displaced target");
await ev(`(() => {
  const chat = document.querySelector('[aria-live="polite"].overflow-y-auto');
  const cover = document.createElement('div');
  cover.setAttribute('role','dialog');
  cover.setAttribute('aria-modal','true');
  cover.style.cssText='position:fixed;inset:0;z-index:90;background:black';
  chat.append(cover);
  chat.dispatchEvent(new WheelEvent('wheel'));
  chat.scrollTop = chat.scrollHeight;
})()`);
// Чтение требует 400 мс непрерывной видимости и периодической проверки.
await Bun.sleep(800);
const seen = "fetch('/seen').then(r => r.json()).then(ids => ids.includes(60))";
if (await ev(seen)) failures.push("covered reply marked read");
await ev(`document.querySelector('[aria-modal="true"]').remove()`);
await until(seen, "uncovered reply marked read");
await send("Page.navigate", {url: server + "/?secretary&reply=7&replyHost=previous"});
await Bun.sleep(600);
if (await ev(`!!document.querySelector('[data-reply="7"]')`)) failures.push("stale host cursor opened");
if (failures.length) throw Error(failures.join(', '));
console.log("PASS late layout, dialog and stale notification");

// Две базы по одному адресу имеют одинаковый максимальный курсор 60.
const cards = async (params = {}) =>
  (await fetch(server + "/cards?" + new URLSearchParams(params))).json();
const offline = async () => {
  await cards({offline: 1});
  await until(`document.querySelector('[aria-label="Нет связи с Host"]')`, "socket closed");
};
const reconnect = async (host, unread, extra = {}) => {
  await cards(host ? {offline: 0, host, ...extra, unread: JSON.stringify(unread)} : {offline: 0});
  await ev("window.dispatchEvent(new Event('online'))");
};
const mockCards = target => ev(`(() => {
  const tab = ${target};
  tab.cards = [];
  tab.Notification = class {
    static permission = 'granted';
    constructor(title, {body, tag}) {
      this.body = body;
      this.tag = tag;
      tab.cards.push(this);
    }
    close() { this.closed = true; this.onclose?.(); }
  };
})()`);
const seed = host => ev(`localStorage.setItem('browser-notifications:${host}',
  JSON.stringify({version:'', through:6, ids:[]}))`);
const run = crypto.randomUUID();
const first = run + "-a", second = run + "-b", shared = run + "-c";
await send("Page.navigate", {url: server + "/?session=2"});
await until(`document.body.innerText.includes('other session')`, "Specialist before notification");
await mockCards("window");
await ev("localStorage.setItem('browser-notifications','true')");
await seed(first);
await offline();
await reconnect(first, [7, 45, 50]);
await until(`cards.length === 3 && cards.every(c => !c.closed)`, "three unread cards");
await offline();
await ev("cards[0].onclick()");
await until(`cards[0].closed && ${sessionInUrl(2)}`, "offline click waits for hello");
// Другой клиент прочёл 45, пока эта вкладка не могла получить replySeen.
await cards({seen: 45});
await reconnect();
await until(`cards[1].closed && !cards[2].closed`, "replay closes only the missed read card");
await until(`(() => {
  const row = document.querySelector('[data-reply="7"]');
  if (row?.textContent.trim() !== '${first} 7') return false;
  const rect = row.getBoundingClientRect();
  return rect.top >= document.querySelector('header').getBoundingClientRect().bottom &&
    rect.bottom <= document.querySelector('#message').getBoundingClientRect().top;
})()`, "offline click opens reply 7 on third page after reconnect");
await until(`localStorage.getItem('last-chat')?.includes('${first} 60')`, "old history is cached");
if (await ev("cards.length !== 3 || cards[2].closed"))
  throw Error("unread card lost or duplicated during replay");
await offline();
await ev("cards[2].onclick()");
await reconnect(second, []);
await until(`document.body.innerText.includes('${second} 60') &&
  localStorage.getItem('last-chat')?.includes('${second} 60')`, "replacement history loaded");
if (await ev(`document.body.innerText.includes('${first}') ||
    localStorage.getItem('last-chat').includes('${first}') ||
    document.querySelector('[data-reply="7"]') !== null`))
  throw Error("old history survived database replacement");
console.log("PASS old DOM and cache cleared");

// Обе вкладки открывают Specialist, чтобы видимый ответ не считался прочитанным.
await ev(`document.querySelector('[aria-label="Список сессий"]').click()`);
await ev(`[...document.querySelectorAll('aside a')].find(b=>b.textContent.includes('Other')).click()`);
await until(sessionInUrl(2), "Specialist before stale click");
await send("Runtime.evaluate", {expression: "window.peer = window.open(location.href); void 0", userGesture: true});
await until(`peer?.document.body?.innerText.includes('other session')`, "second tab ready");
await mockCards("peer");
await seed(shared);
const disconnectBoth = async () => {
  await offline();
  await until(`peer.document.querySelector('[aria-label="Нет связи с Host"]')`, "both tabs offline");
};
await disconnectBoth();
const ids = Array.from({length: 12}, (_, i) => i + 7);
await reconnect(shared, ids, {race:1});
await ev("peer.dispatchEvent(new peer.Event('online'))");
const shown = `[...cards, ...peer.cards].filter(c => c.tag.startsWith('secretary-reply:${shared}:'))`;
await until(`${shown}.length >= 12`, "two tabs replay two pages");
await Bun.sleep(1600);
const tags = await ev(`${shown}.map(c => c.tag).sort()`);
const expected = ids.map(id => `secretary-reply:${shared}:${id}`).sort();
if (JSON.stringify(tags) !== JSON.stringify(expected)) throw Error(JSON.stringify(tags));
const pages = await cards();
if (pages.filter(after => after === 6).length !== 2 || pages.filter(after => after === 16).length !== 2)
  throw Error("unexpected replay pages " + JSON.stringify(pages));
console.log("PASS 12 distinct cards across two tabs", pages);
await disconnectBoth();
await ev(`${shown}.find(c => c.body === '${shared} 7').onclick()`);
await reconnect(run + "-d", [7]);
await ev("peer.dispatchEvent(new peer.Event('online'))");
await until(`document.querySelector('[aria-label="Связь с Host установлена"]') &&
  peer.document.querySelector('[aria-label="Связь с Host установлена"]') &&
  ${shown}.every(c => c.closed)`, "old cards closed after database replacement");
if (!await ev(`${sessionInUrl(2)} && peer.location.search === '?session=2'`))
  throw Error("offline click opened another database's reply");
console.log("PASS stale offline click ignored");
await ev("peer.close()");
ws.close();
if (pageErrors.length) throw Error(pageErrors.join("\n"));
