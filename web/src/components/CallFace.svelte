<script>
  let { mood = 'idle', muted = false, level = 0 } = $props();
  const id = $props.id();
  const listening = $derived(mood === 'listen' && !muted);
  const thinking = $derived(mood === 'think');
</script>

<svg viewBox="-100 -100 200 200" width="100%" height="100%" aria-hidden="true"
  fill="#49250f" stroke-linecap="round" stroke-linejoin="round"
  class:listening class:thinking class:muted style:--level={level}>
  <defs>
    <radialGradient id="{id}-gold" cx=".46" cy=".35" r=".66">
      <stop stop-color="#fff385"/>
      <stop offset=".48" stop-color="#ffdc37"/>
      <stop offset=".80" stop-color="#ffb416"/>
      <stop offset=".95" stop-color="#ed8012"/>
      <stop offset="1" stop-color="#d96010"/>
    </radialGradient>
    <radialGradient id="{id}-shine">
      <stop stop-color="#fffde1" stop-opacity=".85"/>
      <stop offset="1" stop-color="#fffde1" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="{id}-ink" x2="0" y2="1">
      <stop stop-color="#301527"/>
      <stop offset=".63" stop-color="#512511"/>
      <stop offset="1" stop-color="#8b4919"/>
    </linearGradient>
    <linearGradient id="{id}-lip" x2="0" y2="1">
      <stop stop-color="#40142a"/>
      <stop offset="1" stop-color="#a53329"/>
    </linearGradient>
    <radialGradient id="{id}-blush">
      <stop stop-color="#fa622a" stop-opacity=".58"/>
      <stop offset="1" stop-color="#ff8021" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="{id}-pad" x2="0" y2="1">
      <stop stop-color="#ff9170"/>
      <stop offset="1" stop-color="#db4142"/>
    </linearGradient>
  </defs>

  <g class="head">
    <circle r="89" fill="url(#{id}-gold)"/>
    <ellipse cx="0" cy="-57" rx="60" ry="28" fill="url(#{id}-shine)" transform="rotate(-16)"/>
    <path d="M-59 -54 Q-38 -79 -2 -80 Q-36 -75 -59 -54" fill="#fff" opacity=".72"/>
    {#each [-1, 1] as side}
      <ellipse cx={side * 51} cy="21" rx="30" ry="23" fill="url(#{id}-blush)"/>
      <g transform="translate({side * 31} -10)">
        <path class="brow" style:--lift="{side * 6 - 4}px" d="M-13 -30 Q0 -41 13 -31"
          fill="none" stroke="#83400f" stroke-width="5.5"/>
        <g class="gaze" class:scanning={mood === 'recognize'}>
          <g class="eye">
            <ellipse cy="1.7" rx="11.5" ry="16.8" fill="#fff197"/>
            <ellipse rx="11.8" ry="16.5" fill="url(#{id}-ink)"/>
            <ellipse cx="-3.3" cy="-7" rx="4" ry="4.6" fill="#fff"/>
            <circle cx="4.5" cy="6" r="1.9" fill="#ffeac2" opacity=".64"/>
          </g>
          {#if muted}
            <path d="M-12 0 Q0 10 12 0" fill="none" stroke="#49250f" stroke-width="5"/>
          {/if}
        </g>
      </g>
    {/each}

    {#if mood === 'speak'}
      <g transform="translate(0 35)">
        <g class="voice">
          <g class="mouth">
            <path d="M-28 -9 C-29 -20 29 -20 28 -9 C25 32 -25 32 -28 -9" fill="url(#{id}-lip)"/>
            <path d="M-17 10 Q0 -1 17 10 Q0 26 -17 10" fill="#ff8584"/>
          </g>
        </g>
      </g>
    {:else if mood === 'recognize'}
      {#each [5, 10, 7, 14, 9, 12, 5] as height, i}
        <rect class="bar" style:animation-delay="{-i * 110}ms" x={i * 9 - 30}
          y={31 - height} width="6" height={height * 2} rx="3"/>
      {/each}
    {:else}
      <path d={thinking ? 'M-20 29 Q-6 22 15 26' : 'M-28 25 C-16 42 13 43 28 24'}
        transform={listening ? 'translate(-7)' : undefined}
        fill="none" stroke="#49250f" stroke-width="6"/>
    {/if}

    {#if listening}
      <g class="ear">
        <path d="M56 8 C45 -17 59 -42 79 -34 C99 -26 92 -5 83 7
          C78 14 84 30 69 31 Q55 31 56 8Z" fill="url(#{id}-gold)" stroke="#d97a0b" stroke-width="5"/>
        <path d="M64 -13 C68 -30 88 -19 77 -6 Q67 3 71 12 M71 1 Q69 -4 64 -3"
          fill="none" stroke="#c2610d" stroke-width="5"/>
      </g>
    {:else if thinking}
      <g class="hand">
        <path d="M-45 67 Q-46 54 -30 49 L5 36 C18 32 22 45 11 50 L-2 56
          L23 52 Q39 51 31 67 Q18 91 -12 90 Q-42 88 -45 67Z"
          fill="url(#{id}-gold)" stroke="#cf710d" stroke-width="5"/>
        <path d="M4 68 L21 63 M7 78 L17 75" stroke="#ea9215" stroke-width="4"/>
      </g>
    {/if}

    {#if muted}
      <path d="M-82 0 C-82 -122 82 -122 82 0" fill="none" stroke="#392932" stroke-width="10"/>
      {#each [-1, 1] as side}
        <g transform="translate({side * 80} 4)">
          <rect x="-17" y="-32" width="34" height="64" rx="16" fill="#392932"/>
          <rect x="-12" y="-25" width="24" height="50" rx="12" fill="url(#{id}-pad)"/>
          <path d="M-5 -6 L5 6 M5 -6 L-5 6" stroke="white" stroke-width="4"/>
        </g>
      {/each}
    {/if}
  </g>
</svg>

<style>
  svg { display: block; pointer-events: none; }
  .head, .ear, .hand, .voice, .eye { transform-origin: center; transform-box: fill-box; }
  .head { animation: breathe 3.8s ease-in-out infinite; }
  .head, .gaze, .brow { transition: transform 280ms ease-out; }
  .listening .head { transform: rotate(7deg); }
  .listening .gaze { transform: translateX(-6px) scaleY(1.09); }
  .listening .brow { transform: translateY(-5px); }
  .listening .ear { animation: perk 3.8s ease-in-out infinite; }
  .ear { transform: scale(calc(1 + .055 * var(--level))); transition: transform 90ms; }
  .thinking .head { transform: rotate(-6deg); }
  .thinking .gaze { transform: translate(7px, -7px); }
  .thinking .brow { transform: translateY(var(--lift)); }
  .hand { animation: ponder 2.6s ease-in-out infinite; }
  .eye { animation: blink 4.7s infinite; }
  .muted .eye { display: none; }
  .scanning { animation: scan 1.8s ease-in-out infinite; }
  .bar { transform-box: fill-box; transform-origin: center; animation: wave .85s ease-in-out infinite; }
  .voice { transform: scaleY(calc(.55 + .65 * var(--level))); transition: transform 80ms; }
  .mouth { animation: talk .72s ease-in-out infinite; }

  @keyframes perk { 35%,60% { rotate:0deg; } 45% { rotate:-8deg; } 50% { rotate:3deg; } }
  @keyframes breathe { 50% { scale: .986; } }
  @keyframes blink { 0%, 46%, 50%, 100% { transform: scaleY(1); } 48% { transform: scaleY(.08); } }
  @keyframes ponder { 50% { transform: translateY(-3px); } }
  @keyframes scan { 25% { transform: translateX(6px); } 75% { transform: translateX(-6px); } }
  @keyframes wave { 50% { transform: scaleY(.42); } }
  @keyframes talk {
    28% { transform: scale(.88, .66); }
    56% { transform: scale(.96, 1.08); }
    82% { transform: scale(1, .52); }
  }

  @media (prefers-reduced-motion: reduce) {
    svg * { animation: none; transition: none; }
    .voice, .ear { transform: none; }
  }
</style>
