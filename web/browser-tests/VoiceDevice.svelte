<script>
  import { onMount } from 'svelte';
  let { view, onview, showChat } = $props();
  let screen = $state('chat');
  let power;
  $effect(() => { if (showChat) screen = 'chat'; });
  onMount(() => {
    const style = document.documentElement.style;
    style.setProperty('--voice-preview-bottom', '50px');
    return () => { release(); style.removeProperty('--voice-preview-bottom'); };
  });
  function go(to) {
    screen = to;
    onview('ball');
  }
  function back() {
    if (view !== 'ball') onview('ball');
    else go(screen === 'weather' ? 'home' : 'chat');
  }
  function hold(event) {
    release();
    event.currentTarget.setPointerCapture(event.pointerId);
    power = setTimeout(() => onview('panel'), 500);
  }
  function release() { clearTimeout(power); }
</script>

{#if screen !== 'chat'}
  <section class:weather={screen === 'weather'}>
    {#if screen === 'home'}
      <strong>12:30</strong>
      <p>Понедельник, 21 декабря</p>
      <button onclick={() => go('weather')} aria-label="Погода">☀　Погода　 +12°</button>
      <button onclick={() => go('chat')}>Secretary</button>
    {:else}
      <p>Погода · Демо</p>
      <strong>+12°</strong>
      <p>Ясно　↑ 14°　↓ 7°</p>
      <div class="sun"></div>
      <p>13:00　　 14:00　　 15:00</p>
      <p>13°　　　 14°　　　 12°</p>
    {/if}
  </section>
{/if}
<nav>
  <small>ДЕМО · ОС</small>
  <button onclick={back}>Назад</button>
  <button onclick={() => go('home')}>Домой</button>
  <button onpointerdown={hold} onpointerup={release} onpointercancel={release}
    oncontextmenu={e => e.preventDefault()} onclick={e => { if (!e.detail) onview('panel'); }}>Power</button>
</nav>

<style>
  section,nav {position:fixed;inset:auto 0 0;background:#141414;color:white;text-align:center}
  section {top:0;z-index:35;padding-top:10vh;background:repeating-radial-gradient(circle at 90% 68%,#242323 0 5px,#141414 6px 10px)}
  strong {font:300 78px/1.3 system-ui;letter-spacing:-4px}
  section button {display:block;margin:32px auto;background:#eee;color:#222;border-radius:30px;padding:14px 28px}
  .weather {background:linear-gradient(#57372d,#bb714b 60%,#301916)}
  .sun {border-radius:50%;width:110px;height:110px;margin:32px auto;background:#ffe5a0;box-shadow:0 0 70px #ffbd52}
  nav {z-index:9999;display:flex;align-items:center;justify-content:space-evenly;height:50px;user-select:none;font-size:13px}
  small {color:#ffd58b}
  nav button {touch-action:none;height:100%;padding:0 8px}
</style>
