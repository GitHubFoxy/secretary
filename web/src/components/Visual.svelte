<script module>
  const running = new Map();
</script>
<script>
  import {getContext,onMount} from 'svelte';
  import {paint} from '../visual.js';
  let {message, sessionId, connected} = $props();
  const send = getContext('visualAnswer');
  let frame, confirm, restart, discard;
  let full = $state(false);
  let dirty = $state(false), paused = $state(false);
  let proposal = $state(''), review = $state(''), sent = $state(''), error = $state('');
  let busy = $state(false), expanded = $state(false), failed = $state(false), height = $state(180);
  const shell = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"><style>body{margin:0;padding:16px;font:15px system-ui;color:#172522;overflow-wrap:anywhere}*{box-sizing:border-box;max-width:100%}button,input,textarea,select{font:inherit;padding:8px;accent-color:#09715e}button{border:0;border-radius:10px;background:#096855;color:white;cursor:pointer}</style><body></body>`;

  onMount(()=>{
    let worker, timer, resize, release, listeners;
    function stop() {
      listeners?.abort();
      running.delete(stop);
      worker?.terminate();
      worker = null;
      clearTimeout(timer);
      clearTimeout(release);
      dirty = false;
      paused = true;
    }
    function fail() {
      failed = true;
      stop();
    }
    const docReady = ()=>{
      const doc = frame.contentDocument;
      resize = new ResizeObserver(()=>height=Math.min(440,Math.max(120,doc.body.offsetHeight+1)));
      resize.observe(doc.body);
      visibility.observe(frame);
    };
    const visibility = new IntersectionObserver(([entry])=>{
      clearTimeout(release);
      if (entry.isIntersecting) {
        if (!paused && !worker) start();
      } else if (worker && !dirty) release = setTimeout(()=>{if (!dirty) stop();},30000);
    });
    function start() {
      if (running.size >= 5) {
        const idle = [...running].find(([,canStop])=>canStop());
        if (!idle) { full = paused = true; return; }
        idle[0]();
      }
      full = false;
      running.set(stop,()=>!dirty && !busy && !expanded && !confirm.open);
      paused = dirty = false;
      proposal = '';
      const doc = frame.contentDocument;
      doc.body.replaceChildren();
      worker = new Worker(new URL('../visual.worker.js',import.meta.url),{type:'module'});
      worker.onerror = fail;
      let waiting = 0;
      function post(data) {
        if (++waiting === 1) timer = setTimeout(fail,8000);
        if (waiting > 100) return fail();
        worker.postMessage(data);
      }
      worker.onmessage = ({data})=>{
        if (!--waiting) clearTimeout(timer);
        if (!data) return fail();
        try {
          paint(doc,data.tree);
          proposal = typeof data.proposal === 'string' ? data.proposal.trim().slice(0,2000) : '';
        } catch { fail(); }
      };
      listeners = new AbortController();
      for (const type of ['click','input','change']) doc.addEventListener(type,e=>{
        const el = e.target;
        if (!e.isTrusted || !el.dataset.node) return;
        dirty = true;
        post({type,id:Number(el.dataset.node),value:el.value,checked:el.checked});
      },{signal:listeners.signal});
      post(message.html);
    }
    restart = start;
    discard = stop;
    frame.addEventListener('load',docReady,{once:true});
    frame.srcdoc = shell;
    return ()=>{visibility.disconnect();resize?.disconnect();stop();};
  });

  async function submit() {
    if (busy || !review || review === sent || !connected) return;
    busy = true;
    error = '';
    try {
      await send(sessionId,message.cursor,review);
      sent = review;
      dirty = false;
      confirm.close();
    } catch { error = 'Нет подтверждения. Повтор безопасен с тем же текстом.'; }
    finally { busy = false; }
  }
</script>

<svelte:window onkeydown={e=>{if(e.key==='Escape' && !confirm.open) expanded=false;}}/>
<section data-dirty={dirty || undefined} class="visual flex flex-col gap-2 rounded-2xl border border-neutral-700 bg-neutral-900 p-3" class:expanded>
  <header class="flex items-center justify-between gap-2">
    <strong class="truncate">{message.title}</strong>
    {#if dirty && !busy}
      <button class="ml-auto text-sm text-neutral-300" onclick={()=>{if(window.confirm('Сбросить ввод в этой визуализации?')) discard();}}>Сбросить</button>
    {/if}
    <button class="rounded-lg bg-neutral-800 px-3 py-2 text-sm" onclick={()=>expanded=!expanded}>{expanded?'Свернуть':'Развернуть'}</button>
  </header>
  {#if failed}
    <p role="alert">Визуализация остановлена. Ошибка кода или превышен лимит.</p>
  {:else}
    {#if full}<p>Завершите или сбросьте ввод в одной из открытых визуализаций.</p>{/if}
    {#if paused}<button class="p-3" onclick={()=>restart()}>Запустить заново</button>{/if}
    <iframe data-visual hidden={paused} bind:this={frame} title="Визуализация" sandbox="allow-same-origin" referrerpolicy="no-referrer"
      class="w-full rounded-xl bg-white" style:height={height+'px'}></iframe>
    {#if proposal && !paused}
      <button class="rounded-xl bg-emerald-800 p-3" disabled={!connected || busy || sent===proposal}
        onclick={()=>{review=proposal;error='';confirm.showModal();}}>{sent===proposal?'Ответ отправлен':'Проверить ответ'}</button>
    {/if}
  {/if}
</section>
<dialog bind:this={confirm} oncancel={e=>{if(busy)e.preventDefault();}} aria-label="Подтвердите ответ" class="m-auto w-[min(94vw,480px)] rounded-2xl bg-neutral-900 p-5 text-white backdrop:bg-black/70">
  <strong>Ответ в этот чат</strong>
  <pre dir="auto" class="my-4 max-h-[45dvh] overflow-auto whitespace-pre-wrap break-words rounded-xl bg-neutral-800 p-3">{review}</pre>
  {#if error}<p role="alert">{error}</p>{/if}
  <div class="flex flex-wrap justify-end gap-3">
    {#if !busy}<button onclick={()=>confirm.close()}>Отмена</button>{/if}
    <button class="rounded-xl bg-emerald-700 p-3" disabled={busy || !connected} onclick={submit}>{busy ? 'Жду подтверждения…' : 'Отправить в чат'}</button>
  </div>
</dialog>
<style>
  .expanded{position:fixed;inset:0;z-index:90;padding: max(16px,env(safe-area-inset-top)) 12px max(16px,env(safe-area-inset-bottom))}
  .expanded iframe{flex:1;min-height:0}
</style>
