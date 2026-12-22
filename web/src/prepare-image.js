export async function prepareImage(file) {
  let worker, timer;
  const failure = 'Не удалось обработать изображение. Выберите другой формат.';
  try {
    try { worker = new Worker(new URL('./prepare-image-worker.js', import.meta.url), {type:'module'}); }
    catch { throw new Error(failure); }
    return await new Promise((resolve, reject) => {
      const fail = () => reject(new Error(failure));
      timer = setTimeout(fail, 30000);
      worker.onmessage = ({data}) => {
        if (data.error) reject(new Error(data.error));
        else resolve(data);
      };
      worker.onerror = worker.onmessageerror = fail;
      worker.postMessage(file);
    });
  } finally {
    clearTimeout(timer);
    worker?.terminate();
  }
}
