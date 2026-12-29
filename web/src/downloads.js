import { writable } from 'svelte/store';

export function active(item) {
  return item.status === 'running' || item.status === 'pending';
}

const blobBudget = 100 * 1024 * 1024;

export function createDownloads(fetch, native, open, methods) {
  const legacy = native && methods && !['begin','write','finish','abort'].every(name => methods.includes(name));
  let reserved = 0;
  const transfers = writable([]);
  const controllers = new Map();
  function update(id, change) {
    transfers.update(rows => rows.map(row => row.id === id ? {...row, ...change} : row));
  }
  async function start(file) {
    if (controllers.has(file.id)) return open();
    const id = file.id;
    const controller = new AbortController();
    const { signal } = controller;
    controllers.set(id, controller);
    const item = {id, name:file.name, size:file.size, progress:0, status:'running'};
    transfers.update(rows => [item, ...rows.filter(row => row.id !== id && active(row)).concat(
      rows.filter(row => row.id !== id && !active(row)).slice(0,49))]);
    let target, output, allocation = 0;
    try {
      if (!/^[a-z0-9-]+$/i.test(id) || !file.name || /^\.{1,2}$|[\\/\x00-\x1f]/.test(file.name)) throw Error('Недопустимый путь');
      if (!Number.isSafeInteger(file.size) || file.size < 0) throw Error('Размер файла неизвестен');
      if (!native) {
        if (file.size > blobBudget - reserved) {
          if (!globalThis.showSaveFilePicker)
            return update(id, {status:'failed', error:'Лимит браузера — 100 МБ одновременно. Выберите браузер с сохранением на диск.'});
          const handle = await showSaveFilePicker({suggestedName:file.name});
          output = await handle.createWritable();
        } else {
          allocation = file.size;
          reserved += allocation;
        }
      }
      signal.throwIfAborted();
      const response = await fetch(`/files/${id}/${encodeURIComponent(file.name)}?download`, {
        signal, redirect:'error', credentials:'same-origin', cache:'no-store',
      });
      if (response.status !== 200 || !response.body || !/^attachment\b/i.test(response.headers.get('Content-Disposition') || ''))
        throw Error('Файл недоступен');
      const length = response.headers.get('Content-Length');
      const size = length === null ? file.size : Number(length);
      if (!Number.isSafeInteger(size) || size < 0 || size !== file.size) throw Error('Размер файла изменился');
      let progress = 0, last = 0;
      const reader = response.body.getReader();
      signal.addEventListener('abort', () => reader.cancel().catch(() => {}), {once:true});
      async function read() {
        const {done, value} = await reader.read();
        signal.throwIfAborted();
        if (done) {
          if (progress !== size) throw Error('Передача прервана');
          return;
        }
        progress += value.byteLength;
        if (progress > size) throw Error('Размер файла изменился');
        if (performance.now() - last >= 100) {
          last = performance.now();
          update(id, {progress});
        }
        return value;
      }
      if (output) {
        for (let chunk; (chunk = await read());) await output.write(chunk);
        signal.throwIfAborted();
        update(id, {status:'saving', progress:size});
        await output.close();
        update(id, {status:'complete', progress:size});
      } else if (native) {
        target = (await native.begin({name:file.name, size})).id;
        for (let chunk; (chunk = await read());) {
          for (let offset = 0; offset < chunk.length; offset += 128 * 1024) {
            const data = await base64(chunk.subarray(offset, offset + 128 * 1024));
            signal.throwIfAborted();
            await native.write({id:target, data});
          }
        }
        signal.throwIfAborted();
        update(id, {status:'saving', progress:size});
        await native.finish({id:target});
        target = null;
        transfers.update(rows => rows.filter(row => row.id !== id));
      } else {
        const stream = new ReadableStream({
          async pull(output) {
            const bytes = await read();
            if (bytes) output.enqueue(bytes);
            else output.close();
          },
        });
        const blob = await new Response(stream).blob();
        signal.throwIfAborted();
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = file.name;
        link.click();
        setTimeout(() => { URL.revokeObjectURL(link.href); reserved -= size; }, 1000);
        allocation = 0;
        update(id, {status:'complete', progress:size});
      }
    } catch (error) {
      const cancelled = signal.aborted || error.name === 'AbortError';
      controller.abort();
      if (target || output) {
        try { if (output) await output.abort(); else await native.abort({id:target}); }
        catch { return update(id, {status:'failed', error:'Не удалось удалить временный файл'}); }
      }
      if (cancelled) transfers.update(rows => rows.filter(row => row.id !== id));
      else update(id, {status:'failed', error:error.code === 'UNIMPLEMENTED' ? 'Обновите приложение для скачивания' : 'Не удалось скачать файл'});
    } finally { reserved -= allocation; controllers.delete(id); }
  }
  return {subscribe:transfers.subscribe, start, open, native, legacy,
    cancel:id => controllers.get(id)?.abort(),
    cancelAll:() => controllers.forEach(controller => controller.abort()),
    busy:() => controllers.size > 0};
}

function base64(chunk) {
  if (chunk.toBase64) return chunk.toBase64();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(new Blob([chunk]));
  });
}
