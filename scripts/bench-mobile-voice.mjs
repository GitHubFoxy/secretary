// После сборки web в изолированной копии, с Bun и Chromium в PATH:
// PLAYWRIGHT=/path/to/playwright-core/index.mjs node scripts/bench-mobile-voice.mjs /path/to/audio-models ./new-results 3
// В каталоге моделей нужны только asr/{gigaam,sherpa-onnx-offline} и tts/{piper,ru_RU-dmitri-medium.onnx*}.
// Новый Host и браузерный контекст на каждый замер. Обычный harness отвечает сразу, без внешнего API.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const question = 'Какая у меня завтра тренировка?';
const plan = 'Лёгкий бег 35 минут и растяжка 10 минут.';
const model = 'ru_RU-dmitri-medium';

// Запускается только в пустом HOME дочернего процесса Bun.
async function host() {
  const home = process.cwd();
  assert.equal(home, process.env.HOME);
  const root = join(home, '.secretary');
  mkdirSync(root, {mode:0o700});
  // Chromium загружает AudioWorklet вне перехвата Playwright. Host отдаёт его
  // с того же origin и с обычным CSP, не меняя каталог сборки.
  const assets = fileURLToPath(new URL('../web/dist/assets/',import.meta.url));
  mkdirSync('dist/assets',{recursive:true});
  for (const file of readdirSync(assets)) symlinkSync(join(assets,file),join('dist/assets',file));
  writeFileSync('dist/assets/index-probePCM.js',probe,{flag:'wx'});
  const { openAuth } = await import('../server/auth.ts');
  const { openDatabase } = await import('../server/database.ts');
  const { grantDataset, publishKnowledge } = await import('../server/knowledge.ts');
  const { adapters } = await import('../server/adapters.ts');
  const auth = openAuth(root);
  writeFileSync('cookie', auth.pair(auth.createCode(), 'synthetic'), {mode:0o600});
  for (const dir of ['asr','tts']) mkdirSync(join(root,dir));
  for (const path of ['asr/gigaam','asr/sherpa-onnx-offline','tts/piper',`tts/${model}.onnx`,`tts/${model}.onnx.json`])
    symlinkSync(join(process.env.MODELS,path),join(root,path));
  const db = openDatabase(join(root,'secretary.sqlite'));
  const insert = db.query("INSERT INTO sessions(id,parent_id,name,folder,harness,model,status) VALUES(?,?,?,?,'claude','opus','idle')");
  mkdirSync('training');
  insert.run(1,null,null,root);
  insert.run(2,1,'Ментор',join(home,'training'));
  const zone = 'Asia/Krasnoyarsk', key = 'training';
  const day = new Intl.DateTimeFormat('sv-SE',{timeZone:zone}).format(Date.now()+86400000);
  grantDataset(db,2,key,zone,['тренировка']);
  publishKnowledge(db,2,{key,expected:0,entries:[{day,answer:plan,source:'План № 17'}],validUntil:new Date(Date.now()+3600000).toISOString()});
  db.run("INSERT OR REPLACE INTO owner_settings(name,enabled) VALUES('fastMode',?)",[Number(process.env.FAST)]);
  db.close();
  adapters.claude = async options => {
    writeFileSync('harness','1',{flag:'a'});
    options.onSessionId(options.resumeId ?? crypto.randomUUID());
    options.onDispatching();
    options.onAccepted();
    options.onEvent({type:'result',result:plan});
    return true;
  };
  globalThis.fetch = async () => { throw Error('Нет сети'); };
  globalThis.WebSocket = class { constructor() { throw Error('Нет сети'); } };
  await import('../server/index.ts');
}

// Оба отвода работают в графе Web Audio, без чтения физического микрофона.
// На входе запоминаем последний отсчёт речи, на выходе — первый отсчёт ответа.
const probe = `registerProcessor('probe', class extends AudioWorkletProcessor {
  process([channels]) {
    const pcm = channels[0];
    const first = pcm?.findIndex(x => Math.abs(x) > 0.008) ?? -1;
    if (first >= 0) this.port.postMessage([(currentFrame+first)/sampleRate,
      (currentFrame+pcm.findLastIndex(x => Math.abs(x)>0.008))/sampleRate]);
    return true;
  }
})`;

function instrument(call) {
  const timing = window.timing = {commits:0,sends:0};
  const microphone = new AudioContext({sampleRate:24000});
  const input = microphone.createMediaStreamDestination();
  navigator.mediaDevices.getUserMedia = async () => {
    await microphone.resume();
    return input.stream;
  };
  const time = (ctx, at) => performance.now() + 1000*(at-ctx.currentTime);
  async function meter(ctx, output) {
    await ctx.audioWorklet.addModule('/assets/index-probePCM.js');
    const node = new AudioWorkletNode(ctx,'probe');
    node.port.onmessage = ({data:[first,last]}) => {
      if (output) timing.sound ??= time(ctx,first);
      else timing.end = time(ctx,last);
    };
    node.connect(ctx.destination);
    return node;
  }
  window.say = async () => {
    const source = microphone.createBufferSource();
    source.buffer = await microphone.decodeAudioData(await (await fetch('/question.wav')).arrayBuffer());
    source.connect(input);
    if (!call) source.connect(await meter(microphone,false));
    source.start();
    await new Promise(resolve => source.onended = resolve);
  };
  if (call) {
    localStorage.setItem('secretary.call.route.v1', JSON.stringify({id:'secretary-local',voice:'default'}));
    const create = AudioContext.prototype.createMediaStreamSource;
    AudioContext.prototype.createMediaStreamSource = function(stream) {
      const source = create.call(this,stream);
      meter(this,false).then(node => { source.connect(node); window.ready = true; });
      return source;
    };
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function(...args) {
      if (this.context !== microphone) this.connect(this.context.outputMeter);
      return start.apply(this,args);
    };
    window.AudioContext = class extends AudioContext {
      constructor(options) {
        super(options);
        meter(this,true).then(node => this.outputMeter = node);
      }
    };
  }
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function(raw) {
    const cmd = JSON.parse(raw);
    if (cmd.type === 'send') timing.sends++;
    if (cmd.type === 'realtimeCommit') {
      timing.commits++;
      timing.commit = performance.now();
    }
    return send.call(this,raw);
  };
}

async function measure(browser, env, wav, out, name, call, fast) {
  const dir = mkdtempSync(join(tmpdir(),'voice-host-'));
  const child = spawn('bun',[fileURLToPath(import.meta.url),'--host'],{
    cwd:dir,env:{...env,HOME:dir,TMPDIR:dir,SECRETARY_WEB_DIR:dir,FAST:String(Number(fast)),SECRETARY_HARNESSES:'claude',
      SECRETARY_PORT:'0',SECRETARY_MCP_PORT:'0',SECRETARY_PREVIEW_PORT:'0'},stdio:['ignore','pipe','inherit'],
  });
  let page;
  try {
    let url;
    for await (const line of createInterface({input:child.stdout})) {
      if (line.startsWith('Secretary: http://127.0.0.1:')) { url = line.slice(11); break; }
    }
    assert(url,'Host не запустился');
    page = await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,serviceWorkers:'block'});
    page.setDefaultTimeout(90000);
    await page.context().addCookies([{url,name:'secretary',value:readFileSync(join(dir,'cookie'),'utf8'),httpOnly:true}]);
    await page.route('**/*', route => {
      const request = new URL(route.request().url());
      if (request.origin !== new URL(url).origin) return route.abort();
      if (request.pathname === '/question.wav') return route.fulfill({body:wav,contentType:'audio/wav'});
      return route.continue();
    });
    await page.addInitScript(instrument,call);
    await page.goto(url);
    const button = name => page.getByRole('button',{name,exact:true});
    if (call) {
      await button('Позвонить').tap();
      await button('Выключить микрофон').waitFor();
      await page.waitForFunction(() => window.ready);
    } else {
      await button('Голосовое сообщение').press('Enter');
      await button('Отправить голосовое сообщение').waitFor();
    }
    await page.evaluate(() => window.say());
    if (call) {
      await page.waitForFunction(() => window.timing.sound);
    } else {
      await button('Отправить голосовое сообщение').tap();
      await page.waitForFunction(expected => {
        const reply = document.querySelector('[data-reply]');
        if (!reply?.innerText.includes(expected)) return false;
        const bounds = reply.getBoundingClientRect();
        if (bounds.top < 0 || bounds.bottom > document.querySelector('#message').getBoundingClientRect().top) return false;
        if (window.timing.visible) return true;
        requestAnimationFrame(() => { window.timing.visible ??= performance.now(); });
      },plan);
      await page.getByText(question,{exact:true}).waitFor();
    }
    const t = await page.evaluate(() => window.timing);
    assert.equal(t.sends,call ? 0 : 1);
    assert.equal(t.commits,call ? 1 : 0);
    const log = join(dir,'harness');
    assert.equal(existsSync(log) ? readFileSync(log).length : 0,fast ? 0 : 1);
    const ms = Math.round((call ? t.sound : t.visible)-t.end);
    assert(ms > 0);
    await page.screenshot({path:join(out,name+'.png')});
    return {name,ms,...(call && {vadMs:Math.round(t.commit-t.end),afterCommitMs:Math.round(t.sound-t.commit)})};
  } catch (error) {
    if (page && !page.isClosed()) await page.screenshot({path:join(out,name+'-error.png')}).catch(() => {});
    throw error;
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child,'exit');
      child.kill();
      await exit;
    }
    await page?.close();
    rmSync(dir,{recursive:true,force:true});
  }
}

async function main() {
  const [models, output, count = '3'] = process.argv.slice(2);
  const n = Number(count);
  assert(models && output && Number.isSafeInteger(n) && n >= 3);
  const {chromium} = await import(process.env.PLAYWRIGHT || 'playwright-core');
  const out = resolve(output);
  mkdirSync(out,{mode:0o700});
  const env = {PATH:process.env.PATH,MODELS:resolve(models),TZ:'Asia/Krasnoyarsk',LANG:'C.UTF-8'};
  const wav = execFileSync(join(env.MODELS,'tts/piper/piper'),['-m',join(env.MODELS,'tts',model+'.onnx'),
    '--noise_scale','0','--noise_w','0','-f','-'],{input:question+'\n',env:{...env,HOME:out}});
  const launch = () => chromium.launch({executablePath:'/usr/bin/chromium',env:{...env,HOME:out},
    args:['--mute-audio','--autoplay-policy=no-user-gesture-required','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
  const rows = [];
  for (let i=1;i<=n;i++) {
    for (const [mode,call,fast] of [['ordinary',false,false],['fast',false,true],['local-ordinary',true,false],['local-fast',true,true]]) {
      const browser = await launch();
      try {
        const row = await measure(browser,env,wav,out,mode+'-'+i,call,fast);
        rows.push(row);
        console.log(row);
        writeFileSync(join(out,'results.json'),JSON.stringify(rows,null,2));
      } finally { await browser.close(); }
    }
  }
}

if (process.argv[2] === '--host' && typeof Bun !== 'undefined') await host();
else await main();
