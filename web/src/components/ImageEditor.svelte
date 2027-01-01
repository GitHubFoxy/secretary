<script>
  import { layoutText, paintText } from '../image-text.js';
  import { onMount, tick } from 'svelte';
  import { fitView, imagePoint, maxZoom, moveView } from '../image-view.js';

  let { source, onsave, oncancel } = $props();
  let dialog, stage, canvas, bitmap = $state.raw(null), ctx;
  let view = $state.raw(null);
  let tool = $state('pen'), saving = $state(false), error = $state('');
  let layers = $state.raw([]);
  let history = $state.raw([]);
  let selected = $state.raw(null);
  let input = $state(), drag, group;
  const shortSide = $derived(bitmap && Math.min(bitmap.width, bitmap.height));
  const colors = { Белый:'#ffffff', Чёрный:'#18181b', Красный:'#ff3038', Жёлтый:'#ffdc56', Голубой:'#62ceff', Зелёный:'#61df93' };
  const box = $derived(selected?.box);
  let active = $state.raw(null);
  let last, loadTimer, closed = false;
  const pointers = new Map();

  onMount(() => {
    dialog.showModal();
    const observer = new ResizeObserver(fit);
    observer.observe(stage);
    // Chromium can suppress the next button click after a quick swipe on the canvas.
    const preventSwipe = event => event.preventDefault();
    stage.addEventListener('touchstart', preventSwipe, {passive:false});
    load();
    return () => {
      closed = true;
      clearTimeout(loadTimer);
      observer.disconnect();
      stage.removeEventListener('touchstart', preventSwipe);
      bitmap?.close();
      dialog.close();
    };
  });

  async function load() {
    loadTimer = setTimeout(() => {
      error = 'Не удалось открыть изображение. Закройте редактор и попробуйте ещё раз.';
    }, 15000);
    try {
      const image = await createImageBitmap(source, { imageOrientation: 'from-image' });
      if (closed || error) return image.close();
      bitmap = image;
      canvas.width = image.width;
      canvas.height = image.height;
      ctx = canvas.getContext('2d');
      ctx.fillStyle = ctx.strokeStyle = '#ff3038';
      ctx.lineCap = ctx.lineJoin = 'round';
      redraw();
      fit();
    } catch {
      error = 'Не удалось открыть изображение';
    } finally {
      clearTimeout(loadTimer);
    }
  }

  function redraw() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0);
    for (const stroke of layers) {
      if (stroke.box) {
        paintText(ctx, stroke);
        continue;
      }
      if (stroke.dot) {
        dot(stroke);
        continue;
      }
      ctx.lineWidth = stroke.width;
      ctx.stroke(stroke.path);
    }
  }

  function fit() {
    if (!ctx || !stage.clientWidth || !stage.clientHeight) return;
    finishStroke(false);
    drag = null;
    pointers.clear();
    view = fitView(stage.clientWidth, stage.clientHeight, bitmap.width, bitmap.height);
  }

  function zoomBy(factor) {
    const center = { x: view.width / 2, y: view.height / 2 };
    view = moveView(view, center, center, view.zoom * factor);
  }

  function point(event) {
    const rect = stage.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function gesture() {
    const [a, b] = pointers.values();
    if (!b) return a;
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.hypot(a.x - b.x, a.y - b.y) };
  }

  function down(event) {
    if (!view || saving || event.button !== 0 || pointers.size >= 2) return;
    error = '';
    stage.setPointerCapture(event.pointerId);
    const p = point(event);
    pointers.set(event.pointerId, p);
    if (pointers.size === 2) {
      drag = null;
      // Первый палец мог начать штрих до касания второго.
      if (active) redraw();
      active = null;
      return;
    }
    if (tool === 'pan') return;
    last = imagePoint(view, p);
    if (last.x < 0 || last.y < 0 || last.x >= bitmap.width || last.y >= bitmap.height) return;
    if (tool === 'text') {
      const hit = layers.findLast(({ box }) => box && last.x >= box.x && last.x <= box.x + box.w
        && last.y >= box.y && last.y <= box.y + box.h);
      drag = { start: last, hit };
      if (hit) selected = hit;
      return;
    }
    active = { dot: last, path: new Path2D(), width: Math.max(1, 4 / view.scale) };
    active.path.moveTo(last.x, last.y);
    dot(active);
  }

  function dot(stroke) {
    ctx.beginPath();
    ctx.arc(stroke.dot.x, stroke.dot.y, stroke.width / 2, 0, Math.PI * 2);
    ctx.fill();
  }

  function draw(next) {
    if (last.x === next.x && last.y === next.y) return;
    active.dot = null;
    active.path.lineTo(next.x, next.y);
    ctx.lineWidth = active.width;
    ctx.beginPath();
    ctx.moveTo(last.x, last.y);
    ctx.lineTo(next.x, next.y);
    ctx.stroke();
    last = next;
  }

  function move(event) {
    if (!pointers.has(event.pointerId)) return;
    const before = gesture();
    const p = point(event);
    pointers.set(event.pointerId, p);
    if (active) return draw(imagePoint(view, p));
    if (drag) {
      const { hit, start } = drag;
      const next = imagePoint(view, p);
      const dx = next.x - start.x, dy = next.y - start.y;
      if (!drag.moved && Math.hypot(dx, dy) * view.scale < 4) return;
      drag.moved = true;
      if (hit) updateText({ x: hit.x + dx, y: hit.y + dy }, drag);
      return;
    }
    const after = gesture();
    const ratio = before.distance ? after.distance / before.distance : 1;
    view = moveView(view, before, after, view.zoom * ratio);
  }

  function end(event) {
    if (!pointers.delete(event.pointerId)) return;
    if (drag) {
      const { hit, moved, start } = drag;
      drag = null;
      group = null;
      if (!moved && event.type === 'pointerup') {
        if (hit) focusText();
        else newText(start);
      }
      return;
    }
    if (!active) return;
    const completed = event.type === 'pointerup';
    if (completed) draw(imagePoint(view, point(event)));
    finishStroke(completed);
  }

  function finishStroke(completed) {
    if (!active) return;
    // При изменении размера окна или потере захвата сохраняем уже нарисованную линию.
    if (completed || !active.dot) change(null, active);
    active = null;
    redraw();
  }

  // История хранит только изменённый объект. Ввод, ползунок и перетаскивание
  // дают по одному шагу отмены за весь жест.
  function change(previous, next, gesture = null) {
    const index = previous ? layers.indexOf(previous) : layers.length;
    const updated = layers.slice();
    updated.splice(index, previous ? 1 : 0, ...(next ? [next] : []));
    layers = updated;
    if (!gesture || group !== gesture) history = [...history, { index, previous, added: !!next }];
    group = gesture;
  }

  async function newText(position = imagePoint(view, { x: view.width / 2, y: view.height / 2 })) {
    group = null;
    tool = 'text';
    selected = { ...position, text: '', size: shortSide * 0.08,
      color: colors.Белый, font: 'sans-serif', style: 'outline' };
    await tick();
    focusText();
  }

  function focusText() {
    // Android скрывает клавиатуру по «Назад», оставляя фокус в поле.
    input?.blur();
    input?.focus();
  }

  function updateText(patch, gesture) {
    const label = { ...selected, ...patch };
    if (!label.text.trim()) {
      if (selected.box) {
        change(selected, null);
        redraw();
      }
      selected = { ...label, box: null };
      return;
    }
    const next = layoutText(ctx, label);
    change(selected.box ? selected : null, next, gesture);
    selected = next;
    redraw();
  }

  function chooseTool(next) {
    tool = next;
    group = null;
    selected = null;
  }

  function undo() {
    const { index, previous, added } = history.at(-1);
    history = history.slice(0, -1);
    const updated = layers.slice();
    updated.splice(index, added ? 1 : 0, ...(previous ? [previous] : []));
    layers = updated;
    group = null;
    if (tool === 'text') {
      if (previous?.box) selected = previous;
      else if (!layers.includes(selected)) newText();
    }
    redraw();
  }

  function reset() {
    layers = [];
    history = [];
    selected = group = null;
    tool = 'pen';
    fit();
    redraw();
  }

  function cancel() {
    if (closed) return;
    closed = true;
    oncancel();
  }

  async function save() {
    if (closed || saving || active) return;
    if (!layers.length) return cancel();
    saving = true;
    error = '';
    let timer;
    try {
      const blob = await new Promise((resolve, reject) => {
        timer = setTimeout(reject, 15000);
        canvas.toBlob(resolve, 'image/png');
      });
      if (closed) return;
      if (!blob?.size) throw new Error();
      if (blob.size > 100 * 1024 * 1024) {
        error = 'После разметки файл превышает 100 МБ. Уберите часть разметки или нажмите «Отмена», чтобы оставить исходник.';
        return;
      }
      const name = (source.name || 'clipboard-image').replace(/\.[^.]+$/, '') + '.png';
      await onsave(new File([blob], name, { type: 'image/png' }));
    } catch {
      error = 'Не удалось сохранить изображение. Рисунок остался на холсте. Нажмите «Готово» ещё раз.';
    } finally {
      clearTimeout(timer);
      saving = false;
    }
  }
</script>

<dialog bind:this={dialog} aria-label="Редактор изображения" oncancel={cancel}>
  <div class="editor">
    <header>
      <button type="button" aria-label="Закрыть" onclick={cancel}>Отмена</button>
      <span>{source.name}</span>
      <button type="button" class="done" aria-busy={saving} disabled={saving || !!active || !view} onclick={save}>{saving ? 'Сохраняю…' : 'Готово'}</button>
    </header>
    <div class="stage" bind:this={stage} role="application" aria-label="Холст"
      style:cursor={tool === 'pan' ? 'grab' : tool === 'text' ? 'move' : 'crosshair'}
      onpointerdown={down} onpointermove={move} onpointerup={end} onpointercancel={end}
      onlostpointercapture={end} oncontextmenu={event => event.preventDefault()}>
      <canvas bind:this={canvas} hidden={!view}
        style:width={view?.w + 'px'} style:height={view?.h + 'px'}
        style:transform={'translate(' + view?.x + 'px,' + view?.y + 'px)'}></canvas>
      {#if box && view}
        <div class="selection" style:left={view.x + box.x * view.scale + 'px'} style:top={view.y + box.y * view.scale + 'px'}
          style:width={box.w * view.scale + 'px'} style:height={box.h * view.scale + 'px'}></div>
      {/if}
      {#if error || !view}<p role="status">{error || 'Загрузка…'}</p>{/if}
    </div>
    <footer>
      {#if selected}
        <fieldset class="text-tools" aria-label="Оформление текста" disabled={saving}>
          <div class="row">
            <textarea rows="2" bind:this={input} aria-label="Надпись" placeholder="Введите текст" value={selected.text}
              oninput={e => updateText({ text: e.target.value }, input)} onblur={() => group = null}></textarea>
            <button type="button" class="finish-text" aria-label="Завершить ввод"
              onpointerdown={e => e.preventDefault()} onclick={() => input.blur()}>
              <svg viewBox="0 0 24 24"><path d="m4 12 5 5L20 6"/></svg>
            </button>
            <button type="button" aria-label="Добавить надпись" title="Добавить надпись" onclick={() => newText()}>Т+</button>
            <button type="button" aria-label="Удалить надпись" title="Удалить надпись" disabled={!box}
              onclick={() => { change(selected, null); newText(); redraw(); }}>
              <svg viewBox="0 0 24 24"><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/></svg>
            </button>
          </div>
          <div class="row">
            <select aria-label="Шрифт" value={selected.font} onchange={e => updateText({ font: e.target.value })}>
              <option value="sans-serif">Гротеск</option><option value="serif">Антиква</option><option value="monospace">Моно</option>
            </select>
            <select aria-label="Стиль" value={selected.style} onchange={e => updateText({ style: e.target.value })}>
              <option value="plain">Обычный</option><option value="outline">Обводка</option><option value="background">Подложка</option>
            </select>
            <input type="range" aria-label="Размер текста" min="1" max="30" step="0.5"
              value={selected.size * 100 / shortSide}
              oninput={e => updateText({ size: e.target.valueAsNumber * shortSide / 100 }, e.target)}
              onchange={() => group = null} />
          </div>
          <div class="row">
            {#each Object.entries(colors) as [name, color]}
              <button type="button" aria-label={name} title={name} aria-pressed={selected.color === color}
                onclick={() => updateText({ color })}><i style:background={color}></i></button>
            {/each}
          </div>
        </fieldset>
      {/if}
      <fieldset disabled={!view || saving || !!active} aria-label="Инструменты">
        <button type="button" aria-label="Перо" title="Перо" aria-pressed={tool === 'pen'} onclick={() => chooseTool('pen')}>
          <svg viewBox="0 0 24 24" class="pen"><path d="M4 16 16 4q2-2 4 0t0 4L8 20l-5 1zM14 6l4 4"/></svg>
        </button>
        <button type="button" aria-label="Текст" title="Текст" aria-pressed={tool === 'text'} onclick={() => selected ? focusText() : newText()}>Т</button>
        <button type="button" aria-label="Перемещение"  title="Перемещение" aria-pressed={tool === 'pan'} onclick={() => chooseTool('pan')}>
          <svg viewBox="0 0 24 24"><path d="M12 2v20M2 12h20M9 5l3-3 3 3M9 19l3 3 3-3M5 9l-3 3 3 3M19 9l3 3-3 3"/></svg>
        </button>
        <button type="button" aria-label="Уменьшить" disabled={view?.zoom <= 1} onclick={() => zoomBy(1/1.5)}>−</button>
        <button type="button" class="percent" aria-label="Вписать изображение" onclick={fit}>{Math.round((view?.zoom ?? 1)*100)}%</button>
        <button type="button" aria-label="Увеличить" disabled={view?.zoom >= maxZoom} onclick={() => zoomBy(1.5)}>+</button>
        <button type="button" aria-label={history.at(-1)?.previous || layers.at(-1)?.box ? 'Отменить действие' : 'Отменить штрих'} title="Отменить действие" disabled={!history.length} onclick={undo}>
          <svg viewBox="0 0 24 24"><path d="M9 4 3 10l6 6M3 10h11q7 0 7 6v3"/></svg>
        </button>
        <button type="button" class="reset" onclick={reset}>Сброс</button>
      </fieldset>
    </footer>
  </div>
</dialog>

<style>
  dialog {
    position: fixed; inset: 0; width: 100%; height: 100dvh; max-width: none; max-height: none;
    padding: 0; border: 0; margin: 0; background: #09090b; color: #fafafa;
    overflow: hidden; overscroll-behavior: none; user-select: none; touch-action: none;
  }
  .editor {
    height: 100%; box-sizing: border-box; display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: auto 1fr auto;
    padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
    background: #18181b;
  }
  header, fieldset { display: flex; align-items: center; justify-content: center; gap: clamp(0px, 2vw - 6px, 10px); }
  header { gap: 8px; padding: 7px 10px; }
  span { min-width: 0; flex: 1; text-align: center; font-size: 13px; color: #aaaab2; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  button { border: none; border-radius: 12px; height: 44px; background: transparent; color: inherit; cursor: pointer; font: inherit; padding: 0 10px; }
  button:enabled:hover, button[aria-pressed=true] { background: #38383f; }
  button:disabled { opacity: .35; cursor: default; }
  .done, .done:enabled:hover { background: #fafafa; color: #18181b; font-weight: 600; padding: 0 16px; }
  .done:disabled { opacity: .8; }
  .stage { position: relative; overflow: hidden; background: #09090b; min-height: 0; }
  canvas { position: absolute; top: 0; left: 0; max-width: none; background: repeating-conic-gradient(#29292e 0 25%, #222226 0 50%) 0 0 / 20px 20px; }
  p { position: absolute; inset: 0 0 auto; pointer-events: none; text-align: center; background: #18181bdd; padding: 10px; }
  fieldset { margin: 0; border: 0; min-width: 0; padding: 9px 3px; }
  fieldset button { display: grid; place-items: center; padding: 0; width: 46px; font-size: 23px; }
  .percent { font-size: 12px; font-variant-numeric: tabular-nums; width: 54px; }
  .reset { font-size: 14px; width: 58px; }
  svg { width: 22px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
  svg.pen { stroke: #ff454d; }
  .selection { position: absolute; pointer-events: none; outline: 1px dashed white; box-shadow: 0 0 0 1px #0009; }
  .text-tools { flex-direction: column; padding: 6px 8px 0; gap: 4px; max-width: 500px; margin: auto; }
  .row { display: flex; align-items: center; justify-content: center; width: 100%; gap: 4px; }
  textarea, select { background: #29292e; border-radius: 10px; padding: 6px 8px; min-width: 0; }
  textarea { flex: 1; resize: none; line-height: 20px; user-select: text; }
  select { font-size: 14px; height: 38px; }
  input { flex: 1; min-width: 56px; accent-color: white; }
  i { width: 24px; height: 24px; border-radius: 50%; border: 1px solid #ffffff55; }
  [aria-pressed=true] i { outline: 2px solid white; outline-offset: 2px; }
  .finish-text { display: none; }
  @media (max-height: 480px) {
    footer:has(textarea:focus) {
      padding-bottom: 6px;
      .row:not(:first-child), .row button:not(.finish-text), fieldset:not(.text-tools) { display: none; }
      .finish-text { display: grid; }
    }
  }
</style>
