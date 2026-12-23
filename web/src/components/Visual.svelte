<script module>
  const running = new Map();
</script>
<script>
  import {getContext,onMount} from 'svelte';
  import Icon from './Icon.svelte';
  import {paint} from '../visual.js';
  let {message, sessionId, connected} = $props();
  const send = getContext('visualAnswer');
  let frame, confirm, restart, discard;
  let full = $state(false);
  let dirty = $state(false), paused = $state(false);
  let proposal = $state(''), review = $state(''), sent = $state(''), error = $state('');
  let busy = $state(false), expanded = $state(false), failed = $state(false), height = $state(180);
  const shell = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"><style>
    :root{color-scheme:dark;--text:#e5e5e5;--muted:#a3a3a3;--control:#262626;--accent:#34d399}
    *{box-sizing:border-box;max-width:100%}
    body{display:flow-root;overflow-wrap:anywhere;-webkit-font-smoothing:antialiased}
    html,body,body > :is(main,section,article,div):nth-child(1 of :not(style)):nth-last-child(1 of :not(style)){
      margin:0!important;padding:0!important;border:0!important;border-radius:0!important;
      background:transparent!important;box-shadow:none!important;color:var(--text)!important;
      font:15px/1.55 ui-sans-serif,system-ui,sans-serif!important
    }
    :where(h1,h2,h3,h4,p){margin:0 0 .65em}
    :where(h1,h2,h3,h4){font-size:1.125rem;line-height:1.35}
    :where(small,footer){color:var(--muted);font-size:13px}
    :where(button,input,textarea,select){font:inherit;color:inherit;accent-color:var(--accent)}
    :where(button,select,textarea,input:not([type=range],[type=checkbox],[type=color])){
      background:var(--control);border:1px solid #404040;border-radius:10px;padding:7px 12px;min-height:40px
    }
    :where(button){cursor:pointer}
    :where(button:hover){background:#333}
    :where(input[type=range]){width:100%;margin-inline:0}
    :where(:focus-visible){outline:2px solid var(--accent);outline-offset:-2px}
    :where(:first-child){margin-top:0}
    :where(:last-child){margin-bottom:0}
  </style><body></body>`;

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
      resize = new ResizeObserver(()=>height=Math.min(640,doc.body.offsetHeight+1));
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
<section data-dirty={dirty || undefined} aria-label={message.title} class="visual flex flex-col gap-2" class:expanded>
  <button class="toggle grid size-11 shrink-0 cursor-pointer place-items-center rounded-xl text-neutral-400 hover:bg-neutral-800 hover:text-white focus-visible:outline-white"
    aria-label={expanded?'Свернуть':'Развернуть'} title={expanded?'Свернуть':'Развернуть'}
    aria-expanded={expanded} onclick={()=>expanded=!expanded}>
    <Icon name={expanded?'close':'expand'} class="size-4" />
  </button>
  {#if failed}
    <p role="alert">Визуализация остановлена. Ошибка кода или превышен лимит.</p>
  {:else}
    {#if full}<p>Завершите или сбросьте ввод в одной из открытых визуализаций.</p>{/if}
    {#if paused}<button class="p-3" onclick={()=>restart()}>Запустить заново</button>{/if}
    <iframe data-visual hidden={paused} bind:this={frame} title="Визуализация" sandbox="allow-same-origin" referrerpolicy="no-referrer"
      class="w-full border-0 bg-transparent" style:height={height+'px'}></iframe>
    {#if dirty || proposal}
      <div class="flex flex-wrap items-center gap-2">
        {#if dirty && !busy}
          <button class="min-h-10 text-sm text-neutral-400 hover:text-white" onclick={()=>{if(window.confirm('Сбросить ввод в этой визуализации?')) discard();}}>Сбросить</button>
        {/if}
        {#if proposal && !paused}
          <button class="ml-auto min-h-10 rounded-xl bg-neutral-800 px-3 text-sm hover:bg-neutral-700" disabled={!connected || busy || sent===proposal}
            onclick={()=>{review=proposal;error='';confirm.showModal();}}>{sent===proposal?'Ответ отправлен':'Проверить ответ'}</button>
        {/if}
      </div>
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
  .visual:not(.expanded){position:relative;width:85%;padding-inline:4px}
  .visual:not(.expanded) .toggle{position:absolute;left:100%;top:0}
  .expanded .toggle{align-self:flex-end}
  .expanded{position:fixed;background:var(--color-neutral-950,#0a0a0a);inset:0;z-index:90;padding: max(16px,env(safe-area-inset-top)) 12px max(16px,env(safe-area-inset-bottom))}
  .expanded iframe{flex:1;min-height:0}
</style>
