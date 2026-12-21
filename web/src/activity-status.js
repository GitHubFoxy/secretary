import { publicTool, toolLabel } from '../../server/tool-label.js';

const preference = 'secretary-show-progress';
export function progressEnabled() {
  try { return localStorage.getItem(preference) !== '0'; } catch { return true; }
}
export function saveProgress(enabled) {
  try { localStorage.setItem(preference, enabled ? '1' : '0'); return true; } catch { return false; }
}

export function cacheHistory(history) {
  return history.filter(item => item.kind !== 'thinking').map(item => {
    if (item.kind === 'step') return {kind:'step', cursor:item.cursor, tool:publicTool(item.tool)};
    if (item.kind === 'writing') return {kind:'writing', cursor:item.cursor};
    return item;
  });
}

export function groupSteps(items, enabled, running, since = 0) {
  const grouped = [];
  for (const item of items) {
    // Older hosts can send reasoning text and tool arguments. Never copy them into the view.
    if (item.kind === 'writing' || item.kind === 'thinking') continue;
    if (item.kind !== 'step') { grouped.push(item); continue; }
    if (!enabled) continue;
    let group = grouped.at(-1);
    const current = item.cursor > since;
    if (group?.kind !== 'steps' || group.current !== current) {
      group = {kind:'steps', key:item.key, steps:[], current};
      grouped.push(group);
    }
    group.steps.push(toolLabel(item.tool));
  }
  const last = grouped.at(-1);
  if (running && items.at(-1)?.kind === 'step' && last?.kind === 'steps' && last.current) {
    last.live = true;
    last.key += ':live';
  }
  return grouped;
}

export function activityStatus(history, since = 0) {
  const item = history.at(-1);
  if (item?.cursor <= since) return 'Выполняю задачу…';
  if (['agent', 'error', 'cancelled', 'uncertain'].includes(item?.kind)) return '';
  return item?.kind === 'writing' ? 'Готовлю ответ…' : 'Выполняю задачу…';
}
