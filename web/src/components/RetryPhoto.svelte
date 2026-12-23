<script>
  import { getContext } from 'svelte';
  import { deliveryError } from '../delivery.js';

  let {sessionId, message, connected} = $props();
  const retry = getContext('retryCancelledPhoto');
  let retrying = $state(false);
  let retried = $state(false);
  let retryError = $state('');

  async function resendPhoto() {
    if (!connected || retrying || retried || retry.sent(sessionId, message)) return;
    retrying = true;
    retryError = '';
    try {
      retried = await retry.send(sessionId, message);
    } catch (error) {
      retryError = deliveryError(error);
    } finally {
      retrying = false;
    }
  }
</script>

{#if retry}
  {#if retried || retry.sent(sessionId, message)}
    <span role="status" class="flex min-h-11 items-center text-xs text-neutral-400">Host принял повторную отправку</span>
  {:else}
    <button type="button" class="btn-ghost min-h-11 text-sm text-violet-300" disabled={!connected || retrying} onmousedown={event => { if (document.activeElement?.id === 'message') event.preventDefault(); }}
      onclick={resendPhoto}>
      {retrying ? 'Отправка…' : 'Отправить повторно'}
    </button>
    {#if retryError}<span role="alert" class="text-xs text-red-400">{retryError}</span>{/if}
  {/if}
{/if}
