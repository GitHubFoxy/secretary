<script>
  import { onMount } from 'svelte';
  import Icon from './Icon.svelte';

  let { src, alt, onclose, actions, context, begin, cancel, end } = $props();
  let dialog, photo = $state(), stage;
  let scale = $state(1), x = $state(0), y = $state(0), failed = $state(false);
  const pointers = new Map();
  onMount(() => dialog.showModal());

  function clamp(value, limit) {
    return Math.max(-limit, Math.min(value, limit));
  }
  function zoom(next, dx = 0, dy = 0, cx = 0, cy = 0) {
    if (!photo) return;
    next = Math.max(1, Math.min(6, next));
    const ratio = next / scale;
    x = clamp(cx + (x - cx) * ratio + dx, Math.max(0, (photo.offsetWidth * next - stage.clientWidth) / 2));
    y = clamp(cy + (y - cy) * ratio + dy, Math.max(0, (photo.offsetHeight * next - stage.clientHeight) / 2));
    scale = next;
  }
  function gesture() {
    const [a, b = a] = pointers.values();
    return {x:(a.clientX + b.clientX) / 2, y:(a.clientY + b.clientY) / 2,
      distance:Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)};
  }
  let backgroundTap;
  function start(event) {
    backgroundTap = event.target === stage && !pointers.size && event.button === 0 && scale === 1 ? event : null;
    if (!failed) {
      stage.setPointerCapture(event.pointerId);
      pointers.set(event.pointerId, event);
    }
  }
  function moved(event) {
    return Math.hypot(event.clientX - backgroundTap.clientX, event.clientY - backgroundTap.clientY) > 7;
  }
  function finish(event) {
    pointers.delete(event.pointerId);
    if (backgroundTap?.pointerId === event.pointerId && !moved(event) && scale === 1 &&
        document.elementFromPoint(event.clientX, event.clientY) === stage) dialog.close();
    backgroundTap = null;
  }
  function move(event) {
    if (backgroundTap && moved(event)) backgroundTap = null;
    if (!pointers.has(event.pointerId)) return;
    const before = gesture();
    pointers.set(event.pointerId, event);
    const after = gesture(), rect = stage.getBoundingClientRect();
    zoom(before.distance ? scale * after.distance / before.distance : scale,
      after.x - before.x, after.y - before.y,
      before.x - rect.left - rect.width / 2, before.y - rect.top - rect.height / 2);
  }
</script>

<svelte:window onresize={() => zoom(scale)} />
<dialog bind:this={dialog} aria-label={actions ? "Просмотр изображения" : alt} {onclose}
  class="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none overflow-hidden bg-neutral-950 p-0 text-white open:flex open:flex-col">
  <header class="flex items-center gap-2 px-3 pt-[env(safe-area-inset-top)]">
    <span class="flex-1 truncate text-sm">{alt}</span>
    {@render actions?.()}
    <button type="button" aria-label="Закрыть" onclick={() => dialog.close()}><Icon name="close" /></button>
  </header>
  <div bind:this={stage} role="presentation" oncontextmenu={context} ontouchstart={begin} ontouchmove={cancel} ontouchend={end} ontouchcancel={cancel} class="flex min-h-0 flex-1 touch-none select-none items-center justify-center overflow-hidden"
    onpointerdown={start} onpointerup={finish} onpointermove={move}
    onpointercancel={() => backgroundTap = null}
    onlostpointercapture={e => pointers.delete(e.pointerId)}
    ondblclick={() => zoom(scale === 1 ? 2 : 1)}
    onwheel={e => { e.preventDefault(); zoom(scale * Math.exp(-e.deltaY / 500)); }}>
    {#if failed}
      <div role="alert" class="text-center">Не удалось открыть изображение
        <button type="button" class="mx-auto mt-3 px-4" onclick={() => failed = false}>Повторить</button>
      </div>
    {:else}
      <img bind:this={photo} {src} {alt} draggable="false" onerror={() => failed = true}
        class="max-h-full max-w-full" style:transform={'translate(' + x + 'px,' + y + 'px) scale(' + scale + ')'} />
    {/if}
  </div>
  <footer class="flex justify-center gap-2 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
    <button type="button" disabled={failed || scale === 1} aria-label="Уменьшить" onclick={() => zoom(scale / 1.5)}>−</button>
    <button type="button" aria-label="Сбросить масштаб" class="w-20 text-sm" onclick={() => zoom(1)}>{Math.round(scale * 100)}%</button>
    <button type="button" disabled={failed || scale === 6} aria-label="Увеличить" onclick={() => zoom(scale * 1.5)}>+</button>
  </footer>
</dialog>

<style>
  button { display:grid; place-items:center; min-width:48px; height:48px; border-radius:1rem; background:#262626; }
  button:disabled { opacity:.4; }
  footer button:not(.text-sm) { font-size:1.5rem; }
</style>
