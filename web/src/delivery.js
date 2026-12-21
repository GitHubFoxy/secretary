export function deliveryError(error) {
  return error.disconnected || error.uncertain ? 'Не удалось подтвердить доставку. Проверьте историю перед повторной отправкой.' : error.message;
}

export function createDelivery({request, fetch, onChange, revoke, supportsOptimistic = () => false, supportsReceipts = () => false}) {
  const deliveries = new Map(), prepared = new Map(), active = new Set(), uncertain = new Map();
  let preparing = [];
  function update(items) { preparing = items; onChange(items); }
  async function submit(sessionId, key, prepare, beginDispatch) {
    if (active.has(key)) return false;
    if (uncertain.has(key) && (!uncertain.get(key) || !supportsReceipts())) throw Object.assign(new Error('Host не подтвердил безопасный повтор'), {uncertain:true});
    active.add(key);
    const previous = deliveries.get(sessionId) ?? Promise.resolve();
    let finish;
    const delivery = new Promise(resolve => { finish = resolve; });
    deliveries.set(sessionId, delivery);
    try {
      // Preparation can run concurrently; dispatch order is fixed per Session.
      const command = prepared.get(key) ?? {...await prepare(), type:'send', id:sessionId, clientMessageId:key};
      await previous;
      if (beginDispatch && !beginDispatch()) return false;
      prepared.set(key, command);
      const protectedSend = supportsReceipts();
      if (uncertain.has(key) && (!uncertain.get(key) || !protectedSend)) throw Object.assign(new Error('Host не подтвердил безопасный повтор'), {uncertain:true});
      try { await request(command, 30000); }
      catch (error) {
        if (error.disconnected || error.uncertain) uncertain.set(key, protectedSend);
        throw error;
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
  async function prepareAttachments(sent) {
    const results = await Promise.all(sent.images.map(image => image.ready));
    sent.images = sent.images.map((image, index) => ({...image, processing:false, error:results[index].error}));
    const failed = results.find(result => result.error);
    if (failed) throw new Error(failed.error);
    let offset = 0;
    const descriptions = results.map(result => {
      const start = offset; offset += result.frames.length;
      return result.description?.replace('Кадры по порядку:', `Кадры по порядку, начиная с изображения ${start + 1}:`);
    }).filter(Boolean);
    const uploaded = await Promise.all(results.map(async result => {
      if (!result.file) return null;
      const response = await fetch(`/files?name=${encodeURIComponent(result.file.name)}`, {method:'POST', headers:{'Content-Type':result.file.type || 'application/octet-stream'}, body:result.file, signal:AbortSignal.timeout(180000)});
      if (!response.ok) throw new Error(await response.text());
      return response.json();
    }));
    const files = uploaded.filter(Boolean);
    const frames = results.flatMap((result, index) => result.frames.map(frame => uploaded[index] ? {...frame, originalId:uploaded[index].id} : frame));
    if (JSON.stringify(frames).length > 29 * 1024 * 1024) throw new Error('Вложения слишком большие для отправки');
    return {text:[sent.text, ...descriptions].filter(Boolean).join('\n\n'), images:frames, files, immediate:sent.immediate};
  }
  async function send(sent) {
    if (active.has(sent.id)) return;
    const pending = {...sent, error:'', dispatching:false, cancellable:!sent.images.length && !sent.uncertain};
    update(preparing.some(item => item.id === sent.id)
      ? preparing.map(item => item.id === sent.id ? pending : item)
      : [...preparing, pending]);
    function beginDispatch() {
      if (!preparing.some(item => item.id === sent.id)) return false;
      update(preparing.map(item => item.id === sent.id ? {...pending, cancellable:false, dispatching:true} : item));
      return true;
    }
    try {
      if (!await submit(sent.sessionId, sent.id, () => prepareAttachments(sent), beginDispatch)) return;
      if (supportsOptimistic()) {
        update(preparing.map(item => item.id === sent.id ? {...pending, cancellable:false, acknowledged:true} : item));
        return;
      }
      update(preparing.filter(item => item.id !== sent.id));
      sent.images.forEach(image => { if (image.url) revoke(image.url); });
    } catch (err) {
      update(preparing.map(item => item.id === sent.id ? {...sent, error:deliveryError(err), uncertain:uncertain.has(sent.id), protectedSend:uncertain.get(sent.id)} : item));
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
  return {send, restore, retry, discard, submit, forget};
}
