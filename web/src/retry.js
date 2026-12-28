const reasons = {
  auth:'Нужен вход', billing:'Ограничение оплаты', rate:'Слишком много запросов',
  temporary:'Временная ошибка', permanent:'Ошибка запуска', quota:'Лимит подписки',
  blocked:'Запуск заблокирован', unknown:'Причина сбоя неизвестна',
};

export function localTime(at) {
  if (!Number.isFinite(at) || !Number.isFinite(new Date(at).getTime())) return '';
  return new Date(at).toLocaleString('ru-RU', {day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit'});
}

export function retryCaption({kind, attempts, automatic, retryAt, expiresAt}, now) {
  const parts = [reasons[kind] ?? 'Ошибка запуска', 'Повторов: ' + attempts];
  if (expiresAt <= now) parts.push('Срок ожидания истёк');
  else if (automatic && retryAt >= expiresAt) parts.push('Повтор не укладывается в срок ожидания');
  else if (automatic) parts.push('Автоповтор на Host');
  else parts.push('Автоповтор остановлен');
  if (retryAt > now && localTime(retryAt)) parts.push('Не раньше ' + localTime(retryAt));
  if (expiresAt > now) parts.push('Ожидание до ' + localTime(expiresAt));
  return parts.join(' · ');
}

export function harnessCaption({attempt, retryAt}) {
  const time = localTime(retryAt);
  return 'Повтор внутри текущего хода' + (attempt == null ? '' : ' №' + attempt) +
    (time ? ' · ориентир ' + time : ' · время неизвестно');
}

export function retryActions(item) {
  if (!item.retry || item.delivering || item.uncertain) return {};
  return {launchRetry:item.retry, cancellable:!!item.retry.expiresAt, retry:true};
}
