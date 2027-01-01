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
      if (event.target.closest('select, summary, .full .details, .details section')) return;
      if (!event.isPrimary || drag) return cancel();
      if (event.button !== 0) return;
      suppress = false;
      const target = event.target.closest('button') ?? event.target;
      const travel = view === 'panel' ? Math.max(180, surface.offsetTop) : 0;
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
  <svg class="hint" aria-hidden="true" viewBox="0 0 24 24"><path d="M5 15l7-7 7 7"/></svg>
  <div class="surface" bind:this={surface}>
    <header inert={ball}>
      <button class="menu" inert={!full} aria-label="Открыть профиль" onclick={() => onprofile()}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg>
      </button>
      <button class="name" {title} aria-label={title} onclick={() => onview(full ? 'panel' : 'full')}>
        Secretary
        <time>{pad(Math.floor(seconds / 60))}:{pad(seconds % 60)}</time>
      </button>
      <button aria-label="Свернуть в шар" title="Свернуть в шар" onclick={() => onview('ball')}>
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
    <button type="button" class="exit" inert={!full} onclick={() => onclose()}>
      <svg aria-hidden="true" viewBox="0 0 24 24">
        <path d="M2 11.6C6.5 6.8 17.5 6.8 22 11.6c.6.7.7 1.5.3 2.2l-1.6 2.4c-.4.6-1.1.8-1.8.5l-3.1-1.4c-.6-.3-.9-.8-.9-1.4v-1.8a16 16 0 0 0-5.8 0v1.8c0 .6-.3 1.1-.9 1.4l-3.1 1.4c-.7.3-1.4.1-1.8-.5l-1.6-2.4c-.4-.7-.3-1.5.3-2.2Z"/>
      </svg>
      Завершить звонок
    </button>
  </div>
</section>

<style>
  section {
    position: fixed;
    inset: 0 0 var(--voice-preview-bottom, 0px);
    z-index: 50;
    pointer-events: none;
    color: #fafafa;
    user-select: none;
    --t: max(12px, env(safe-area-inset-top));
    --b: max(12px, env(safe-area-inset-bottom));
    --exit-bottom: calc(max(16px, (100dvh - 680px) / 2) + env(safe-area-inset-bottom, 0px));
    --exit-height: 52px;
    --height: min(100% - var(--b), max(276px, 215px + var(--footer)));
    --motion: 580ms cubic-bezier(.33,0,.12,1);
    --room: calc(100dvh - var(--t) - 48px - var(--footer) - var(--exit-height) - var(--exit-bottom) - 28px);
    --size: clamp(68px, min(58vw, var(--room) - 26px), 224px);
  }
  button { background: transparent; padding: 0; border: 0; color: inherit; cursor: pointer; min-width: 44px; min-height: 44px; }
  button:focus-visible { outline: 2px solid #fff; outline-offset: -2px; }
  svg { width: 22px; height: 22px; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; }
  .shade { position: absolute; inset: 0; background: #0008; backdrop-filter: grayscale(1) blur(2px); opacity: 0; transition: opacity var(--motion); }
  .panel .shade { pointer-events: auto; opacity: 1; touch-action: none; }
  .hint {
    position: absolute; left: calc(50% - 11px); bottom: calc(var(--b) + var(--height) + 6px);
    opacity: 0; color: #eee; transition: opacity .2s;
  }
  .surface {
    position: absolute; overflow: hidden; pointer-events: auto; touch-action: none;
    inset-inline: calc(10px * (1 - var(--p)));
    top: calc((100% - var(--b) - var(--height)) * (1 - var(--p)));
    bottom: calc(var(--b) * (1 - var(--p)));
    border-radius: calc(34px * (1 - var(--p)));
    background: radial-gradient(ellipse at 50% 30%, #2c2620, #181718 46%, #0e0e10 88%);
    box-shadow: 0 12px 45px #0005, inset 0 0 0 1px #ffffff18;
    transition: all var(--motion);
  }
  .surface::before {
    content: ''; position: absolute; top: 7px; left: calc(50% - 19px); width: 38px; height: 4px;
    background: #ffffff80; border-radius: 4px; opacity: 0; transition: opacity .2s;
  }
  .panel .hint, .panel .surface::before { opacity: calc(1 - var(--p) * 6); }
  .full .surface { box-shadow: none; }
  .ball .surface {
    left: calc(100% - 78px); right: 12px;
    bottom: min(var(--clearance), 100% - 66px); top: max(0px, 100% - var(--clearance) - 66px);
    border-radius: 50%; box-shadow: 0 6px 21px #0008;
  }
  header, .face, .footer, .camera, .exit { position: absolute; transition: all var(--motion); }
  header { inset: 10px 10px auto; display: flex; align-items: center; gap: 6px; height: 44px; z-index: 2; }
  .full header { inset: var(--t) 14px auto; }
  .full header {max-width:520px; margin-inline:auto}
  .full header button:not(.name) {background:#ffffff0b}
  .full .name {justify-items:center; margin:0 48px; font-size:18px}
  .full header button:last-child {position:absolute; right:0}
  header button { display: grid; place-items: center; border-radius: 50%; }
  .menu { position: absolute; left: 0; opacity: 0; transition: opacity .2s; }
  .name {
    flex: 1; justify-items: start; align-content: center; font-size: 16px; line-height: 1.2;
    letter-spacing: -.4px; border-radius: 12px; margin-left: calc(7px + 41px * var(--p));
    transition: margin-left var(--motion);
  }
  time { font: 12px monospace; letter-spacing: 1px; margin-top: 3px; color: #ddd; }
  .face {
    left: 50%; top: calc(126px + (44% - 126px) * var(--p)); transform: translate(-50%, -50%);
    --diameter: calc(142px + (var(--size) - 142px) * var(--p));
    width: var(--diameter); height: var(--diameter); border-radius: 50%;
  }
  .full .face {
    top:calc(var(--t) + 48px + max(var(--room) * .5, var(--room) - 154px));
    isolation:isolate;
  }
  .full .face::before, .full .face::after {
    content:''; position:absolute; inset:-6%; border-radius:50%; pointer-events:none; z-index:-1;
    border:1px solid #ffc25026; box-shadow:0 0 48px #ffc25016, inset 0 0 30px #ffc2500c;
  }
  .full .face::after {inset:-18%;opacity:.45}
  [inert] { pointer-events: none; }
  .ball .face { --diameter: 66px; top: 50%; }
  .camera { top: 64px; right: 14px; width: 88px; }
  .full .camera { top: calc(var(--t) + 52px); right: 20px; width: 90px; }
  section:has(.camera > :global(*)) { --size: clamp(64px, min(38vw, var(--room) - 32px), 180px); }
  .footer {
    inset-inline: 6px; bottom: calc(15px + (var(--exit-height) + var(--exit-bottom)) * var(--p));
    display: flex; flex-direction: column; align-items: center; gap: 14px;
  }
  .panel .details:has(:global(section)) {max-height:calc(100dvh - 310px);overflow:auto;touch-action:pan-y}
  .surface:has(.details :global(section)) {touch-action:pan-y}
  .ball .surface:has(.details :global(section)) {box-shadow:0 0 0 3px #ffdc93}
  .full .details {max-height:calc(100dvh - var(--t) - var(--exit-bottom) - 250px);overflow-y:auto;touch-action:pan-y}
  .details { text-align: center; font-size: 14px; color: #ccc; overflow-wrap: anywhere; max-width: 100%; }
  .exit {
    left: 50%; transform: translateX(-50%); bottom: 0; opacity: 0;
    display: flex; align-items: center; justify-content: center; gap: 10px;
    width: min(264px, 100% - 32px); height: var(--exit-height); border-radius: 999px;
    background: #cf3845; color: white; font-size: 15px; font-weight: 600;
  }
  .exit svg { fill: currentColor; stroke: none; flex: none; width: 24px; height: 24px; }
  .exit:focus-visible { outline: 2px solid #141414; outline-offset: -5px; }
  .exit:active { background: #ac2434; transition: none; }
  .full .exit { bottom: var(--exit-bottom); opacity: 1; }
  .full .menu { opacity: 1; transition-delay: .28s; }
  .ball :is(header, .footer, .camera) { opacity: 0; visibility: hidden; transition-duration: .13s; }
  .dragging :is(.surface, .face, .footer, .name, .hint), .dragging .surface::before { transition: none; }
  @media (max-height: 650px) {
    .full .face::after {display:none}
    .full .footer {gap:8px}
    .full:has(.camera > :global(*)) .face {left:32%}
    .full .camera {top:calc(var(--t) + 45px)}
  }
  @media (max-height:460px) {
    .full .face {display:none}
    .full .details {max-height:none;overflow:visible}
    .full .footer {max-height:calc(100% - var(--t) - 44px - 90px); overflow-y:auto; touch-action:pan-y}
  }
  @media (min-width:680px) {
    .panel .surface {max-width:440px; margin-inline:auto}
    .full .surface {background:radial-gradient(ellipse 500px 540px at 50% 36%,#30271d,#181719 60%,#0e0e10)}
  }
  @media (prefers-reduced-motion: reduce) {
    section { --motion: 0s; }
    .full .menu { transition-delay: 0s; }
  }
</style>
