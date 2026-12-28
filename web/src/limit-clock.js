const minute = 60_000;

export const barClass = percent => percent >= 100 ? 'bg-red-500' : percent >= 80 ? 'bg-amber-500' : 'bg-emerald-500';
export const resetText = timestamp => new Date(timestamp).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });

export function countdown(timestamp, now) {
  const remaining = Math.max(0, timestamp - now);
  const parts = [[Math.floor(remaining / (24 * 60 * minute)), 'д'], [Math.floor(remaining / (60 * minute)) % 24, 'ч'], [Math.floor(remaining / minute) % 60, 'м']];
  // Как в T3 Code: начинаем с крупнейшей ненулевой единицы. Берём две, чтобы отсчёт был виден поминутно.
  const first = parts.findIndex(([n]) => n > 0);
  if (first < 0) return remaining > 0 ? '<1м' : 'сейчас';
  return parts.slice(first, first + 2).filter(([n]) => n > 0).map(([n, u]) => `${n}${u}`).join(' ');
}

export function watchLimits(update, refresh) {
  let lastRefresh = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    if (update(now) && now - lastRefresh >= minute) {
      lastRefresh = now;
      refresh();
    }
  }, minute);
  return () => clearInterval(timer);
}
