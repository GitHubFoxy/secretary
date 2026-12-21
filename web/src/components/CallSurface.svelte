<script>
  import { flushSync } from 'svelte';
  import { callGesture } from './callGesture.js';

  let { view, onview, onclose, onprofile, openedAt, face, controls, details, camera } = $props();
  let full = $derived(view === 'full');
  let ball = $derived(view === 'ball');
  let title = $derived(full ? 'Secretary · Вернуться к панели' : 'Secretary · Раскрыть в приложении');
  let viewport, surface, progress = $state(null), footerHeight = $state(90), clearance = $state(92);
  let seconds = $state(0);
  const pad = n => String(n).padStart(2, '0');

  $effect(() => {
    const start = openedAt;
    let timer;
    function tick() {
      const elapsed = Math.max(0, performance.now() - start);
      seconds = Math.floor(elapsed / 1000);
      timer = setTimeout(tick, 1000 - elapsed % 1000);
    }
    tick();
    return () => clearTimeout(timer);
  });

  $effect(() => {
    if (!ball) return;
    let frame;
    function position() {
      const form = document.getElementById('message')?.form;
      clearance = form ? Math.max(92, viewport.getBoundingClientRect().bottom - form.getBoundingClientRect().top + 8) : 92;
      frame = requestAnimationFrame(position);
    }
    position();
    return () => cancelAnimationFrame(frame);
  });

  function gestures(node) {
    let drag, suppress;
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };

    function cancel() {
      drag = null;
      suppress = true;
      progress = null;
    }

    node.addEventListener('pointerdown', event => {
      if (!event.isPrimary || drag) return cancel();
      if (event.button !== 0) return;
      suppress = false;
      const target = event.target.closest('button') ?? event.target;
      const travel = view === 'panel' && surface.contains(target) ? surface.offsetTop : 0;
      drag = callGesture(event, travel);
      target.setPointerCapture(event.pointerId);
    }, options);

    function follow(event) {
      const result = drag?.follow(event);
      if (!result?.moved) return;
      suppress = true;
      if (view === 'panel' && (result.progress || progress !== null)) progress = result.progress;
      return result;
    }

    node.addEventListener('pointermove', follow, options);
    node.addEventListener('pointerup', event => {
      if (drag?.pointerId !== event.pointerId) return;
      const result = follow(event);
      drag = null;
      if (progress === null) return;
      // Фиксируем конечную позицию даже при свайпе за один кадр.
      flushSync();
      surface.getBoundingClientRect();
      progress = null;
      if (result.expand) onview('full');
    }, options);
    for (const type of ['pointercancel', 'lostpointercapture']) {
      node.addEventListener(type, event => {
        if (drag?.pointerId === event.pointerId) cancel();
      }, options);
    }
    node.addEventListener('click', event => {
      if (suppress && event.detail) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, options);
    return { destroy: () => controller.abort() };
  }
</script>

<section bind:this={viewport} aria-label="Звонок" class={view} class:dragging={progress !== null} use:gestures
  style:--p={progress ?? Number(full)} style:--footer="{footerHeight}px" style:--clearance="{clearance}px">
  <button class="shade" aria-label="Завершить звонок касанием фона" inert={view !== 'panel'} onclick={() => onclose()}></button>
  <div class="hint" aria-hidden="true">
    <strong>Смахните вверх, чтобы раскрыть</strong>
    Тап по фону завершит звонок
  </div>
  <div class="surface" bind:this={surface}>
    <header inert={ball}>
      <button class="menu" inert={!full} aria-label="Открыть профиль" onclick={() => onprofile()}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg>
      </button>
      <button class="name" {title} aria-label={title} onclick={() => onview(full ? 'panel' : 'full')}>
        Secretary
        <time>{pad(Math.floor(seconds / 60))}:{pad(seconds % 60)}</time>
      </button>
      <button aria-label="Свернуть в шар · демо" title="Шар · демо" onclick={() => onview('ball')}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3"/></svg>
      </button>
    </header>
    <button class="face" inert={!ball} aria-label="Открыть панель Secretary" onclick={() => onview('panel')}>
      {@render face()}
    </button>
    <div class="camera" inert={ball}>{@render camera()}</div>
    <div class="footer" inert={ball} bind:offsetHeight={footerHeight}>
      <div class="details">{@render details()}</div>
      {@render controls()}
    </div>
    <button class="exit" inert={!full} onclick={() => onclose()}>Выйти из звонка</button>
  </div>
</section>

<style>
  section {
    position: fixed;
    inset: 0 0 var(--voice-preview-bottom, 0px);
    z-index: 50;
    pointer-events: none;
    color: #faf8f3;
    user-select: none;
    --t: max(12px, env(safe-area-inset-top));
    --b: max(12px, env(safe-area-inset-bottom));
    --height: min(100% - var(--b), max(276px, 215px + var(--footer)));
    --motion: 580ms cubic-bezier(.33,0,.12,1);
    --size: min(80vw, 332px, 46dvh);
  }
  button { background: transparent; padding: 0; border: 0; color: inherit; cursor: pointer; min-width: 44px; min-height: 44px; }
  button:focus-visible { outline: 2px solid #ffc766; outline-offset: -2px; }
  svg { width: 22px; height: 22px; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; }
  .shade { position: absolute; inset: 0; background: #100b0855; backdrop-filter: blur(2px); opacity: 0; transition: opacity var(--motion); }
  .panel .shade { pointer-events: auto; opacity: 1; touch-action: none; }
  .hint {
    position: absolute; width: 100%; text-align: center; bottom: calc(var(--b) + var(--height) + 17px);
    font-size: 12px; line-height: 1.55; text-shadow: 0 1px 5px #000; opacity: 0; transition: opacity .2s;
  }
  strong { display: block; font-size: 14px; font-weight: 600; }
  .surface {
    position: absolute; overflow: hidden; pointer-events: auto; touch-action: none;
    inset-inline: calc(10px * (1 - var(--p)));
    top: calc((100% - var(--b) - var(--height)) * (1 - var(--p)));
    bottom: calc(var(--b) * (1 - var(--p)));
    border-radius: calc(34px * (1 - var(--p)));
    background: radial-gradient(ellipse at 50% 40%, #28221b, #121211 74%);
    box-shadow: 0 12px 45px #0005, inset 0 0 0 1px #ffffff18;
    transition: all var(--motion);
  }
  .surface::before {
    content: ''; position: absolute; top: 7px; left: calc(50% - 19px); width: 38px; height: 4px;
    background: #ffffff45; border-radius: 4px; opacity: 0; transition: opacity .2s;
  }
  .panel .hint, .panel .surface::before { opacity: calc(1 - var(--p) * 6); }
  .full .surface { box-shadow: none; }
  .ball .surface {
    left: calc(100% - 78px); right: 12px;
    bottom: min(var(--clearance), 100% - 66px); top: max(0px, 100% - var(--clearance) - 66px);
    border-radius: 50%; box-shadow: 0 6px 21px #29140155;
  }
  header, .face, .footer, .camera, .exit { position: absolute; transition: all var(--motion); }
  header { inset: 10px 10px auto; display: flex; align-items: center; gap: 6px; height: 44px; z-index: 2; }
  .full header { inset: var(--t) 14px auto; }
  header button { display: grid; place-items: center; border-radius: 50%; }
  .menu { position: absolute; left: 0; opacity: 0; transition: opacity .2s; }
  .name {
    flex: 1; justify-items: start; align-content: center; font-size: 16px; line-height: 1.2;
    letter-spacing: -.4px; border-radius: 12px; margin-left: calc(7px + 41px * var(--p));
    transition: margin-left var(--motion);
  }
  time { font: 12px monospace; letter-spacing: 1px; margin-top: 3px; color: #e3c18e; }
  .face {
    left: 50%; top: calc(126px + (44% - 126px) * var(--p)); transform: translate(-50%, -50%);
    --diameter: calc(142px + (var(--size) - 142px) * var(--p));
    width: var(--diameter); height: var(--diameter); border-radius: 50%;
  }
  [inert] { pointer-events: none; }
  .ball .face { --diameter: 66px; top: 50%; }
  .camera { top: 64px; right: 14px; width: 72px; }
  .full .camera { top: calc(var(--t) + 52px); right: 20px; width: min(13dvh, 90px); }
  section:has(.camera > :global(*)) { --size: min(65vw, 260px, 34dvh); }
  .footer {
    inset-inline: 6px; bottom: calc(15px + (51px + var(--b)) * var(--p));
    display: flex; flex-direction: column; align-items: center; gap: 6px;
  }
  .details { text-align: center; font-size: 14px; color: #b9b5ad; overflow-wrap: anywhere; max-width: 100%; }
  .exit { left: 50%; transform: translateX(-50%); bottom: 0; opacity: 0; white-space: nowrap; color: #b9b5ad; font-size: 14px; }
  .full .exit { bottom: var(--b); opacity: 1; }
  .full .menu { opacity: 1; transition-delay: .28s; }
  .ball :is(header, .footer, .camera) { opacity: 0; visibility: hidden; transition-duration: .13s; }
  .dragging :is(.surface, .face, .footer, .name, .hint), .dragging .surface::before { transition: none; }
  @media (max-height: 650px) {
    section { --size: 40dvh; }
    .full .face { top: 40%; }
  }
  @media (prefers-reduced-motion: reduce) {
    section { --motion: 0s; }
    .full .menu { transition-delay: 0s; }
  }
</style>
