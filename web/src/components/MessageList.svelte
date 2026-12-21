<script>
  import CallRecord from './CallRecord.svelte';
  import MessageItem from './MessageItem.svelte';
  import Icon from './Icon.svelte';
  import { setContext, tick } from 'svelte';
  import { shouldPrefetch } from '../history-prefetch.js';
  // bottomInset — высота поля ввода поверх списка (плюс клавиатура), под ней должны оставаться видимыми последние сообщения.
  // Кнопки догрузки истории нет навсегда: older-страницы тянем фоном при приближении к верху (shouldPrefetch)
  // и тихим автоповтором при ошибке — сверху допустим только короткий skeleton/spinner.
  let { onsendQueued, loadTranscript, scrollRequest = 0, reportState, replyTarget, onlocated, onseen, ondecide, messages = [], sessions = [], historyLoaded = false, historyLoading = false, connected = false, historyHasMore = false, historyLoadingOlder = false, onloadOlder, bottomInset = 0, onselect, onretryVoice, oncancelVoice, onrestorePreparing, onretryPreparing, ondiscardPreparing, restoreDisabled = false } = $props();
  setContext('reportState', () => reportState);
  let scroller = $state();
  let content = $state();
  let pinned = $state(true);
  let loading = false;
  let replyAnchor;
  function releaseAnchor() { replyAnchor = null; }
  function alignReply() {
    if (!replyAnchor?.isConnected) return;
    scroller.scrollTop += replyAnchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12;
  }

  let visible = $state(document.visibilityState === 'visible');

  $effect(() => {
    if (!replyTarget || !historyLoaded || historyLoading || !scroller) return;
    const row = scroller.querySelector(`[data-reply="${replyTarget}"]`);
    if (row) {
      pinned = false;
      replyAnchor = row;
      alignReply();
      syncBottom();
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches)
        row.animate([{backgroundColor:'#155e7555'}, {backgroundColor:'transparent'}], {duration:1800});
    }
    onlocated();
  });

  $effect(() => {
    if (!onseen || !visible || !connected || !historyLoaded || historyLoading || !scroller) return;
    void messages;
    // IntersectionObserver sees through fullscreen attachments inside a message.
    const covered = () => scroller.querySelector('[aria-modal="true"], dialog:modal');
    const observer = new IntersectionObserver(entries => {
      if (covered()) return;
      for (const {target, intersectionRect} of entries) {
        if (intersectionRect.height < 1 || !target.isConnected || document.hidden) continue;
        observer.unobserve(target);
        onseen?.(Number(target.dataset.reply));
      }
    }, {root:scroller, rootMargin:`0px 0px -${bottomInset}px 0px`});
    function observeRows() {
      for (const row of scroller.querySelectorAll('[data-reply]')) observer.observe(row);
    }
    let blocked = !!covered();
    if (!blocked) observeRows();
    const dialogs = new MutationObserver(() => {
      const next = !!covered();
      if (blocked === next) return;
      blocked = next;
      if (blocked) observer.disconnect();
      else observeRows();
    });
    dialogs.observe(scroller, {childList:true, subtree:true, attributeFilter:['open']});
    return () => { dialogs.disconnect(); observer.disconnect(); };
  });

  export function readingPosition() {
    if (pinned) return null;
    const top = scroller.getBoundingClientRect().top;
    const anchor = [...content.children].find(el => el.hasAttribute('data-message') && el.getBoundingClientRect().bottom > top);
    return { top:scroller.scrollTop, key:anchor?.dataset.message, offset:anchor?.getBoundingClientRect().top - top };
  }
  export function restorePosition(position) {
    pinned = false;
    const anchor = position.key && [...content.children].find(el => el.dataset.message === position.key);
    if (anchor) scroller.scrollTop += anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top - position.offset;
    else scroller.scrollTop = position.top;
    syncBottom();
  }

  // После сворачивания шагов высота списка может измениться без события scroll.
  function syncBottom() {
    pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
  }

  $effect(() => {
    if (!scrollRequest || !scroller) return;
    pinned = true;
    scroller.scrollTop = scroller.scrollHeight;
  });

  async function onscroll() {
    if (!scroller) return;
    syncBottom();
    if (!shouldPrefetch({connected, hasMore: historyHasMore, loading: historyLoading, loadingOlder: historyLoadingOlder || loading, scrollTop: scroller.scrollTop})) return;
    await loadOlder();
  }

  async function loadOlder() {
    if (!connected || !historyHasMore || historyLoading || historyLoadingOlder || loading) return;
    const list = scroller;
    const items = list.querySelectorAll('[data-message]');
    const atBottom = pinned;
    loading = true;
    const anchor = [...items].find(item => item.getBoundingClientRect().bottom > list.getBoundingClientRect().top);
    const offset = anchor?.offsetTop;
    const height = list.scrollHeight;
    try {
      await onloadOlder();
      await tick();
      if (scroller !== list || !list.isConnected) return;
      if (atBottom && pinned) list.scrollTop = list.scrollHeight;
      else if (anchor?.isConnected) list.scrollTop += anchor.offsetTop - offset;
      else list.scrollTop += list.scrollHeight - height;
    } finally {
      loading = false;
      if (scroller === list && list.isConnected) syncBottom();
    }
  }

  // Пока пользователь внизу, любое изменение размеров — новое сообщение, картинка, поле ввода, клавиатура — оставляет его внизу.
  // Прокрутка мгновенная: плавную браузер прерывает в фоновой вкладке, и её промежуточные события сбрасывали pinned.
  $effect(() => {
    if (!scroller) return;
    const observer = new ResizeObserver(() => {
      if (!scroller || loading) return;
      if (replyAnchor?.isConnected) alignReply();
      else if (pinned) scroller.scrollTop = scroller.scrollHeight;
      syncBottom();
    });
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

<svelte:document onvisibilitychange={() => visible = !document.hidden} />

<svelte:window onpointerdown={releaseAnchor} onkeydown={e => {
  if (['PageUp','PageDown','ArrowUp','ArrowDown','Home','End',' '].includes(e.key)) releaseAnchor();
}} />

<div bind:this={scroller} onwheel={releaseAnchor} onscroll={onscroll} class="min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]" aria-live="polite">
  <div bind:this={content} class="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 pt-6" style="padding-bottom: {bottomInset + 24}px">
    {#if historyLoading && !messages.length}
      <p role="status" class="text-center text-sm text-neutral-400">Загрузка сообщений…</p>
    {:else if messages.length === 0}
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
    {#each messages as m (m.key)}
      {#if m.kind === 'call'}
        <CallRecord call={m} {loadTranscript} />
      {:else}
        <MessageItem {onsendQueued} {ondecide} message={m} {sessions} {connected} {restoreDisabled} {onselect} {onrestorePreparing} {onretryPreparing} {ondiscardPreparing} {onretryVoice} {oncancelVoice} />
      {/if}
    {/each}
  </div>
</div>
<!-- Поверх списка, а не в нём: строка в потоке сдвинула бы сообщения во время подгрузки. -->
{#if historyLoadingOlder}<p role="status" class="pointer-events-none absolute left-1/2 top-2 z-20 -translate-x-1/2 rounded-full bg-neutral-800 px-3 py-1 text-xs text-neutral-300">Загрузка…</p>{/if}
{#if !pinned}
  <button type="button" aria-label="К последнему сообщению" class="absolute right-4 z-20 flex size-10 items-center justify-center rounded-full border border-neutral-700 bg-neutral-800 text-neutral-100 shadow-lg" style:bottom="{bottomInset + 12}px" onclick={() => { pinned = true; scroller.scrollTop = scroller.scrollHeight; }}><Icon name="chevron" /></button>
{/if}
