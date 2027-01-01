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
    page.on('pageerror',error=>{errors.push(error); console.error(error.stack);});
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
      if (url.pathname.startsWith('/settings/agents/')) return route.fulfill({json:{text:'',system:''}});
      if (url.pathname==='/settings/specialist-model') return route.fulfill({body:'null'});
      return route.fulfill({json:{}});
    });
    const model = cold ? {mode:'cascade',asr:'test-asr',llm:'test-llm',tts:'test-tts'} : 'test-native';
    await page.addInitScript(({cold,model})=>{
      localStorage.setItem('secretary.call.route.v1',JSON.stringify({id:model,voice:'chosen'}));
      window.pendingCall = cold ? crypto.randomUUID() : null;
      navigator.mediaDevices.getUserMedia = async () => {
        const stream = new AudioContext({sampleRate:24000}).createMediaStreamDestination().stream;
        if (window.delayMic) {
          window.track = stream.getTracks()[0];
          await new Promise(resolve => window.releaseMic = resolve);
        }
        return stream;
      };
      window.androidBridge = {};
      window.Capacitor = {
        PluginHeaders:[{name:'Host',methods:['powerCallState','takePowerCall'].map(name=>({name,rtype:'promise'}))}],
        async nativePromise(plugin,method,args) {
          if (method==='powerCallState') return {id:window.pendingCall,allowed:!window.locked};
          if (method!=='takePowerCall') return {};
          const start = !!args.id && args.id === window.pendingCall;
          if (start) window.pendingCall = null;
          return {start};
        },
      };
    },{cold,model});
    let push;
    const decisions=[];
    const decided=Promise.withResolvers();
    await page.routeWebSocket('**/*',ws=>{
      const send = value=>ws.send(JSON.stringify(value));
      push=send;
      ws.onMessage(data=>{
        const cmd = JSON.parse(data);
        if(cmd.type==='realtimeDecision') { decisions.push(cmd); decided.resolve(); }
        if (['callStart','callEnd','realtimeStart'].includes(cmd.type)) commands.push(cmd);
        if (cmd.requestId) send({type:'reply',requestId:cmd.requestId,text:'',messages:[],queue:[],apps:[],notes:[],draft:'',
          models:[{id:'test-native',voices:['other','chosen']}],asr:[{id:'test-asr'}],llm:[{id:'test-llm'}],
          tts:[{id:'test-tts',voices:['other','chosen']}]});
      });
      send({type:'hello'});
      send({type:'sessions',sessions:[{id:1,secretary:true,status:'idle',harness:'codex',folder:'/synthetic',model:'test'}]});
    });
    const power = () => page.evaluate(()=>{
      window.pendingCall = crypto.randomUUID();
      window.dispatchEvent(new Event('secretary-power'));
      window.dispatchEvent(new Event('secretary-power'));
    });
    await page.goto('https://host.invalid/',{timeout:90000});
    const button = name=>page.getByRole('button',{name,exact:true});
    const full = button('Secretary · Вернуться к панели');
    if (!cold) {
      await button('Позвонить').waitFor();
      for (const hidden of [true,false]) {
        await page.evaluate(()=>{ window.delayMic = true; window.releaseMic = null; });
        await power();
        await page.waitForFunction(()=>!!window.releaseMic);
        await page.evaluate(hidden=>{
          if (hidden) {
            Object.defineProperty(document,'hidden',{value:true,configurable:true});
            document.dispatchEvent(new Event('visibilitychange'));
          } else window.locked = true;
          window.releaseMic();
        },hidden);
        await page.waitForFunction(()=>window.track.readyState==='ended');
        await button('Позвонить').waitFor();
        await page.evaluate(()=>{
          delete document.hidden;
          window.locked = window.delayMic = false;
          document.dispatchEvent(new Event('visibilitychange'));
        });
        assert.deepEqual(commands,[]);
      }
      await button('Настройки сессии').click();
      await power();
      await page.waitForFunction(()=>!window.pendingCall);
      await page.getByRole('dialog',{name:'Secretary Agent'}).waitFor();
      await page.keyboard.press('Escape');
      await button('Список сессий').click();
      await page.locator('button[title="Настройки"]').click();
      await page.getByRole('button',{name:/Указать имя|Изменить имя/}).click();
      const draft = page.locator('#owner-name');
      await draft.fill('synthetic draft');
      await power();
      await page.waitForFunction(()=>!window.pendingCall);
      assert.equal(await draft.inputValue(),'synthetic draft');
      await button('Отмена').click();
      await button('Назад').click();
      assert.deepEqual(commands,[]);
      await power();
    }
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
    const {callId,streamId}=commands[1];
    const request={type:'realtime',kind:'proposal',callId,streamId,token:'one',action:'start',task:0,
      text:cold?'Поручи проверить статус проекта Lampa':'Поручи найти в истории обсуждение приложения Lampa',handsFree:true,tasks:[]};
    push({...request,streamId:'old',token:'old'});
    push(request);
    push(request);
    await Promise.race([decided.promise,page.waitForTimeout(3000)]);
    assert.equal(await page.getByRole('region',{name:'Запрос согласия'}).count(),0);
    push({...request,kind:'task',message:'Поручение принято'});
    await page.getByText('Поручение принято',{exact:true}).waitFor();
    const notice = page.getByText('Поручение принято',{exact:true});
    await notice.evaluate(el=>Promise.allSettled(el.closest('section').getAnimations({subtree:true})
      .filter(a=>a.effect.getTiming().iterations!==Infinity).map(a=>a.finished)));
    const face = await page.locator('.face').boundingBox();
    assert((await notice.boundingBox()).y > face.y + face.height);
    if (process.env.CALL_SHOTS) await page.screenshot({path:process.env.CALL_SHOTS+'/hands-free-'+(cold?'cascade':'native')+'-390.png'});
    push({...request,handsFree:false,token:'sensitive',action:'secretary',threads:[{id:1}],text:'Сохрани отчёт'});
    await page.getByRole('region',{name:'Запрос согласия'}).waitFor();
    assert.deepEqual(decisions.map(d=>[d.token,d.action,d.text]),[['one','start',request.text]]);
    await button('Отклонить').click();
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
