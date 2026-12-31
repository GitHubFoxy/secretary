<script>
  import {onMount} from 'svelte';
  let {card,request,close,onclarify}=$props();
  let busy=$state(false), result=$state(''), error=$state('');
  const deleting=card.token && !card.value;
  const action=deleting?'Забыть':card.old?'Обновить':'Запомнить';
  onMount(()=>{
    const timer=setTimeout(close,120000);
    return ()=>clearTimeout(timer);
  });
  async function decide(confirm) {
    if(busy || result) return;
    busy=true;
    error='';
    try {
      const answer=await request({type:'memoryDecision',token:card.token,confirm});
      result=answer.message;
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
  {#if result}
    <p role="status">{result}</p>
  {:else if card.token}
    {#if card.key!==card.value}<b>{card.key}</b>{/if}
    {#if card.old}
      <p class="text-neutral-300">{deleting?'Удалить':'Было'} — {card.old}</p>
      <p class="text-xs text-amber-200">Контекст начнётся заново. Обученные процедуры станут недоступны. История чата останется.</p>
    {/if}
    {#if card.value}<p>{card.value}</p>{/if}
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
