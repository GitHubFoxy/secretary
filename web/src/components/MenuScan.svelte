<script>
  import {onDestroy} from 'svelte';
  import {spicyPrices} from '../menu-prices.js';
  let {reader, scanning = $bindable(false)} = $props();
  let items = $state([]);
  let status = $state('');
  const offers = $derived(spicyPrices(items));
  const messages = {
    end:'Достигнут конец списка.',
    unchanged:'После прокрутки позиции не изменились.',
    partial:'Не удалось безопасно продолжить прокрутку. Список неполный.',
    unsupported:'Этот экран нельзя читать. Откройте только публичное меню без всплывающих окон.',
    unreadable:'Не нашёл читаемых названий с ценами. Откройте список блюд.',
    capture_denied:'Android запретил снимок окна. Чтение остановлено.',
    cancelled:'Чтение остановлено.',
    limit:'Достигнут предел чтения. Список неполный.',
    timeout:'Время чтения истекло.',
    ocr_error:'Не удалось распознать текст на телефоне.'
  };
  async function scan() {
    if (scanning) return;
    scanning = true;
    items = [];
    status = 'Откройте меню и нажмите «Читать меню» на телефоне.';
    try {
      const result = await reader.scanMenu();
      status = messages[result.reason] ?? 'Не удалось прочитать меню.';
      items = result.items;
    } catch (error) {
      status = error.message;
    } finally { scanning = false; }
  }
  onDestroy(() => {
    if (scanning) reader.cancelMenu().catch(() => {});
    scanning = false;
  });
</script>

<section class="space-y-3 rounded-2xl bg-neutral-900 p-4">
  <h2 class="font-medium">Цены Rostic’s</h2>
  <p>Откройте меню один раз. Телефон сам прокрутит список и прочитает цены. Снимки не сохраняются и не отправляются.</p>
  {#if scanning}
    <button class="min-h-12 w-full rounded-xl bg-red-900" onclick={() => reader.cancelMenu()}>Остановить чтение</button>
  {:else}
    <button class="min-h-12 w-full rounded-xl bg-teal-300 font-medium text-neutral-950" onclick={scan}>Прочитать меню с экрана</button>
  {/if}
  <p role="status">{status}</p>
  {#if items.length}
    <p class="text-xs text-neutral-400">Показаны только распознанные строки. Проверьте цены и состав в приложении.</p>
    {#if offers.length}
      <details class="rounded-xl bg-neutral-800 p-3">
        <summary class="cursor-pointer">Острое с сырным соусом от {offers[0].price} ₽</summary>
        <p class="my-2 text-xs text-neutral-300">Расчёт по названиям. Позиции с упоминанием наггетсов исключены.</p>
        {#each offers as offer}
          <p class="py-1">{offer.name}{offer.extra ? ' + соус за ' + offer.extra + ' ₽' : ''} — <b>{offer.price} ₽</b></p>
        {/each}
      </details>
    {/if}
    <ul class="divide-y divide-neutral-700">
      {#each items as item}
        <li class="flex justify-between gap-3 py-2"><span>{item.name}</span><strong class="whitespace-nowrap">{item.price} ₽</strong></li>
      {/each}
    </ul>
  {/if}
</section>
