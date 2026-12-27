// Run from web with node browser-tests/power-call-check.js. No Host, device or provider.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const { chromium } = await import(process.env.PLAYWRIGHT || 'playwright-core');
import { createServer } from 'vite';

const vite = await createServer({server:{host:'127.0.0.1',middlewareMode:true,hmr:false,watch:null},optimizeDeps:{holdUntilCrawlEnd:false,noDiscovery:true,include:['@capacitor/core','svelte','svelte/internal/client','svelte/reactivity']}});
const browser = await chromium.launch({executablePath:process.env.CHROMIUM || '/usr/lib/chromium/chromium',
  args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--autoplay-policy=no-user-gesture-required']});
try {
  for (const cold of [true,false]) {
    const page = await browser.newPage({serviceWorkers:'block',viewport:{width:390,height:800}});
    page.setDefaultTimeout(10000);
    const errors = [], commands = [];
    page.on('pageerror',error=>{errors.push(error); console.error(error.message);});
    await page.route('**/*',async route=>{
      const url = new URL(route.request().url());
      if (url.origin!=='https://host.invalid') return route.abort();
      if (url.pathname==='/') return route.fulfill({contentType:'text/html',body:
        '<div id="app"></div><script type="module" src="/src/main.js"></script>'});
      if (url.pathname === '/src/realtime-worklet.js') {
        const source = await readFile('src/realtime-worklet.js','base64');
        return route.fulfill({contentType:'text/javascript',body:`export default "data:text/javascript;base64,${source}"`});
      }
      if (/^\/(src|@|node_modules)/.test(url.pathname)) {
        const result = await vite.transformRequest(url.pathname+url.search);
        if (result) return route.fulfill({contentType:'text/javascript',body:result.code});
      }
      return route.fulfill({json:{}});
    });
    const model = cold ? {mode:'cascade',asr:'test-asr',llm:'test-llm',tts:'test-tts'} : 'test-native';
    await page.addInitScript(({cold,model})=>{
      localStorage.setItem('secretary.call.route.v1',JSON.stringify({id:model,voice:'chosen'}));
      window.pendingCall = cold;
      navigator.mediaDevices.getUserMedia = async () => new AudioContext({sampleRate:24000}).createMediaStreamDestination().stream;
      window.androidBridge = {};
      window.Capacitor = {
        PluginHeaders:[{name:'Host',methods:[{name:'takePowerCall',rtype:'promise'}]}],
        async nativePromise(plugin,method) {
          if (method!=='takePowerCall') return {};
          const start = window.pendingCall;
          window.pendingCall = false;
          return {start};
        },
      };
    },{cold,model});
    await page.routeWebSocket('**/*',ws=>{
      const send = value=>ws.send(JSON.stringify(value));
      ws.onMessage(data=>{
        const cmd = JSON.parse(data);
        if (['callStart','callEnd','realtimeStart'].includes(cmd.type)) commands.push(cmd);
        if (cmd.requestId) send({type:'reply',requestId:cmd.requestId,messages:[],queue:[],apps:[],notes:[],draft:'',
          models:[{id:'test-native',voices:['other','chosen']}],asr:[{id:'test-asr'}],llm:[{id:'test-llm'}],
          tts:[{id:'test-tts',voices:['other','chosen']}]});
      });
      send({type:'hello'});
      send({type:'sessions',sessions:[{id:1,secretary:true,status:'idle',harness:'codex'}]});
    });
    const power = () => page.evaluate(()=>{
      window.pendingCall = true;
      window.dispatchEvent(new Event('secretary-power'));
      window.dispatchEvent(new Event('secretary-power'));
    });
    await page.goto('https://host.invalid/',{timeout:90000});
    if (!cold) {
      await page.getByRole('button',{name:'Позвонить',exact:true}).waitFor();
      assert.equal(commands.length,0);
      await power();
    }
    const button = name=>page.getByRole('button',{name,exact:true});
    const full = button('Secretary · Вернуться к панели');
    await full.waitFor();
    await button('Выключить микрофон').waitFor().catch(async e=>{console.error(await page.locator('body').innerText(),commands); throw e;});
    await button('Свернуть в шар').click();
    await button('Открыть панель Secretary').waitFor();
    await power();
    await full.waitFor();
    assert.deepEqual(commands.map(c=>c.type),['callStart','realtimeStart']);
    assert.deepEqual(commands[1].model,model);
    assert.equal(commands[1].voice,'chosen');
    assert.equal(commands[1].callId,commands[0].callId);
    await button('Завершить звонок').click();
    await button('Позвонить').waitFor();
    assert.equal(commands.filter(c=>c.type==='callEnd').length,1);
    assert.deepEqual(errors,[]);
    await page.close();
    console.log(cold?'cold Cascade OK':'warm Native OK');
  }
} finally {
  await browser.close();
  await vite.close();
}
