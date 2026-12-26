<script>
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';

  let { agent, lock, connected, onsettings, ondecision } = $props();
  const offer = $derived(agent.switchOffer);
  const statuses = {ask:'Ждёт выбора модели', waiting:'В очереди', switching:'Меняет модель', blocked:'Смена модели недоступна'};
  let now = $state(Date.now());
  function disabled(decision) {
    return !connected || lock?.pending || (lock && lock.decision !== decision);
  }
  let error = $state('');
  const expired = $derived(offer.expiresAt <= now);
  const remaining = $derived(offer.retryAt - now);
  const duration = $derived(remaining >= 3600000 ? Math.ceil(remaining / 3600000) + ' ч' : Math.ceil(remaining / 60000) + ' мин');
  const canContinue = $derived(offer.state === 'ask' && offer.canContinue && offer.candidate?.available);
  onMount(() => {
    const timer = setInterval(() => now = Date.now(), 1000);
    return () => clearInterval(timer);
  });

  async function decide(decision) {
    if (disabled(decision) || Date.now() >= offer.expiresAt) return;
    error = '';
    try {
      await ondecision(agent.id, offer, decision);
    } catch (err) {
      error = err.message;
    }
  }
</script>

<section class="-mx-0.5 text-neutral-300" aria-label="Смена модели для агента #{agent.id}">
  {#if offer.reason}<p class="mb-[18px] text-[15px]">{offer.reason}</p>{/if}
  <div class="max-w-[490px] rounded-[15px] border border-neutral-800 bg-[#111]">
    <div class="flex items-center justify-between gap-2 border-b border-neutral-800 p-[13px]">
      <div>{agent.name || 'Сессия'} · #{agent.id}<small>{expired ? 'Время выбора истекло' : statuses[offer.state]}</small></div>
      <button class="icon-btn shrink-0" aria-label="Настройки смены модели" onclick={() => onsettings(agent.id)}><Icon name="more" /></button>
    </div>
    <div class="p-3.5">
      {#if expired}
        <p>Проверьте, актуально ли поручение.</p>
      {:else if offer.state === 'switching'}
        <p>Переключаюсь{offer.candidate ? ' на ' + offer.candidate.label : ''}.</p>
      {:else if offer.state === 'waiting'}
        <p>Жду подтверждения доступности модели.</p>
        <small class="mt-2">Поручение сохранено. Повторно отправлять его не нужно.</small>
      {:else}
        {#if canContinue}
          <p>Продолжить через {offer.candidate.label}?</p>
          <small class="mt-2">Только для этого поручения · {offer.candidate.subscription}. {offer.candidate.label} получит до 100 000 символов истории. Со следующей задачи вернётся основная модель. Без доплат.{offer.reserve != null ? ' Резерв ' + offer.reserve + '%.' : ''}</small>
        {:else}
          <p>{offer.candidate?.reason || 'Нет доступной замены по подписке.'}</p>
        {/if}
        <div class="mt-3.5 flex flex-wrap">
          {#if canContinue}<button class="btn" disabled={disabled('continue')} onclick={() => decide('continue')}>Продолжить</button>{/if}
          <button class="btn-ghost disabled:opacity-50" disabled={disabled('wait')} onclick={() => decide('wait')}>Ждать{remaining > 0 ? ' ' + duration : ''}</button>
        </div>
      {/if}
      {#if lock && !lock.pending}
        <small role="status">Ответ не получен. До синхронизации можно повторить только свой выбор.</small>
      {/if}
      {#if error}<p role="alert" class="mt-2 text-red-400">{error}</p>{/if}
    </div>
  </div>
  <button class="mt-[18px] cursor-pointer text-neutral-400 underline" onclick={() => onsettings(agent.id)}>Настроить смену модели</button>
</section>

<style>
  section { font-size:14px; line-height:1.5; overflow-wrap:anywhere }
  small { display:block; font-size:12px; color:#a3a3a3 }
</style>
