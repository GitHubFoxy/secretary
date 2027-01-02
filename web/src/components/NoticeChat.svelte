<script>
  import {getContext} from 'svelte';
  import {noticeChatId} from '../notice-chat.js';

  let {text, onselect} = $props();
  const lookup = getContext('noticeChat');
  const id = $derived(noticeChatId(text));
  const chat = $derived(id && lookup?.(id));

  function open() {
    if (id && lookup?.(id)) onselect(id);
  }
</script>

{#if chat && onselect}
  <button type="button" class="mt-2 flex min-h-11 w-full items-center gap-2 rounded-xl bg-neutral-800 px-3 text-left text-sm text-teal-300 hover:bg-neutral-700" onclick={open}>
    <span class="shrink-0">Открыть чат №{id}</span>
    <span class="min-w-0 flex-1 truncate text-neutral-300">{chat.name}</span>
    <span aria-hidden="true">→</span>
  </button>
{/if}
