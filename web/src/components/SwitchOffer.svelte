<script>
  import { onMount } from 'svelte';
  import { localTime } from '../retry.js';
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
  const canContinue = $derived(offer.state === 'ask' && offer.canContinue && offer.candidate?.available);
  onMount(() => {
    const timer = setInterval(() => now = Date.now(), 1000);
    return () => clearInterval(timer);
  });

  async function decide(decision) {
    if (disabled(decision) || (decision !== 'cancel' && Date.now() >= offer.expiresAt)) return;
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
      <div>{agent.name || 'Сессия'} · #{agent.id}<small>{expired && offer.state !== 'switching' ? 'Срок ожидания истёк' : statuses[offer.state]}</small></div>
      <button class="icon-btn shrink-0" aria-label="Настройки смены модели" onclick={() => onsettings(agent.id)}><Icon name="more" /></button>
    </div>
    <div class="p-3.5">
      {#if offer.state === 'switching'}
        <p>Переключаюсь{offer.candidate ? ' на ' + offer.candidate.label : ''}.</p>
      {:else if expired || offer.state === 'blocked'}
        <p>Автоматический запуск остановлен. Проверьте поручение.</p>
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
          <button class="btn-ghost disabled:opacity-50" disabled={disabled('wait')} onclick={() => decide('wait')}>Ждать</button>
        </div>
      {/if}
      {#if offer.state !== 'switching'}
        {#if !expired && offer.state !== 'blocked'}
          <small class="mt-2">Ожидание до {localTime(offer.expiresAt)}.
            {#if offer.retryAt > now && localTime(offer.retryAt)}
              Основная модель — не раньше {localTime(offer.retryAt)}.
            {/if}
          </small>
        {/if}
        <button class="mt-2 min-h-10 cursor-pointer text-amber-200 disabled:opacity-40" disabled={disabled('cancel')} onclick={() => decide('cancel')}>Отменить поручение</button>
      {/if}
      {#if lock && !lock.pending}
        <small role="status">Ответ не получен. Пока предложение не изменилось, можно повторить только свой выбор.</small>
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
