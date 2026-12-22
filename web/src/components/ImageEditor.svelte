<script>
  import { onMount } from 'svelte';
  import { fitView, imagePoint, maxZoom, moveView } from '../image-view.js';

  let { source, onsave, oncancel } = $props();
  let dialog, stage, canvas, bitmap, ctx;
  let view = $state.raw(null);
  let pan = $state(false), saving = $state(false), error = $state('');
  let strokes = $state.raw([]);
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
    for (const stroke of strokes) {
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
      // Первый палец мог начать штрих до касания второго.
      if (active) redraw();
      active = null;
      return;
    }
    if (pan) return;
    last = imagePoint(view, p);
    if (last.x < 0 || last.y < 0 || last.x >= bitmap.width || last.y >= bitmap.height) return;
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
    const after = gesture();
    const ratio = before.distance ? after.distance / before.distance : 1;
    view = moveView(view, before, after, view.zoom * ratio);
  }

  function end(event) {
    if (!pointers.delete(event.pointerId) || !active) return;
    const completed = event.type === 'pointerup';
    if (completed) draw(imagePoint(view, point(event)));
    finishStroke(completed);
  }

  function finishStroke(completed) {
    if (!active) return;
    // При изменении размера окна или потере захвата сохраняем уже нарисованную линию.
    if (completed || !active.dot) strokes = [...strokes, active];
    active = null;
    redraw();
  }

  function undo() {
    strokes = strokes.slice(0, -1);
    redraw();
  }

  function reset() {
    strokes = [];
    pan = false;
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
    if (!strokes.length) return cancel();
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
        error = 'После разметки файл превышает 100 МБ. Уберите часть штрихов или нажмите «Отмена», чтобы оставить исходник.';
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
      style:cursor={pan ? 'grab' : 'crosshair'}
      onpointerdown={down} onpointermove={move} onpointerup={end} onpointercancel={end}
      onlostpointercapture={end} oncontextmenu={event => event.preventDefault()}>
      <canvas bind:this={canvas} hidden={!view}
        style:width={view?.w + 'px'} style:height={view?.h + 'px'}
        style:transform={'translate(' + view?.x + 'px,' + view?.y + 'px)'}></canvas>
      {#if error || !view}<p role="status">{error || 'Загрузка…'}</p>{/if}
    </div>
    <fieldset disabled={!view || saving || !!active} aria-label="Инструменты">
      <button type="button" aria-label="Перо" title="Перо" aria-pressed={!pan} onclick={() => pan = false}>
        <svg viewBox="0 0 24 24" class="pen"><path d="M4 16 16 4q2-2 4 0t0 4L8 20l-5 1zM14 6l4 4"/></svg>
      </button>
      <button type="button" aria-label="Перемещение" title="Перемещение" aria-pressed={pan} onclick={() => pan = true}>
        <svg viewBox="0 0 24 24"><path d="M12 2v20M2 12h20M9 5l3-3 3 3M9 19l3 3 3-3M5 9l-3 3 3 3M19 9l3 3-3 3"/></svg>
      </button>
      <button type="button" aria-label="Уменьшить" disabled={view?.zoom <= 1} onclick={() => zoomBy(1/1.5)}>−</button>
      <button type="button" class="percent" aria-label="Вписать изображение" onclick={fit}>{Math.round((view?.zoom ?? 1)*100)}%</button>
      <button type="button" aria-label="Увеличить" disabled={view?.zoom >= maxZoom} onclick={() => zoomBy(1.5)}>+</button>
      <button type="button" aria-label="Отменить штрих" title="Отменить штрих" disabled={!strokes.length} onclick={undo}>
        <svg viewBox="0 0 24 24"><path d="M9 4 3 10l6 6M3 10h11q7 0 7 6v3"/></svg>
      </button>
      <button type="button" class="reset" onclick={reset}>Сброс</button>
    </fieldset>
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
</style>
