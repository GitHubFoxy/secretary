export const maxPhotos = 20;
export const maxFiles = 4;
export const photoLimit = `Можно прикрепить не более ${maxPhotos} изображений`;
export const fileLimit = `С видео или другими файлами можно прикрепить не более ${maxFiles} вложений`;

// Версии Node до объявления maxImages поддерживали максимум четыре фото.
export const legacyNodePhotos = 4;

export function nodeImageError(limit, count) {
  if (!count) return;
  if (limit == null) return 'Для отправки изображений подключите удалённую машину с Codex';
  if (!limit) return 'Для отправки изображений обновите Node';
  if (count > limit) return `Лимит изображений на этой Node — ${limit}. Выбрано — ${count}.`;
}
