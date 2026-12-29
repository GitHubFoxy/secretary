export function deliveryError(error) {
  return error.disconnected || error.uncertain ? 'Не удалось подтвердить доставку. Проверьте историю перед повторной отправкой.' : error.message;
}

export function createDelivery({ready = true, lookup, uploadScope = () => undefined, request, fetch, onChange, revoke, supportsOptimistic = () => false, supportsReceipts = () => false}) {
  const deliveries = new Map(), prepared = new Map(), active = new Set(), uncertain = new Map();
  let preparing = [], resume, waiting;
  function setReady(value) {
    ready = value;
    if (ready) {
      resume?.();
      resume = undefined;
      if (lookup) for (const item of preparing) {
        if (item.uncertain && !active.has(item.id)) reconcile(item);
      }
    }
  }
  async function reconcile(item) {
    try {
      if (await lookup(item.sessionId, item.id) && preparing.includes(item)) discard(item.id);
    } catch { /* Leave the message intact until the next connection. */ }
  }
  function untilReady() {
    if (!resume) waiting = new Promise(resolve => { resume = resolve; });
    return waiting;
  }
  function update(items) { preparing = items; onChange(items); }
  async function submit(sessionId, key, prepare, beginDispatch, {live = false, cancelled = () => false, reconciled} = {}) {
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
        command = {...await prepare(), type:'send', id:sessionId, clientMessageId:key};
      }
      await previous;
      let lost;
      for (;;) {
        while (!live && !ready) await untilReady();
        if (cancelled()) return false;
        if (lookup && !live && uncertain.has(key)) {
          let received;
          try { received = await lookup(sessionId, key); }
          catch (error) {
            if (error.disconnected && !ready) continue;
            throw Object.assign(new Error('Не удалось проверить квитанцию Host'), {uncertain:true});
          }
          if (cancelled()) return false;
          if (received === true) {
            forget(key);
            reconciled?.();
            return true;
          }
          // A negative lookup is not permission to automatically repeat an action.
          if (lost) throw lost;
          if (!ready) continue;
        }
        if (command.uploadScope) {
          if (command.uploadScope !== uploadScope()) throw new Error('Изменился доступ к загрузке.');
          // A paired cookie can change while the original socket remains open.
          const check = await fetch('/files', {method:'HEAD', headers:{'X-Upload-Scope':command.uploadScope},
            cache:'no-store', redirect:'error', signal:AbortSignal.timeout(15000)})
            .catch(() => { throw new Error('Не удалось проверить доступ к загрузке. Нажмите «Повторить».'); });
          if (cancelled()) return false;
          if (!ready && !live) continue;
          if (check.status !== 204 || command.uploadScope !== uploadScope()) throw new Error('Проверьте доступ к Host.');
        }
        const protectedSend = supportsReceipts();
        if (uncertain.has(key) && (!uncertain.get(key) || !protectedSend)) throw Object.assign(new Error('Host не подтвердил безопасный повтор'), {uncertain:true});
        if (beginDispatch && !beginDispatch()) return false;
        prepared.set(key, command);
        try {
          await request(command, 30000);
          break;
        } catch (error) {
          if (error.disconnected || error.uncertain) uncertain.set(key, protectedSend);
          if (lookup && !live && (error.disconnected || error.uncertain)) {
            lost = error;
            continue;
          }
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
  async function prepareAttachments(sent, progress, cancelled = () => false) {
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
    const scope = uploadScope();
    const attempts = await Promise.allSettled(results.map(async ({file}, index) => {
      const image = sent.images[index];
      if (sent.remote || !file) return;
      if (image.uploadScope && image.uploadScope !== scope) throw new Error('Изменился доступ к загрузке.');
      if (image.uploaded) return;
      const headers = {'Content-Type':file.type || 'application/octet-stream'};
      if (scope) {
        image.uploadScope = scope;
        image.uploadId ??= crypto.randomUUID();
        headers['X-Upload-Id'] = image.uploadId;
        headers['X-Upload-Size'] = String(file.size);
        headers['X-Upload-Scope'] = scope;
      }
      for (let attempt = 0; ; attempt++) {
        if (cancelled()) return;
        if (!ready || scope !== uploadScope()) throw new Error('Подключение изменилось. Нажмите «Повторить».');
        try {
          const response = await fetch(`/files?name=${encodeURIComponent(file.name)}`, {
            method:'POST', headers, body:file, redirect:'error', signal:AbortSignal.timeout(180000),
          });
          if ([401,403].includes(response.status)) throw new Error('Проверьте доступ к Host.');
          if (!response.ok) throw new Error(await response.text() || `HTTP ${response.status}`);
          const uploaded = await response.json();
          if (!uploaded?.id || (scope && (!uploaded.file || uploaded.size !== file.size)))
            throw new Error('Host не подтвердил загрузку.');
          sent.images[index] = {...image, uploaded};
          progress?.();
          return;
        } catch (error) {
          const network = error instanceof TypeError || error.name === 'TimeoutError' || error instanceof SyntaxError;
          if (network && scope && attempt === 0 && ready && !cancelled()) {
            await new Promise(resolve => setTimeout(resolve, 600));
            continue;
          }
          const reason = network ? 'Нет ответа от сервера загрузки. Нажмите «Повторить».' : error.message;
          throw new Error(`Не удалось загрузить ${file.name}. ${reason}`);
        }
      }
    }));
    const failure = attempts.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    const uploaded = sent.remote ? [] : sent.images.map(image => image.uploaded);
    const files = uploaded.filter(Boolean);
    const frames = results.flatMap((result, index) => result.frames.map(frame => uploaded[index] ? {...frame, originalId:uploaded[index].id} : frame));
    if (JSON.stringify(frames).length > 29 * 1024 * 1024) throw new Error('Вложения слишком большие для отправки');
    return {...(files.length && scope ? {uploadScope:scope} : {}), ...(sent.mode ? {mode:sent.mode} : {}), ...(sent.draftId ? {draftId:sent.draftId} : {}), text:[sent.text, ...descriptions].filter(Boolean).join('\n\n'), images:frames, files, immediate:sent.immediate};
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
    let matched = false;
    const cancelled = () => !preparing.some(item => item.id === sent.id);
    try {
      if (!await submit(sent.sessionId, sent.id, () => prepareAttachments(pending, progress, cancelled), beginDispatch, {cancelled, reconciled:() => { matched = true; }})) return;
      if (!matched && supportsOptimistic()) {
        update(preparing.map(item => item.id === sent.id ? {...pending, cancellable:false, acknowledged:true} : item));
        return;
      }
      update(preparing.filter(item => item.id !== sent.id));
      sent.images.forEach(image => { if (image.url) revoke(image.url); });
    } catch (err) {
      update(preparing.map(item => item.id === sent.id ? {...pending, cancellable:false, error:deliveryError(err), uncertain:uncertain.has(sent.id), protectedSend:uncertain.get(sent.id)} : item));
    }
  }
  function forget(key) { prepared.delete(key); uncertain.delete(key); }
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
