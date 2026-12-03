const BLOCKING_WINDOWS = ['rolling', 'weekly', 'monthly'];

// Go может оставить rolling свободным в ответе, хотя запросы запрещены другим окном.
export function opencodeWindows(windows, now = Date.now()) {
  const blocking = windows.filter(window => BLOCKING_WINDOWS.includes(window.id)
    && (window.limited || window.percent >= 100));
  const pending = blocking.filter(window => window.limited && (!window.resetsAt || new Date(window.resetsAt).getTime() <= now));
  return windows.map(window => {
    const waitingForRefresh = pending.length > 0;
    if (window.id !== 'rolling') return waitingForRefresh ? { ...window, waitingForRefresh } : window;
    if (!blocking.length) return window;
    const blockers = blocking.filter(item => item !== window);
    if (!blockers.length) return waitingForRefresh ? { ...window, waitingForRefresh } : window;
    const resets = blocking.map(item => item.resetsAt && new Date(item.resetsAt).getTime() > now ? item.resetsAt : null);
    const reset = resets.every(Boolean) ? resets.sort().at(-1) : undefined;
    return { ...window, blockedBy: blockers.map(item => item.id), effectivePercent: 100, effectiveResetsAt: waitingForRefresh ? undefined : reset, waitingForRefresh };
  });
}
