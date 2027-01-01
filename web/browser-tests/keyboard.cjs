// node web/browser-tests/keyboard.cjs /path/to/isolated/dist /path/to/screens
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const [, , dist, out] = process.argv;
const origin = 'http://localhost';
const viewport = {width:390, height:844};
const keyboardHeight = 380;
fs.mkdirSync(out, {recursive:true});

async function check(browser, mode) {
  const page = await browser.newPage({viewport, hasTouch:true, isMobile:true, serviceWorkers:'block'});
  const history = Array.from({length:60}, (_, i) => ({
    kind:'user', text:'Заметка о поездке №' + (i+1), cursor:i+1, images:[],
  }));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const file = path.join(dist, url.pathname === '/' ? 'index.html' : url.pathname);
    return fs.existsSync(file) && fs.statSync(file).isFile() ? route.fulfill({path:file}) : route.fulfill({json:{}});
  });
  let emit;
  await page.routeWebSocket('**/*', socket => {
    emit = event => socket.send(JSON.stringify(event));
    socket.onMessage(data => {
      const cmd = JSON.parse(data);
      const body = cmd.type === 'read' ? {messages:history, queue:[], hasMore:false} : {text:''};
      emit({type:'reply', requestId:cmd.requestId, ...body});
      if (cmd.type === 'send') emit({type:'message', sessionId:1, message:{
        kind:'user', cursor:61, text:cmd.text, clientMessageId:cmd.clientMessageId, images:[],
      }});
    });
    emit({type:'hello', optimisticMessages:1});
    emit({type:'sessions', sessions:[{id:1, secretary:true, name:'Поездка', harness:'codex', status:'idle'}]});
  });
  const errors = [];
  page.on('pageerror', error => errors.push(error));
  await page.goto(origin);
  const input = page.locator('#message');
  const list = page.getByRole('log');
  await page.getByText('Заметка о поездке №60', {exact:true}).waitFor();
  await input.fill('Что взять в дорогу?');
  await page.getByRole('button',{name:'Отправить', exact:true}).tap();
  await page.getByText('Что взять в дорогу?', {exact:true}).waitFor();
  emit({type:'message', sessionId:1, message:{kind:'agent', cursor:62, text:
    'Список для поездки\n\n- Паспорт\n- Билеты\n- Вода\n- Зарядка\n- Наушники\n- Куртка\n- Аптечка\n- Карта\n\nВстреча у вокзала в 10 утра.'}});
  await page.getByText('Встреча у вокзала в 10 утра.').waitFor();
  async function keyboard(open, inset = keyboardHeight) {
    const height = viewport.height - (open ? inset : 0);
    if (mode === 'resize') await page.setViewportSize({...viewport,height});
    else await page.evaluate(height => {
      Object.defineProperty(visualViewport,'height',{configurable:true,value:height});
      visualViewport.dispatchEvent(new Event('resize'));
      document.querySelector('#ime')?.remove();
      if (height === innerHeight) return;
      const ime = document.createElement('div');
      ime.id = 'ime';
      ime.style.cssText = 'position:fixed;inset:'+height+'px 0 0;background:#25262a;color:white;display:grid;place-items:center;z-index:100';
      ime.textContent = 'Экранная клавиатура · имитация';
      document.body.append(ime);
    },height);
  }
  async function measure(stage) {
    const result = await list.evaluate(async el => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const field = document.querySelector('#message');
      const last = [...el.querySelectorAll('[data-message]')].at(-1);
      const rect = field.getBoundingClientRect();
      return {scrollTop:el.scrollTop, remaining:el.scrollHeight-el.scrollTop-el.clientHeight,
        gap:rect.top-last.getBoundingClientRect().bottom, inputBottom:rect.bottom,
        visibleBottom:visualViewport.offsetTop+visualViewport.height, focused:document.activeElement===field};
    });
    await page.screenshot({path:path.join(out, mode+'-'+stage+'.png')});
    return result;
  }
  const initial = await measure('initial');
  await keyboard(true);
  const opened = await measure('opened');
  await list.evaluate(el => {el.dispatchEvent(new Event('touchmove',{bubbles:true})); el.scrollTop -= 850;});
  const reading = await measure('reading');
  await keyboard(false);
  const closed = await measure('closed');
  await keyboard(true);
  const reopened = await measure('reopened');
  await list.evaluate(el => {
    el.dispatchEvent(new Event('touchmove',{bubbles:true}));
    el.scrollTop = el.scrollHeight - el.clientHeight - 200;
  });
  const near = await measure('near');
  await keyboard(false);
  await measure('clamped');
  // During IME animation the saved top is temporarily within 32px of the end.
  await keyboard(true, keyboardHeight - 200 + 12);
  await measure('midway');
  await keyboard(true);
  const restored = await measure('restored');
  await page.close();
  assert.deepEqual(errors, []);
  return {initial,opened,reading,closed,reopened,near,restored};
}

(async () => {
  const browser = await chromium.launch({executablePath:'/usr/bin/chromium'});
  try {
    const results = {};
    for (const mode of ['resize','overlay']) {
      const result = await check(browser,mode);
      fs.writeFileSync(path.join(out,mode+'.json'), JSON.stringify(result,null,2));
      results[mode] = result;
    }
    for (const [mode, result] of Object.entries(results)) {
      const {initial,opened,reading,closed,reopened} = result;
      assert.ok(Math.abs(result.near.scrollTop-result.restored.scrollTop)<=1, mode + ': позиция рядом с концом');
      assert.ok(initial.remaining <= 1, mode + ': список изначально внизу');
      assert.ok(opened.gap >= 0 && opened.remaining <= 1, mode + ': конец ответа виден');
      assert.ok(reading.scrollTop < opened.scrollTop - keyboardHeight, mode + ': пролистали вверх');
      for (const [stage, r] of Object.entries(result)) {
        assert.ok(r.focused && r.inputBottom <= r.visibleBottom + 1, mode + ': поле ввода ' + stage);
      }
      for (const r of [closed,reopened]) {
        assert.ok(Math.abs(r.scrollTop-reading.scrollTop) <= 1, mode + ': позиция чтения');
      }
    }
  } finally { await browser.close(); }
})();
