<script>
  import OwnerMemory from './OwnerMemory.svelte';
  import { nativeOnly } from '../call-route.js';

  let {card,request,close,onopen,onclarify,calling=false}=$props();
  let memory;
  export function decideText(token, confirm) {
    return memory?.decideText(token, confirm);
  }
  let error=$state('');
  const blocked = $derived(card.destination==='chat' && (calling || card.callId)
    ? 'Модель основного чата можно сменить после звонка.'
    : card.destination==='calls' && nativeOnly ? 'В этой версии режим звонка задан заранее.' : '');
</script>

{#if card.type === 'ownerShortcut'}
  <section aria-label="Быстрый доступ" class="flex items-center gap-2 rounded-xl border border-neutral-700 bg-neutral-900 p-2 text-sm text-neutral-100">
    {#if blocked}
      <p class="flex-1">{blocked}</p>
    {:else}
      <button class="min-h-11 flex-1 rounded-lg bg-neutral-100 px-3 font-medium text-neutral-950" onclick={()=>error=onopen(card)}>{card.label}</button>
    {/if}
    <button class="min-h-11 px-2" onclick={close}>Закрыть</button>
  </section>
  {#if error}<p role="status">{error}</p>{/if}
{:else}
  <OwnerMemory bind:this={memory} {card} {request} {close} {onclarify}/>
{/if}
