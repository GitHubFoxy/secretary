<script>
  let { online } = $props();
</script>

<p class="w-full text-sm text-amber-300">
  {#if online}
    Машина подключена, но доступных CLI нет. Установите Claude Code или другой поддерживаемый CLI,
    проверьте, что команда доступна в PATH, и перезапустите <code>bun server/node-agent.ts run</code>.
  {:else}
    Чтобы получить список агентов, запустите <code>bun server/node-agent.ts run</code> на этой машине.
  {/if}
</p>
