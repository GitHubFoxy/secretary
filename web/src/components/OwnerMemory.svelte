<script>
  import {onMount} from 'svelte';
  let {card,request,close,onclarify}=$props();
  let busy=$state(false), result=$state(''), error=$state('');
  let proposal = $state();
  const deleting = $derived(card.token && !card.value);
  const action = $derived(deleting ? 'Забыть' : card.old ? 'Обновить' : 'Запомнить');

  // Observe the proposed value itself: a long previous value can push it below the scroll area.
  let shown = false;
  $effect(() => {
    const node = proposal;
    if (!node || card.callId || !window.IntersectionObserver) return;
    const observer = new IntersectionObserver(entries => {
      shown = entries.at(-1).intersectionRatio >= 0.99;
    }, {threshold:0.99});
    observer.observe(node);
    return () => { shown = false; observer.disconnect(); };
  });

  export function decideText(token, confirm) {
    const node = proposal;
    if (!token || token !== card.token || card.type !== 'ownerMemory' || card.callId ||
        (confirm && deleting) || busy || result || !shown || !node?.isConnected ||
        document.visibilityState !== 'visible' || !document.hasFocus() ||
        document.querySelector('dialog[open], [aria-modal="true"]') ||
        node.checkVisibility?.({opacityProperty:true, visibilityProperty:true}) === false) return;
    const rect = node.getBoundingClientRect();
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop ?? 0;
    if (!rect.width || !rect.height || rect.top < top || rect.bottom > top + (viewport?.height ?? innerHeight)) return;
    const x = rect.left + rect.width / 2;
    if (![rect.top + 1, rect.bottom - 1].every(y => node.contains(document.elementFromPoint(x, y)))) return;
    return decide(confirm);
  }
  onMount(()=>{
    const timer=setTimeout(close,card.until ? Math.max(0,card.until-Date.now()) : 120000);
    return ()=>clearTimeout(timer);
  });
  async function decide(confirm) {
    if(busy || result) return;
    busy=true;
    error='';
    try {
      const answer=await request({type:'memoryDecision',token:card.token,confirm});
      result=answer.message;
      return true;
    } catch(e) {
      error=e.disconnected ? 'Нет ответа. Проверьте записи командой «Покажи память».' : e.message.replace(/^Error: /,'');
    } finally {busy=false;}
  }
</script>

<section aria-label="Личная память" class="mx-auto my-1 grid max-h-[42dvh] w-[min(88vw,34rem)] shrink-0 gap-2 overflow-auto rounded-2xl border border-white/10 bg-neutral-900 p-3 text-left text-sm text-neutral-100 shadow-lg [overflow-wrap:anywhere]">
  <header class="flex items-center justify-between gap-2">
    <strong class="text-emerald-300">Личная память</strong>
    {#if !card.token || result || error}<button class="btn-ghost" onclick={close}>Закрыть</button>{/if}
  </header>
  {#if card.source}<p class="text-xs text-neutral-300">{card.source}</p>{/if}
  {#if result}
    <p role="status">{result}</p>
  {:else if card.token}
    {#if deleting}
      <b bind:this={proposal}>{card.key}</b>
    {:else if card.key!==card.value}
      <b>{card.key}</b>
    {/if}
    {#if card.old}
      <p class="text-neutral-300">{deleting?'Удалить':'Было'} — {card.old}</p>
      <p class="text-xs text-amber-200">Контекст начнётся заново. Обученные процедуры станут недоступны. История чата останется.</p>
    {/if}
    {#if card.value}
      <p bind:this={proposal}>{card.value}</p>
      {#if !card.callId}<p class="text-xs text-neutral-300">Можно ответить „Да, сохрани в память“</p>{/if}
    {/if}
    {#if error}<p role="alert" class="text-amber-200">{error}</p>{/if}
    <div class="flex justify-end gap-2">
      <button class="btn-ghost min-h-11" disabled={busy} onclick={()=>decide(false)}>Отмена</button>
      <button class="btn min-h-11" disabled={busy} onclick={()=>decide(true)}>{busy?'Проверяю…':action}</button>
    </div>
  {:else}
    <p role="status">{card.message}</p>
    {#if card.clarify && onclarify}
      <p class="text-neutral-300">Откройте меню нужной реплики в чате и выберите «В память…» или напишите один факт или запрет.</p>
      <div class="flex flex-wrap justify-end gap-2">
        <button class="btn-ghost min-h-11" onclick={close}>Выбрать в чате</button>
        <button class="btn min-h-11" onclick={() => onclarify(card.proposedFact ?? '')}>Уточнить текст</button>
      </div>
    {/if}
    {#each card.rows ?? [] as row}
      <div class="border-t border-neutral-700 pt-2">
        {#if row.key!==row.value}<strong>{row.key}</strong>{/if}
        <p>{row.value}</p>
      </div>
    {/each}
    {#if card.rows?.length}<p class="text-xs text-neutral-400">«Поправь в памяти цвет на синий» · «Забудь цвет»</p>{/if}
  {/if}
</section>
