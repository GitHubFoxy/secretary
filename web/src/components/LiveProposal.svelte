<script>
  import VoiceChatAction from './VoiceChatAction.svelte';

  let draft = $state(null);
  let { proposal, ondecide } = $props();
  const review = $derived(proposal.review);
  function reject() {
    ondecide(proposal, {action:'reject', task:0, text:''});
  }
</script>

{#if draft}
  <VoiceChatAction dictationOnly action={draft} sessions={proposal.threads.map(t => ({...t,node_id:t.node}))}
    oncancel={reject} onsend={(target,text) => ondecide(proposal,{...review.decision,thread:target.id,text})} />
{:else}
<section aria-label="Запрос согласия">
  <div class="heading">
    <h2 aria-live="polite">{review.title}</h2>
    {#if proposal.action === 'secretary' && proposal.thread === undefined}
      <button onclick={() => draft = {call:{id:review.decision.thread},text:review.decision.text}}>Чат и текст</button>
    {/if}
  </div>
  <div class="summary">
    {#each review.rows as [label, value]}
      <p>{#if label}<span>{label} ·</span>{/if}<bdi>{value}</bdi></p>
    {/each}
    <small>{proposal.action === 'speak' ? 'Голосовой сервис получит показанный текст. Ответ сохранён в чате.' :
      proposal.action === 'handoff' ? 'Secretary сможет выполнять действия в фоне. Для озвучки ответа спрошу отдельно.' :
      review.confirm === 'Посмотреть' ? 'Сначала покажу данные. Для передачи спрошу отдельно.' :
      proposal.preview ? 'Передать эти данные голосовому сервису?' : 'Голосовой сервис получит статус действия.'}</small>
  </div>
  <div class="buttons">
    <button onclick={reject}>Отклонить</button>
    <button onclick={() => ondecide(proposal, review.decision)}>{review.confirm ?? 'Разрешить'}</button>
  </div>
</section>
{/if}

<style>
  section {width:min(86vw,350px);padding:11px 12px;border:1px solid #ffdc9338;border-radius:20px;background:#282420;text-align:left;color:#fff;font-size:14px}
  h2 {color:#ffdc93;font-weight:600}
  .summary {max-height:clamp(74px,18dvh,160px);overflow:auto;touch-action:pan-y;user-select:text;overscroll-behavior:contain}
  p {white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.35;margin-top:4px}
  span {margin-right:.3em}
  span, small {color:#c7c1bc}
  small {display:block;margin-top:6px;line-height:1.35;font-size:12px}
  .buttons {display:flex;gap:8px;margin-top:10px}
  .heading {display:flex;align-items:center;justify-content:space-between}
  .heading button {min-height:44px;text-decoration:underline;text-underline-offset:3px}
  .buttons button {flex:1;background:#ffffff12;border-radius:14px;min-height:44px;font-weight:500;cursor:pointer}
  .buttons button:last-child {color:#241e14;background:#ffdc93}
</style>
