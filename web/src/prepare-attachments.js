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

export function createAttachmentPreparer({uploadScope, uploadHost, fetch, isReady}) {
  return async function prepareAttachments(sent, onProgress, cancelled = () => false, signal) {
    function progress() {
      onProgress?.({images:sent.images, uploadedCount:sent.images.filter(image => image.uploaded).length});
    }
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
    if (results.length) progress();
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
        if (!isReady() || scope !== uploadScope() || host !== uploadHost()) throw new Error('Подключение изменилось. Нажмите «Повторить».');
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
          progress();
          return;
        } catch (error) {
          signal?.throwIfAborted();
          const network = error instanceof TypeError || error.name === 'TimeoutError' || error instanceof SyntaxError;
          if (network && scope && attempt === 0 && isReady() && !cancelled()) {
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
  };
}
