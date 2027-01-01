const BLOCKING_WINDOWS = ['rolling', 'weekly', 'monthly'];

// У каждого окна свой счётчик, но исчерпание любого из них блокирует всю подписку Go.
export function opencodeWindows(windows, now = Date.now()) {
  const blocking = windows.filter(w => BLOCKING_WINDOWS.includes(w.id) && (w.limited || w.percent >= 100));
  if (!blocking.length) return windows;
  const waitingForRefresh = blocking.some(w => !(Date.parse(w.resetsAt) > now));
  const effectiveResetsAt = waitingForRefresh ? undefined : blocking.reduce((last, w) =>
    Date.parse(w.resetsAt) > Date.parse(last.resetsAt) ? w : last).resetsAt;
  return windows.map(window => BLOCKING_WINDOWS.includes(window.id) ? {
    ...window,
    blockedBy: blocking.filter(w => w !== window).map(w => w.id),
    effectivePercent: 100,
    effectiveResetsAt,
    waitingForRefresh,
  } : window);
}
