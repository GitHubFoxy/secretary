const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

export function formatUsd(value) {
  return Number.isFinite(value) ? usd.format(value) : '';
}

export function formatLimitTime(iso) {
  return new Date(iso).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
}

// Ответ GET /orcarouter/limits превращается в одно из состояний карточки.
// Так UI не угадывает, что показать при отсутствии ключа, ошибке API или пустом ответе.
export function orcarouterView(limits, status = '') {
  if (!limits) {
    return status ? { kind: 'error', message: status } : { kind: 'loading' };
  }
  const updatedAt = limits.updatedAt ? `Обновлено ${formatLimitTime(limits.updatedAt)}` : '';
  const checkedAt = limits.updatedAt ? `Проверено ${formatLimitTime(limits.updatedAt)}` : '';
  if (limits.state === 'unavailable') {
    return { kind: 'unavailable', title: 'Баланс OrcaRouter недоступен', message: limits.message || '', checkedAt };
  }
  if (limits.state !== 'ok') {
    return { kind: 'error', message: limits.message || 'Не удалось получить баланс OrcaRouter', checkedAt };
  }
  const rows = [];
  if (Number.isFinite(limits.available)) rows.push({ label: 'Доступно', value: formatUsd(limits.available), hint: 'Сколько можно потратить сейчас' });
  if (Number.isFinite(limits.wallet)) rows.push({ label: 'В кошельке', value: formatUsd(limits.wallet), hint: 'Баланс рабочего пространства' });
  if (limits.expiresAt) rows.push({ label: 'Ключ действует до', value: formatLimitTime(limits.expiresAt) });
  return { kind: 'ready', rows, updatedAt };
}
