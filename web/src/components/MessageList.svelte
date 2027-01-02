<script>
  import { groupAlbums } from '../photo-albums.js';
  import { harnessCaption } from '../retry.js';
  import SwitchOffer from './SwitchOffer.svelte';
  import { chatOffers, offerKey } from '../model-switch.js';
  import CallRecord from './CallRecord.svelte';
  import MessageItem from './MessageItem.svelte';
  import Icon from './Icon.svelte';
  import { setContext, tick, untrack, onDestroy } from 'svelte';
  import { shouldPrefetch } from '../history-prefetch.js';
  // bottomInset — высота поля ввода поверх списка (плюс клавиатура), под ней должны оставаться видимыми последние сообщения.
  // Кнопки догрузки истории нет навсегда: older-страницы тянем фоном при приближении к верху (shouldPrefetch)
  // и тихим автоповтором при ошибке — сверху допустим только короткий skeleton/spinner.
  let { onmemory, loadDiagnostics, onsendQueued, loadTranscript, scrollRequest = null, reportState, replyTarget, onlocated, onseen, sessionId, switchLocks, onswitchsettings, onswitchdecision, ondecide, messages = [], chatListReady = false, sessions = [], clean = false, historyLoaded = false, historyLoading = false, connected = false, historyHasMore = false, historyLoadingOlder = false, onloadOlder, bottomInset = 0, onselect, onretryVoice, oncancelVoice, onrestorePreparing, onretryPreparing, ondiscardPreparing, restoreDisabled = false } = $props();
  const retries = $derived(clean ? [] : sessions.filter(s => s.harnessRetry && (s.id === sessionId || (sessionId === 1 && s.parent_id != null && !s.hidden && !s.internal))));
  const offers = $derived(chatOffers(sessions, sessionId, clean));
  setContext('reportState', () => reportState);
  setContext('noticeChat', id => chatListReady && connected && id !== sessionId
    ? sessions.find(s => s.id === id && !s.hidden && !s.internal && !s.orphaned_worker)
    : undefined);
  let scroller = $state();
  let content = $state();
  let pinned = $state(true);
  let loading = false;
  let replyAnchor, readingTop;
  let awaitingAnswer = false;
  let sentRow;
  let sendAnchor;
  const topGap = 12;
  let flight = $state(false);
  let landing = $state(false);
  let frame;
  function cancelFlight() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    flight = landing = false;
  }
  onDestroy(cancelFlight);
  function releaseAnchor() {
    awaitingAnswer = false;
    readingTop = undefined;
    replyAnchor = null;
    sendAnchor = null;
    cancelFlight();
  }
  function distance() {
    return scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
  }
  function animateScroll(remaining, done) {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches || Math.abs(remaining()) <= 1) {
      scroller.scrollTop += remaining();
      done();
      return;
    }
    let start;
    let previous = 1;
    function step(now) {
      start ??= now;
      const left = Math.max(0, 1 - (now - start) / 420);
      // Доля оставшегося пути сохраняет плавность при изменении высоты строк.
      scroller.scrollTop += remaining() * (1 - (left / previous) ** 3);
      if (left === 0) {
        frame = undefined;
        done();
      } else {
        previous = left;
        frame = requestAnimationFrame(step);
      }
    }
    frame = requestAnimationFrame(step);
  }
  function goDown() {
    releaseAnchor();
    flight = true;
    animateScroll(distance, () => {
      flight = false;
      landing = !matchMedia('(prefers-reduced-motion: reduce)').matches;
      syncBottom();
    });
  }
  function offset(row) {
    return row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - topGap;
  }
  function alignReply() {
    if (!replyAnchor?.isConnected) return;
    scroller.scrollTop += offset(replyAnchor);
  }

  function active() {
    return document.visibilityState === 'visible' && document.hasFocus();
  }
  let foreground = $state(active());
  function refreshFocus() { foreground = active(); }

  $effect(() => {
    if (!replyTarget || !historyLoaded || historyLoading || !scroller) return;
    const row = scroller.querySelector(`[data-reply="${replyTarget}"]`);
    if (row) {
      releaseAnchor();
      pinned = false;
      replyAnchor = row;
      alignReply();
      syncBottom();
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches)
        row.animate([{backgroundColor:'#155e7555'}, {backgroundColor:'transparent'}], {duration:1800});
    }
    onlocated();
  });

  function readable(row, bounds) {
    const rect = row.getBoundingClientRect();
    const viewport = window.visualViewport;
    const top = Math.max(rect.top, bounds.top, viewport?.offsetTop ?? 0);
    const bottom = Math.min(rect.bottom, bounds.bottom - bottomInset,
      viewport ? viewport.offsetTop + viewport.height : innerHeight);
    // У длинного ответа достаточно нескольких строк, короткий должен помещаться почти весь.
    if (!rect.height || bottom - top < Math.min(64, rect.height * 0.9)) return false;
    const y = (top + bottom) / 2;
    return [0.2, 0.5, 0.8].every(x => row.contains(document.elementFromPoint(rect.left + rect.width * x, y)));
  }

  $effect(() => {
    const list = scroller;
    const id = sessionId;
    if (!onseen || id == null || !foreground || !connected || !historyLoaded || historyLoading || !list) return;
    const pending = new Map();
    const reported = new WeakSet();
    let timer;
    function reset() {
      for (const row of pending.keys()) pending.set(row, null);
    }
    function check() {
      timer = undefined;
      if (!pending.size) return;
      const blocked = !active() || document.querySelector('[aria-modal="true"], dialog[open]');
      const bounds = list.getBoundingClientRect();
      const now = performance.now();
      for (const [row, since] of pending) {
        if (!list.contains(row) || row.hasAttribute('data-seen')) pending.delete(row);
        else if (blocked || !readable(row, bounds)) pending.set(row, null);
        else if (since === null) pending.set(row, now);
        else if (now - since >= 400) {
          pending.delete(row);
          reported.add(row);
          observer.unobserve(row);
          onseen(Number(row.dataset.reply), id);
        }
      }
      if (pending.size) timer = setTimeout(check, 150);
    }
    // Пересечение лишь отбирает строки. Фокус, перекрытие и движение внутри
    // длинного ответа могут меняться без нового события IntersectionObserver.
    const observer = new IntersectionObserver(entries => {
      for (const {target, isIntersecting} of entries) {
        if (!isIntersecting) pending.delete(target);
        else if (!reported.has(target) && !pending.has(target)) pending.set(target, null);
      }
      if (!timer) check();
    }, {root:list, rootMargin:`0px 0px -${bottomInset}px 0px`});
    $effect(() => {
      void messages;
      for (const row of list.querySelectorAll('[data-reply]:not([data-seen])')) {
        if (!reported.has(row)) observer.observe(row);
      }
    });
    list.addEventListener('scroll', reset);
    return () => {
      list.removeEventListener('scroll', reset);
      clearTimeout(timer);
      observer.takeRecords();
      observer.disconnect();
      pending.clear();
    };
  });

  export function readingPosition() {
    if (pinned && !sendAnchor) return null;
    const top = scroller.getBoundingClientRect().top;
    const anchor = [...content.children].find(el => el.hasAttribute('data-message') && el.getBoundingClientRect().bottom > top);
    return { top:scroller.scrollTop, key:anchor?.dataset.message, offset:anchor?.getBoundingClientRect().top - top };
  }
  export function restorePosition(position) {
    releaseAnchor();
    if (position == null) {
      pinned = true;
      layout();
      return;
    }
    pinned = false;
    const anchor = position.key && [...content.children].find(el => el.dataset.message === position.key);
    if (anchor) scroller.scrollTop += anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top - position.offset;
    else scroller.scrollTop = position.top;
    syncBottom();
  }

  function syncBottom() {
    // Closing the keyboard may clamp scrollTop to a shorter scroll range.
    // Keep the intended position until it fits again or the reader moves.
    if (readingTop != null && scroller.scrollHeight - scroller.clientHeight <= readingTop + 32) return;
    pinned = distance() <= 32;
    readingTop = pinned || sendAnchor || replyAnchor || flight ? undefined : scroller.scrollTop;
  }

  let availableHeight;
  function layout() {
    if (!scroller || !content) return;
    if (awaitingAnswer && connected && historyLoaded && !historyLoading) {
      const status = sessions.find(s => s.id === sessionId)?.status;
      const question = messages.findLastIndex(m => m.kind === 'user' && m.key === scrollRequest && !m.cleanLocal);
      if (question >= 0 && status && status !== 'running') {
        const after = messages.slice(question + 1);
        if (status !== 'idle' || after.some(m => m.kind === 'user' || m.kind === 'error')) {
          awaitingAnswer = false;
        } else if (after.some(m => m.kind === 'agent' && m.text?.trim() &&
            !m.progress && !m.service && !m.report && !m.reportId && !m.live)) {
          awaitingAnswer = false;
          sendAnchor = 'waiting';
        }
      }
    }
    if (scrollRequest && sendAnchor && !sentRow?.isConnected) {
      sentRow = content.querySelector(`[data-message="${CSS.escape(scrollRequest)}"]`);
    }
    // Запас нужен только для короткого готового ответа. После ручной прокрутки
    // сохраняем запас, иначе браузер сам сдвинет scrollTop к новому низу.
    const reserve = sentRow?.isConnected
      ? scroller.clientHeight - topGap - (content.getBoundingClientRect().bottom - sentRow.getBoundingClientRect().top)
      : 0;
    content.style.marginBottom = Math.max(bottomInset + 24, reserve) + 'px';
    if (loading || flight) return;
    const height = scroller.clientHeight - bottomInset;
    if (readingTop != null && height < availableHeight) scroller.scrollTop = readingTop;
    availableHeight = height;
    if (sendAnchor) {
      if (!sentRow) return;
      if (sendAnchor === 'waiting') {
        sendAnchor = 'holding';
        animateScroll(() => sentRow ? offset(sentRow) : 0, syncBottom);
      } else if (frame === undefined) scroller.scrollTop += offset(sentRow);
    } else if (replyAnchor?.isConnected) alignReply();
    else if (pinned) scroller.scrollTop = scroller.scrollHeight;
    syncBottom();
  }

  $effect(() => {
    if (scrollRequest) {
      // Решение принимаем при отправке. Возврат вниз не возобновляет отменённый переход.
      const following = untrack(() => pinned || !!sendAnchor);
      if (following) {
        releaseAnchor();
        sentRow = null;
      }
      awaitingAnswer = following;
    } else {
      awaitingAnswer = false;
      if (sendAnchor) releaseAnchor();
      sentRow = null;
    }
  });
  $effect(() => {
    void messages;
    void scrollRequest;
    void sessions;
    void connected;
    void historyLoaded;
    void historyLoading;
    void bottomInset;
    if (scroller && content) untrack(layout);
  });

  async function onscroll() {
    if (!scroller) return;
    syncBottom();
    if (!shouldPrefetch({connected, hasMore: historyHasMore, loading: historyLoading, loadingOlder: historyLoadingOlder || loading, scrollTop: scroller.scrollTop})) return;
    await loadOlder();
  }

  function scrollIntent() {
    releaseAnchor();
    pinned = false;
  }

  async function loadOlder() {
    if (!connected || !historyHasMore || historyLoading || historyLoadingOlder || loading) return;
    await onloadOlder();
  }

  export async function beforePrepend() {
    const list = scroller;
    if (!list?.isConnected) return;
    const items = list.querySelectorAll('[data-message]');
    const atBottom = pinned && !sendAnchor;
    loading = true;
    const anchor = [...items].find(item => item.getBoundingClientRect().bottom > list.getBoundingClientRect().top);
    const offset = anchor?.offsetTop;
    const height = list.scrollHeight;
    try {
      await tick();
      if (scroller !== list || !list.isConnected) return;
      if (atBottom && pinned && !sendAnchor) list.scrollTop = list.scrollHeight;
      else if (anchor?.isConnected) list.scrollTop += anchor.offsetTop - offset;
      else list.scrollTop += list.scrollHeight - height;
    } finally {
      loading = false;
      if (scroller === list && list.isConnected) layout();
    }
  }

  $effect(() => {
    if (!scroller) return;
    const observer = new ResizeObserver(layout);
    observer.observe(scroller);
    observer.observe(content, {box:'border-box'});
    return () => observer.disconnect();
  });

  // Короткий список (окно предзагрузки ещё не заполнено) дотягиваем фоном без участия пользователя.
  $effect(() => {
    if (!scroller || !connected || !historyHasMore || historyLoading || historyLoadingOlder || loading) return;
    if (historyLoaded && scroller.scrollHeight <= scroller.clientHeight + 600) loadOlder();
  });
</script>

<svelte:document onvisibilitychange={refreshFocus} />

<svelte:window onfocus={refreshFocus} onblur={() => foreground = false} onpageshow={refreshFocus} onpagehide={() => foreground = false} onkeydown={e => {
  if (e.target.closest?.('textarea, input, [contenteditable]')) return;
  if (['PageUp','PageDown','ArrowUp','ArrowDown','Home','End',' '].includes(e.key)) releaseAnchor();
}} />

<div bind:this={scroller} onwheel={scrollIntent} ontouchmove={scrollIntent} onpointerdown={releaseAnchor} onscroll={onscroll} role="log" class="min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]" aria-live="polite">
  <div bind:this={content} class="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 pt-6">
    {#if historyLoading && !messages.length}
      <p role="status" class="text-center text-sm text-neutral-400">Загрузка сообщений…</p>
    {:else if messages.length === 0 && !offers.length && !retries.length}
      {#if historyLoaded}
        <section class="mx-auto max-w-sm px-4 pt-[15vh] text-center">
          <div class="mx-auto grid size-12 place-items-center rounded-2xl bg-violet-400/15 text-violet-300">
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true"><path d="M4 19V7a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H8l-4 3Z"/><path d="M8 9h8m-8 4h5"/></svg>
          </div>
          <h2 class="mt-4 text-xl font-semibold">Чем помочь?</h2>
          <p class="mt-2 text-sm leading-6 text-neutral-400">Напишите вопрос или задачу в поле внизу. Например, попросите составить план на день.</p>
        </section>
      {/if}
    {/if}
    {#each groupAlbums(messages) as m (m.key)}
      {#if m.kind === 'call'}
        <CallRecord call={m} {loadTranscript} />
      {:else}
        <MessageItem {onmemory} loadDiagnostics={sessionId === 1 ? loadDiagnostics : null} {sessionId} {onsendQueued} {ondecide} message={m} sessions={clean ? [] : sessions} {connected} {restoreDisabled} {onselect} {onrestorePreparing} {onretryPreparing} {ondiscardPreparing} {onretryVoice} {oncancelVoice} />
      {/if}
    {/each}
    {#each retries as s (s.id)}
      <p role="status" class="text-sm text-neutral-400">{s.name || 'Сессия'} · #{s.id} · {harnessCaption(s.harnessRetry)}</p>
    {/each}
    {#each offers as agent (offerKey(agent.id, agent.switchOffer))}
      <SwitchOffer lock={switchLocks.get(offerKey(agent.id, agent.switchOffer))} {agent} {connected} onsettings={onswitchsettings} ondecision={onswitchdecision} />
    {/each}
  </div>
</div>
<!-- Поверх списка, а не в нём: строка в потоке сдвинула бы сообщения во время подгрузки. -->
{#if historyLoadingOlder}<p role="status" class="pointer-events-none absolute left-1/2 top-2 z-20 -translate-x-1/2 rounded-full bg-neutral-800 px-3 py-1 text-xs text-neutral-300">Загрузка…</p>{/if}
{#if !pinned || flight || landing}
  <button type="button" aria-label="К последнему сообщению" class:landing
    class="down absolute right-4 z-20 flex size-10 cursor-pointer items-center justify-center rounded-full border border-neutral-700 bg-neutral-800 text-neutral-100 shadow-lg"
    style:bottom="{bottomInset + 12}px" onclick={goDown} onanimationend={() => landing = false} onanimationcancel={() => landing = false}><Icon name="chevron" /></button>
{/if}

<style>
  @media (prefers-reduced-motion: no-preference) {
    .down { transition: transform 160ms ease-out; }
    @media (hover: hover) {
      .down:hover { transform: translateY(-4px); }
    }
    .down:active { transform: translateY(1px) scale(1.09, .88); }
    .landing { animation: land 400ms ease-in-out forwards; }
    @keyframes land {
      0% { transform: scale(1.06, .93); }
      37% { transform: translateY(-9px) scale(.96, 1.05); }
      72% { transform: translateY(0) scale(1.06, .94); opacity: 1; }
      100% { transform: none; opacity: 0; }
    }
  }
</style>
