import {receiptChecks} from './receipt-checks.js';

const uploadBackoff = [600, 1200];
const maxUploadWait = 5000;

function retryAfter(response) {
  const value = response.headers?.get('Retry-After')?.trim();
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Date.now() + Number(value) * 1000;
  const date = Date.parse(value);
  if (!Number.isFinite(date)) return 0;
  const server = Date.parse(response.headers.get('Date'));
  return Number.isFinite(server) ? Date.now() + Math.max(0, date - server) : date;
}

function waitUpload(ms, signal) {
  return new Promise(resolve => {
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    }
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, {once:true});
  });
}

function checkFrameSize(frames) {
  if (JSON.stringify(frames).length > 29 * 1024 * 1024) throw new Error('Вложения после кодирования превышают 29 МБ. Уменьшите размер или количество файлов.');
}

export function deliveryError(error) {
  return error.disconnected || error.uncertain ? 'Не удалось подтвердить доставку. Проверьте историю перед повторной отправкой.' : error.message;
}

export function createDelivery({ready = true, lookup, confirmRequest, onRestored, recoveryScope, delays, uploadHost = () => undefined, uploadScope = () => undefined, request, fetch, onChange, revoke, supportsOptimistic = () => false, supportsReceipts = () => false}) {
  const deliveries = new Map(), prepared = new Map(), active = new Set(), uncertain = new Map();
  const uploads = new Map();
  let preparing = [], resume, waiting;
  // A new socket cannot rely on the previous socket's write order. Keep the
  // original positions until receipt checks settle or the exact writes resume.
  const interrupted = new Map();
  function release(id) {
    interrupted.get(id)?.resolve();
    interrupted.delete(id);
  }
  function canReplay(item) {
    return item && !item.immediate && item.sessionId===1 && prepared.has(item.id);
  }
  const checks = receiptChecks({
    scope:() => ready && supportsReceipts() && recoveryScope?.(), lookup, delays, confirm, onRestored,
    retry(id) {
      const item = preparing.find(row=>row.id===id);
      if (!item?.checking || !canReplay(item) || active.has(id) || !uncertain.get(id)) return false;
      send(item);
      return true;
    },
    failed(id) {
      release(id);
      update(preparing.map(row=>row.id===id && row.checking
        ? {...row, checking:false, error:'Host не подтвердил приём. Проверьте подключение.'} : row));
    },
  });
  function confirm(session,id) {
    const item = preparing.find(row=>row.id===id && row.sessionId===session);
    if (!item || !(item.dispatching || item.uncertain || item.checking || item.acknowledged)) return;
    confirmRequest?.(session,id);
    forget(id);
    update(preparing.filter(row=>row!==item));
    item.images.forEach(image=>{ if (image.url) revoke(image.url); });
  }
  let connectionEpoch = 0;
  function setReady(value) {
    if (!value) {
      connectionEpoch++;
      for (const item of preparing) {
        // Without a lookup endpoint, submit itself retries the protected write.
        const inlineRetry = !lookup && supportsReceipts() && active.has(item.id);
        if (!canReplay(item) || !(checks.has(item.id) || inlineRetry) || interrupted.has(item.id) ||
            !(item.dispatching || item.checking)) continue;
        let resolve;
        const promise = new Promise(done => { resolve = done; });
        interrupted.set(item.id,{promise,resolve,scope:recoveryScope?.()});
      }
    }
    ready = value;
    if (ready) {
      for (const [id,entry] of interrupted)
        if (!supportsReceipts() || entry.scope !== recoveryScope?.()) release(id);
      resume?.();
      resume = undefined;
      checks.wake();
      if (lookup) for (const item of preparing) {
        if (item.uncertain && !checks.has(item.id) && !active.has(item.id)) reconcile(item);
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
  async function submit(sessionId, key, prepare, beginDispatch, {live = false, androidRegistration, cancelled = () => false, reconciled} = {}) {
    if (active.has(key)) return false;
    active.add(key);
    // A grant belongs to the first live dispatch only. Never cache it with the retry payload.
    if (!ready || deliveries.has(sessionId) || prepared.has(key)) androidRegistration = undefined;
    const socket = connectionEpoch;
    const controller = new AbortController();
    uploads.set(key, controller);
    const replay = interrupted.has(key);
    const previous = replay ? Promise.resolve() : deliveries.get(sessionId) ?? Promise.resolve();
    let finish;
    const delivery = new Promise(resolve => { finish = resolve; });
    if (!replay) deliveries.set(sessionId, delivery);
    try {
      // Preparation can run concurrently; dispatch order is fixed per Session.
      const saved = prepared.get(key);
      const host = saved ? saved.host : uploadHost();
      let command = saved?.command;
      if (!command) {
        while (!live && !ready) await untilReady();
        if (cancelled()) return false;
        // Local codecs may not support abort. Stop waiting without releasing a send.
        const aborted = new Promise(resolve => controller.signal.addEventListener('abort', () => resolve(null), {once:true}));
        const work = prepare(controller.signal);
        const result = await (work?.then ? Promise.race([work, aborted]) : work);
        if (controller.signal.aborted) return false;
        command = {...result, type:'send', id:sessionId, clientMessageId:key};
        if (reconciled && recoveryScope?.() && supportsReceipts()) command.receiptScope = uploadScope();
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
          if (checks.has(key) && received !== false) throw Object.assign(new Error('Нет квитанции'), {uncertain:true});
          if (!ready) continue;
        }
        if (command.receiptScope && (command.receiptScope !== uploadScope() || !recoveryScope?.()))
          throw new Error('Изменился доступ к чату.');
        const scope = command.uploadScope || (checks.has(key) && uncertain.has(key) ? uploadScope() : undefined);
        if (scope) {
          if (scope !== uploadScope() || host !== uploadHost()) throw new Error('Изменился доступ к загрузке.');
          // A paired cookie can change while the original socket remains open.
          const check = await fetch('/files', {method:'HEAD', headers:{'X-Upload-Scope':scope},
            cache:'no-store', redirect:'error', signal:AbortSignal.timeout(15000)})
            .catch(() => { throw new Error('Не удалось проверить доступ к загрузке. Нажмите «Повторить».'); });
          if (cancelled()) return false;
          if (!ready && !live) continue;
          if (check.status !== 204 || scope !== uploadScope() || host !== uploadHost()) throw new Error('Проверьте доступ к Host.');
        }
        // A reconnect during lookup or HEAD can interrupt an earlier write.
        const first = !live && interrupted.size && preparing.find(item =>
          item.sessionId === sessionId && interrupted.has(item.id));
        if (first && first.id !== key) {
          await interrupted.get(first.id).promise;
          continue;
        }
        const protectedSend = supportsReceipts();
        if (uncertain.has(key) && (!uncertain.get(key) || !protectedSend)) throw Object.assign(new Error('Host не подтвердил безопасный повтор'), {uncertain:true});
        if (beginDispatch && !beginDispatch()) return false;
        // WebSocket writes are synchronous and ordered. On receipt-aware Hosts only
        // the write needs serialization, each message still awaits its own ACK.
        if (protectedSend && !live) finish();
        release(key);
        prepared.set(key, {command, host});
        try {
          const frame = androidRegistration && socket === connectionEpoch ? {...command, androidRegistration} : command;
          androidRegistration = undefined;
          await request(frame, 30000, checks.has(key) ? () => {
            confirm(sessionId,key);
            void lookup(sessionId,key).catch(()=>{});
          } : undefined);
          release(key);
          checks.forget(key);
          break;
        } catch (error) {
          if (cancelled()) return false;
          if (error.nodeImagesRejected) uncertain.delete(key);
          else if (error.disconnected || error.uncertain) uncertain.set(key, protectedSend);
          if (checks.has(key)) throw error;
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
      uploads.delete(key);
      active.delete(key);
      if (deliveries.get(sessionId) === delivery) deliveries.delete(sessionId);
    }
  }
  async function prepareAttachments(sent, progress, cancelled = () => false, signal) {
    const scope = uploadScope(), host = uploadHost();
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
    if (!sent.remote) checkFrameSize(results.flatMap(result => result.frames));
    let offset = 0;
    const descriptions = results.map(result => {
      const start = offset; offset += result.frames.length;
      return result.description?.replace('Кадры по порядку:', `Кадры по порядку, начиная с изображения ${start + 1}:`);
    }).filter(Boolean);
    if (results.length) progress?.();
    let denied = false;
    const attempts = await Promise.allSettled(results.map(async ({file}, index) => {
      const image = sent.images[index];
      if (sent.remote || !file) return;
      if (image.uploadScope && (image.uploadScope !== scope || image.uploadHost !== host)) throw new Error('Изменился доступ к загрузке.');
      if (image.uploaded) return;
      const headers = {'Content-Type':file.type || 'application/octet-stream'};
      if (scope) {
        image.uploadScope = scope;
        image.uploadHost = host;
        image.uploadId ??= crypto.randomUUID();
        headers['X-Upload-Id'] = image.uploadId;
        headers['X-Upload-Size'] = String(file.size);
        headers['X-Upload-Scope'] = scope;
      }
      let attempt = 0;
      for (;;) {
        if (cancelled()) return;
        signal?.throwIfAborted();
        if (image.retryAt > Date.now()) {
          const remaining = image.retryAt - Date.now();
          if (remaining > maxUploadWait) throw new Error('Host временно недоступен. Повторите загрузку позже.');
          await waitUpload(remaining, signal);
          continue;
        }
        if (denied) throw new Error('Проверьте доступ к Host.');
        if (!ready || scope !== uploadScope() || host !== uploadHost()) throw new Error('Подключение изменилось. Нажмите «Повторить».');
        try {
          const response = await fetch(`/files?name=${encodeURIComponent(file.name)}`, {
            method:'POST', headers, body:file, redirect:'error', signal:signal ? AbortSignal.any([signal, AbortSignal.timeout(180000)]) : AbortSignal.timeout(180000),
          });
          if ([401,403].includes(response.status)) {
            denied = true;
            throw new Error('Проверьте доступ к Host.');
          }
          if (response.status === 503 && scope) {
            image.retryAt = retryAfter(response);
            if (attempt >= uploadBackoff.length || image.retryAt - Date.now() > maxUploadWait)
              throw new Error('Host временно недоступен. Повторите загрузку позже.');
            image.retryAt = Math.max(image.retryAt, Date.now() + uploadBackoff[attempt++]);
            continue;
          }
          if (!response.ok) throw new Error(await response.text() || `HTTP ${response.status}`);
          const uploaded = await response.json();
          if (!uploaded?.id || (scope && (!uploaded.file || uploaded.size !== file.size)))
            throw new Error('Host не подтвердил загрузку.');
          sent.images[index] = {...image, uploaded};
          progress?.();
          return;
        } catch (error) {
          signal?.throwIfAborted();
          const network = error instanceof TypeError || error.name === 'TimeoutError' || error instanceof SyntaxError;
          if (network && scope && attempt === 0 && ready && !cancelled()) {
            await waitUpload(uploadBackoff[attempt++], signal);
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
    checkFrameSize(frames);
    return {...(files.length && scope ? {uploadScope:scope} : {}), ...(sent.mode ? {mode:sent.mode} : {}), ...(sent.draftId ? {draftId:sent.draftId} : {}), text:[sent.text, ...descriptions].filter(Boolean).join('\n\n'), images:frames, files, immediate:sent.immediate};
  }
  async function send(sent, androidRegistration) {
    if (active.has(sent.id)) return;
    const pending = {...sent, checking:false, uploadedCount:undefined, error:'', dispatching:false, cancellable:!sent.uncertain};
    update(preparing.some(item => item.id === sent.id)
      ? preparing.map(item => item.id === sent.id ? pending : item)
      : [...preparing, pending]);
    function progress() {
      const uploadedCount = pending.images.filter(image => image.uploaded).length;
      update(preparing.map(item => item.id === pending.id ? {...item, images:pending.images, uploadedCount} : item));
    }
    function beginDispatch() {
      if (supportsReceipts()) checks.track(sent.sessionId,sent.id);
      update(preparing.map(item => item.id === sent.id ? {...pending, cancellable:false, dispatching:true} : item));
      return true;
    }
    let matched = false;
    const cancelled = () => !preparing.some(item => item.id === sent.id);
    try {
      if (!await submit(sent.sessionId, sent.id, signal => prepareAttachments(pending, progress, cancelled, signal), beginDispatch, {androidRegistration, cancelled, reconciled:() => { matched = true; }})) return;
      if (cancelled()) return;
      if (!matched && supportsOptimistic()) {
        update(preparing.map(item => item.id === sent.id ? {...pending, cancellable:false, acknowledged:true} : item));
        return;
      }
      update(preparing.filter(item => item.id !== sent.id));
      sent.images.forEach(image => { if (image.url) revoke(image.url); });
    } catch (err) {
      if (cancelled()) return;
      if (checks.has(sent.id) && (err.uncertain || err.disconnected)) {
        update(preparing.map(item=>item.id===sent.id
          ? {...pending, checking:true, uncertain:true, protectedSend:uncertain.get(sent.id), cancellable:false} : item));
        checks.delayed(sent.id);
        return;
      }
      release(sent.id);
      checks.forget(sent.id);
      update(preparing.map(item => item.id === sent.id ? {...pending, cancellable:false, error:deliveryError(err), uncertain:uncertain.has(sent.id), protectedSend:uncertain.get(sent.id)} : item));
    }
  }
  function forget(key) { uploads.get(key)?.abort(); release(key); checks.forget(key); prepared.delete(key); uncertain.delete(key); }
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
  return {setReady, confirm, wake:checks.wake, dismissRestored:checks.dismissRestored, send, restore, retry, discard, submit, forget, prepareAttachments};
}
