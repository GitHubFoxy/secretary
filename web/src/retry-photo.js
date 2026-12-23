const retryKey = (host, session, id) => JSON.stringify(['retry-photo', host, session, id]);

export function photoRetried(host, session, id) {
  try { return sessionStorage.getItem(retryKey(host, session, id)) === 'sent'; }
  catch { return false; }
}

// One explicit replacement per cancelled message in this tab. A lost ACK must
// not turn the next click into another new send, even after reloading the chat.
export async function retryCancelledPhoto(delivery, host, session, source, cancelled, storage = sessionStorage) {
  if (!host || cancelled() || source?.kind !== 'cancelled' || source.canRetryPhoto !== true ||
      !source.clientMessageId || !source.retryPhotoId || source.report || !source.images?.length ||
      source.images.some(image => !image.data || image.video)) {
    throw new Error('Сообщение недоступно для повтора');
  }
  const key = retryKey(host, session, source.clientMessageId);
  const saved = storage.getItem(key);
  if (saved === 'sent') return true;
  const id = source.retryPhotoId;
  storage.setItem(key, id);
  const {text, images, files = []} = source;
  try {
    // A one-shot dispatch must not wait for a reconnect or resend on disconnect.
    const sent = await delivery.submit(session, id, () => ({text, images, files, immediate:false}),
      undefined, {live:true, cancelled});
    if (sent) storage.setItem(key, 'sent');
    return sent;
  } catch (error) {
    delivery.forget(id);
    throw error;
  }
}
