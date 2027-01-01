// Из web/ с доступным playwright-core: bun browser-tests/memory-reconnect.cjs
const {chromium} = require('playwright-core');
const assert = require('node:assert/strict');

async function run() {
  const {build} = await import('vite');
  const [{output}] = await build({configFile:false,plugins:[(await import('@sveltejs/vite-plugin-svelte')).svelte(),(await import('@tailwindcss/vite')).default()],logLevel:'error',build:{write:false,lib:{
    entry:'browser-tests/memory-reconnect.js',formats:['es'],
  }}});
  let browser, facts=0, lists=0, reads=0, writes=0, peer;
  const server = Bun.serve({
    hostname:'127.0.0.1', port:0,
    fetch(req, server) {
      if (server.upgrade(req)) return;
      const path=new URL(req.url).pathname;
      if (path==='/settings/memory') {
        if (req.method!=='GET') { writes++; return new Response('',{status:405}); }
        if (!new URL(req.url).search) {
          lists++;
          return Response.json(['demo.md']);
        }
        if (++reads===1) {
          peer.terminate();
          return new Promise(resolve=>req.signal.addEventListener('abort',()=>resolve(new Response(''))));
        }
        return Response.json({text:'Синтетический пример',version:1});
      }
      if (path==='/blank') return new Response('<link rel="stylesheet" href="/style.css"><body><script type="module">import {run} from "/browser-tests/memory-reconnect.js";run("ws://"+location.host+"/ws")</script></body>',{headers:{'Content-Type':'text/html'}});
      if (path==='/browser-tests/memory-reconnect.js') return new Response(output.find(f=>f.type==='chunk').code,{headers:{'Content-Type':'text/javascript'}});
      if (path==='/style.css') return new Response(output.find(f=>f.fileName.endsWith('.css')).source,{headers:{'Content-Type':'text/css'}});
      return new Response('',{status:404});
    },
    websocket:{message(ws,raw) {
      const cmd=JSON.parse(raw);
      if (cmd.type!=='facts') { writes++; return; }
      if (++facts===1) return; // Соединение живо, но ответ потерян.
      if (facts===2) return ws.terminate();
      ws.send(JSON.stringify({type:'reply',requestId:cmd.requestId,scope:'demo',projects:[],facts:[],suggestions:[]}));
    },open(ws){peer=ws;}},
  });
  try {
    browser = await chromium.launch({executablePath:process.env.BROWSER || '/usr/bin/chromium', args:['--disable-background-networking','--no-proxy-server']});
    const p = await browser.newPage();
    p.setDefaultTimeout(60000);
    p.on('pageerror',err=>console.error(err.stack));


    const base='http://127.0.0.1:'+server.port+'/';
    await p.route(base+'settings/memory',r=>{ lists++;return r.abort(); },{times:1});
    await p.goto(base+'blank');
    await p.locator('select').waitFor();
    await p.getByText('Файлы Markdown',{exact:true}).click();
    await p.getByText('demo.md',{exact:true}).click();
    const editor=p.locator('textarea');

    assert.equal(await editor.inputValue(),'Синтетический пример');
    if (process.env.SNAPSHOT) await p.screenshot({path:process.env.SNAPSHOT});
    await editor.fill('Черновик');
    const reopened=p.waitForEvent('websocket');
    peer.terminate();
    await reopened;
    assert.equal(await editor.inputValue(),'Черновик');
    assert.deepEqual([facts,lists,reads,writes],[3,2,2,0]);
  } finally { await browser?.close(); server.stop(true); }
}
run().catch(e=>{ console.error(e);process.exitCode=1; });
