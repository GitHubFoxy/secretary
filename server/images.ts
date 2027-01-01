import { maxPhotos, photoLimit } from './attachment-limits.js';

export type Image = { type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string; originalId?: string; video?: { seconds: number; time: number; note?: boolean } };

export function validateImages(value: unknown): Image[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 63) throw new Error('Можно прикрепить не более 63 изображений');
  if (value.filter(image => !image?.video).length > maxPhotos) throw new Error(photoLimit);
  return value.map(image => {
    if (!image || typeof image.data !== 'string' || image.data.length > 7_000_000 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(image.data)) throw new Error('Некорректное или слишком большое изображение (максимум 5 МБ)');
    const b = Buffer.from(image.data, 'base64');
    if (b.length > 5 * 1024 * 1024) throw new Error('Изображение превышает 5 МБ');
    const type = b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? 'image/png' : b.subarray(0, 3).equals(Buffer.from([255,216,255])) ? 'image/jpeg' : ['GIF87a','GIF89a'].includes(b.subarray(0, 6).toString()) ? 'image/gif' : b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP' ? 'image/webp' : null;
    if (!type || image.type !== type) throw new Error('Поддерживаются только PNG, JPEG, GIF и WebP');
    if (image.video !== undefined && (!image.video || !Number.isFinite(image.video.seconds) || image.video.seconds <= 0 || image.video.seconds > 60 || !Number.isInteger(image.video.time) || image.video.time < 0 || image.video.time >= image.video.seconds)) throw new Error('Некорректное время кадра');
    if (image.video?.note !== undefined && typeof image.video.note !== 'boolean') throw new Error('Некорректный признак видеосообщения');
    if (image.originalId !== undefined && (typeof image.originalId !== 'string' || !/^[0-9a-f-]{36}$/.test(image.originalId))) throw new Error('Некорректный оригинал изображения');
    return { type, data: image.data, ...(image.originalId ? {originalId:image.originalId} : {}), ...(image.video ? {video:{seconds:image.video.seconds, time:image.video.time, ...(image.video.note ? {note:true} : {})}} : {}) } as Image;
  });
}

// Node receives pixels in the authenticated start frame, never Host file references.
export function nodeImages(input:unknown,harness:string) {
  if (input === undefined) return [];
  if (Array.isArray(input) && input.length && harness!=='codex')
    throw Error('На Node изображения доступны только для Codex');
  const images=validateImages(input);
  if (images.some(image=>image.originalId || image.video)) throw Error('Видео и оригиналы файлов на Node не передаются');
  return images;
}

// The queue already stores the owner message. Codex may echo its data URLs in events.
export function withoutImageEcho(event:any) {
  if (event?.params?.item?.type==='userMessage') return;
  const turn=event?.params?.turn;
  if (!Array.isArray(turn?.items)) return event;
  return {...event,params:{...event.params,turn:{...turn,items:turn.items.filter((item:any)=>item?.type!=='userMessage')}}};
}

// Never persist deltas or tool payloads. A JPEG may span arbitrary events.
export function frameEvent(event:any) {
  if (event.method === 'turn/completed') {
    const status = event.params?.turn?.status === 'completed' ? 'completed' : 'failed';
    return {method:event.method,params:{turn:{status}}};
  }
  const item = event.params?.item;
  if (event.method !== 'item/completed' || item?.type !== 'agentMessage' ||
      item.phase !== 'final_answer' || typeof item.text !== 'string') return;
  const text = /\/9j\/|[A-Za-z0-9+/]{64}/.test(item.text)
    ? 'Ответ скрыт, так как может содержать данные снимка.' : item.text;
  return {method:event.method,params:{item:{type:'agentMessage',phase:'final_answer',text}}};
}
