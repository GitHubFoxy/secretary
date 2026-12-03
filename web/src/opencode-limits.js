const BLOCKING_WINDOWS = ['rolling', 'weekly', 'monthly'];

// Go может оставить rolling свободным в ответе, хотя запросы запрещены другим окном.
export function opencodeWindows(windows, now = Date.now()) {
  const blocking = windows.filter(window => BLOCKING_WINDOWS.includes(window.id)
    && (window.limited || window.percent >= 100));
  return windows.map(window => {
    if (window.id !== 'rolling' || !blocking.length) return window;
    const blockers = blocking.filter(item => item !== window);
    if (!blockers.length) return window;
    const resets = blocking.map(item => item.resetsAt && new Date(item.resetsAt).getTime() > now ? item.resetsAt : null);
    const reset = resets.every(Boolean) ? resets.sort().at(-1) : undefined;
    return { ...window, blockedBy: blockers.map(item => item.id), effectivePercent: 100, effectiveResetsAt: reset };
  });
}
