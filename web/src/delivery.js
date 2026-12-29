export function deliveryError(error) {
  return error.disconnected || error.uncertain ? 'Не удалось подтвердить доставку. Проверьте историю перед повторной отправкой.' : error.message;
}

export function createDelivery({ready = true, request, fetch, onChange, revoke, supportsOptimistic = () => false, supportsReceipts = () => false}) {
  const deliveries = new Map(), prepared = new Map(), active = new Set(), uncertain = new Map();
  const uploads = new Map();
  let preparing = [], resume, waiting;
  function setReady(value) {
    ready = value;
    if (ready) {
      resume?.();
      resume = undefined;
    }
  }
  function untilReady() {
    if (!resume) waiting = new Promise(resolve => { resume = resolve; });
    return waiting;
  }
  function update(items) { preparing = items; onChange(items); }
  async function submit(sessionId, key, prepare, beginDispatch, {live = false, cancelled = () => false} = {}) {
    if (active.has(key)) return false;
    active.add(key);
    const previous = deliveries.get(sessionId) ?? Promise.resolve();
    let finish;
    const delivery = new Promise(resolve => { finish = resolve; });
    deliveries.set(sessionId, delivery);
    try {
      // Preparation can run concurrently; dispatch order is fixed per Session.
      let command = prepared.get(key);
      if (!command) {
        while (!live && !ready) await untilReady();
        if (cancelled()) return false;
        const controller = new AbortController();
        uploads.set(key, controller);
        try {
          // Local codecs may not support abort. Stop waiting without releasing a send.
          const aborted = new Promise(resolve => controller.signal.addEventListener('abort', () => resolve(null), {once:true}));
          const work = prepare(controller.signal);
          const result = await (work?.then ? Promise.race([work, aborted]) : work);
          if (controller.signal.aborted) return false;
          command = {...result, type:'send', id:sessionId, clientMessageId:key};
        } finally { uploads.delete(key); }
      }
      await previous;
      for (;;) {
        while (!live && !ready) await untilReady();
        if (cancelled()) return false;
        const protectedSend = supportsReceipts();
        if (uncertain.has(key) && (!uncertain.get(key) || !protectedSend)) throw Object.assign(new Error('Host не подтвердил безопасный повтор'), {uncertain:true});
        if (beginDispatch && !beginDispatch()) return false;
        prepared.set(key, command);
        try {
          await request(command, 30000);
          break;
        } catch (error) {
          if (error.disconnected || error.uncertain) uncertain.set(key, protectedSend);
          if (live || !error.disconnected || !protectedSend || ready) throw error;
        }
      }
      prepared.delete(key);
      uncertain.delete(key);
      return true;
    } finally {
      await previous;
      finish();
      active.delete(key);
      if (deliveries.get(sessionId) === delivery) deliveries.delete(sessionId);
    }
  }
  async function prepareAttachments(sent, progress, signal) {
    sent.images = sent.images.map(image => image.error && image.prepare
      ? {...image, error:'', processing:true, ready:image.prepare()} : image);
    if (sent.transcribe) {
      sent.text = await sent.transcribe();
      delete sent.transcribe;
    }
    const results = await Promise.all(sent.images.map(image => image.ready));
    sent.images = sent.images.map((image, index) => ({...image, processing:false, error:results[index].error}));
    const failed = results.find(result => result.error);
    if (failed) throw new Error(failed.error);
    let offset = 0;
    const descriptions = results.map(result => {
      const start = offset; offset += result.frames.length;
      return result.description?.replace('Кадры по порядку:', `Кадры по порядку, начиная с изображения ${start + 1}:`);
    }).filter(Boolean);
    if (results.length) progress?.();
    signal?.throwIfAborted();
    const attempts = await Promise.allSettled(results.map(async ({file}, index) => {
      const image = sent.images[index];
      if (!file || image.uploaded) return;
      try {
        const response = await fetch(`/files?name=${encodeURIComponent(file.name)}`, {method:'POST', headers:{'Content-Type':file.type || 'application/octet-stream'}, body:file, signal:signal ? AbortSignal.any([signal, AbortSignal.timeout(180000)]) : AbortSignal.timeout(180000)});
        if (!response.ok) throw new Error(await response.text() || `HTTP ${response.status}`);
        const uploaded = await response.json();
        sent.images[index] = {...image, uploaded};
        progress?.();
      } catch (error) {
        throw new Error(`Не удалось загрузить ${file.name}. ${error.message}`);
      }
    }));
    const failure = attempts.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    const uploaded = sent.images.map(image => image.uploaded);
    const files = uploaded.filter(Boolean);
    const frames = results.flatMap((result, index) => result.frames.map(frame => uploaded[index] ? {...frame, originalId:uploaded[index].id} : frame));
    if (JSON.stringify(frames).length > 29 * 1024 * 1024) throw new Error('Вложения слишком большие для отправки');
    return {...(sent.mode ? {mode:sent.mode} : {}), ...(sent.draftId ? {draftId:sent.draftId} : {}), text:[sent.text, ...descriptions].filter(Boolean).join('\n\n'), images:frames, files, immediate:sent.immediate};
  }
  async function send(sent) {
    if (active.has(sent.id)) return;
    const pending = {...sent, uploadedCount:undefined, error:'', dispatching:false, cancellable:!sent.uncertain};
    update(preparing.some(item => item.id === sent.id)
      ? preparing.map(item => item.id === sent.id ? pending : item)
      : [...preparing, pending]);
    function progress() {
      const uploadedCount = pending.images.filter(image => image.uploaded).length;
      update(preparing.map(item => item.id === pending.id ? {...item, images:pending.images, uploadedCount} : item));
    }
    function beginDispatch() {
      update(preparing.map(item => item.id === sent.id ? {...pending, cancellable:false, dispatching:true} : item));
      return true;
    }
    try {
      if (!await submit(sent.sessionId, sent.id, signal => prepareAttachments(pending, progress, signal), beginDispatch, {cancelled:() => !preparing.some(item => item.id === sent.id)})) return;
      if (supportsOptimistic()) {
        update(preparing.map(item => item.id === sent.id ? {...pending, cancellable:false, acknowledged:true} : item));
        return;
      }
      update(preparing.filter(item => item.id !== sent.id));
      sent.images.forEach(image => { if (image.url) revoke(image.url); });
    } catch (err) {
      update(preparing.map(item => item.id === sent.id ? {...pending, cancellable:false, error:deliveryError(err), uncertain:uncertain.has(sent.id), protectedSend:uncertain.get(sent.id)} : item));
    }
  }
  function forget(key) { uploads.get(key)?.abort(); prepared.delete(key); uncertain.delete(key); }
  function restore(id) {
    const item = preparing.find(entry => entry.id === id);
    if (item && !item.uncertain && !active.has(id)) { forget(id); update(preparing.filter(entry => entry.id !== id)); return item; }
  }
  function discard(id) {
    const item = preparing.find(entry => entry.id === id);
    if (!item || (active.has(id) && !item.cancellable)) return;
    forget(id);
    update(preparing.filter(entry => entry.id !== id));
    item.images.forEach(image => { if (image.url) revoke(image.url); });
  }
  function retry(id) {
    const item = preparing.find(entry => entry.id === id && entry.error);
    if (item) return send(item);
  }
  return {setReady, send, restore, retry, discard, submit, forget, prepareAttachments};
}
