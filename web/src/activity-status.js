import { storageKey } from './host-storage.js';
import { publicTool, toolLabel, actionLabel } from '../../server/tool-label.js';

import { publicHeading } from '../../server/public-progress.js';

export function progressEnabled(host) {
  const preference = storageKey('secretary-show-progress', host);
  if (!preference) return true;
  try { return localStorage.getItem(preference) !== '0'; } catch { return true; }
}
export function saveProgress(enabled, host) {
  const preference = storageKey('secretary-show-progress', host);
  if (!preference) return false;
  try { localStorage.setItem(preference, enabled ? '1' : '0'); return true; } catch { return false; }
}

// A previous Host or cached client may have included private fields. Rebuild
// each event from the allowed vocabulary on both the display and cache paths.
function cleanCall(call) {
  const clean = {};
  if (typeof call?.tool === 'string') clean.tool = publicTool(call.tool);
  if (typeof call?.id === 'string' && /^[a-f0-9]{16}$/.test(call.id)) clean.id = call.id;
  if (actionLabel(call?.action)) clean.action = call.action;
  if (['ok', 'failed', 'cancelled'].includes(call?.status)) clean.status = call.status;
  if (Number.isSafeInteger(call?.exitCode)) clean.exitCode = call.exitCode;
  if (Number.isSafeInteger(call?.durationMs) && call.durationMs >= 0) clean.durationMs = call.durationMs;
  return clean;
}

function progressEvent(item) {
  const clean = {kind:item.kind, cursor:item.cursor};
  if (item.kind === 'stepEnd') return {...clean, since:Number.isSafeInteger(item.since) ? item.since : item.cursor};
  if (item.kind === 'writing') return clean;
  if (item.kind === 'step') {
    clean.tool = publicTool(item.tool);
    if (Number.isSafeInteger(item.journalSince) && item.journalSince > 0 && item.journalSince < item.cursor)
      clean.journalSince = item.journalSince;
  }
  if (Number.isSafeInteger(item.time) && item.time > 0 && item.time < 8640000000000000) clean.time = item.time;
  if (Array.isArray(item.calls)) clean.calls = item.calls.map(cleanCall);
  return clean;
}

export function cacheHistory(history) {
  return history.filter(item => item.kind !== 'thinking' && (item.kind !== 'progress' ||
    (item.source === 'codex' && publicHeading(item.text)))).map(item =>
    item.kind === 'progress' ? {kind:'progress', source:'codex', text:publicHeading(item.text), cursor:item.cursor} :
    item.kind === 'agent' && item.progress ? {kind:'agent', progress:true, cursor:item.cursor, text:item.text} :
    ['step', 'stepResult', 'stepEnd', 'writing'].includes(item.kind) ? progressEvent(item) : item);
}

function describe(call, fallback) {
  const tool = call.tool ?? fallback;
  return {
    tool:tool === 'tool' ? '' : tool.replace(/^mcp__[^_]+__/i, 'MCP · ') + (call.action?.startsWith('python') ? ' · Python · SQLite' : ''),
    label:actionLabel(call.action) ?? toolLabel(tool),
  };
}

export function groupSteps(items, enabled, running, since = 0) {
  const grouped = [], pending = new Map();
  let group, journalSince;
  const seen = new Map();
  for (const item of items) {
    if (item.kind === 'user' || item.kind === 'report') seen.clear();
    if (item.kind === 'progress' || (item.kind === 'agent' && item.progress)) {
      if (!enabled) continue;
      const text = item.kind === 'progress' ? item.source === 'codex' && publicHeading(item.text) : item.text;
      if (!text) continue;
      const key = text.trim().replace(/[.…]$/, '');
      if (seen.has(key)) continue;
      seen.set(key, grouped.length);
      grouped.push({...item, text});
      continue;
    }
    if (item.kind === 'agent' && item.text) {
      // The final answer wins even when the CLI repeated a public update.
      const duplicate = seen.get(item.text.trim().replace(/[.…]$/, ''));
      if (duplicate !== undefined) grouped[duplicate] = null;
      seen.clear();
    }
    if (item.kind === 'writing' || item.kind === 'thinking') continue;
    if (!['step', 'stepResult', 'stepEnd'].includes(item.kind)) {
      if (item.kind === 'user') pending.clear();
      if (item.kind === 'cancelled') { grouped.push(item); continue; }
      if (item.kind === 'error' && group && item.journalSince === journalSince) group.failed = true;
      grouped.push(item);
      // A plain reply can arrive in the middle of a turn. Only keep the
      // journal open when the Host can identify the next step's turn.
      if (!journalSince || item.kind !== 'agent' || !item.text || item.files || item.preview) group = undefined;
      continue;
    }
    if (!enabled) continue;
    const event = progressEvent(item);
    if (event.kind === 'stepEnd') {
      for (const {group} of pending.values()) if (group.cursor > event.since) group.cancelled = true;
      if (group && group.cursor > event.since) group.cancelled = true;
      pending.clear();
      group = undefined;
      continue;
    }
    if (event.kind === 'stepResult') {
      for (const call of event.calls ?? []) {
        const match = pending.get(call.id);
        if (!match) continue;
        const {row, group} = match;
        if (call.action) row.label = actionLabel(call.action);
        if (!row.tool && call.tool && call.tool !== 'tool') Object.assign(row, describe(call));
        if (call.status) {
          row.status = call.status;
          pending.delete(call.id);
        }
        if (call.durationMs !== undefined) row.durationMs = call.durationMs;
        if (call.exitCode !== undefined) row.exitCode = call.exitCode;
        if (row.status === 'failed') group.failed = true;
      }
      continue;
    }
    const current = item.cursor > since;
    if (journalSince !== event.journalSince) {
      pending.clear();
      group = undefined;
      journalSince = event.journalSince;
    }
    if (!group || group.current !== current) {
      group = {kind:'steps', key:item.key, cursor:item.cursor, steps:[], current};
      grouped.push(group);
    }
    for (const call of event.calls?.length ? event.calls : [{tool:event.tool}]) {
      const row = {...describe(call, event.tool), time:event.time, status:call.status ?? 'unknown',
        durationMs:call.durationMs, exitCode:call.exitCode};
      group.steps.push(row);
      if (call.id && !call.status) pending.set(call.id, {row, group});
      if (call.status === 'failed') group.failed = true;
    }
  }
  const last = items.findLast(item => item.kind !== 'cancelled' && item.kind !== 'progress' && !(item.kind === 'agent' && item.progress));
  if (running && group?.current && ['step','stepResult'].includes(last?.kind) &&
      (group.steps.at(-1)?.status === 'unknown' || [...pending.values()].some(match => match.group === group))) {
    group.live = true;
    for (const match of pending.values()) if (match.group === group) match.row.status = 'running';
    group.key += ':live';
  }
  for (const item of grouped) {
    if (item?.kind !== 'steps') continue;
    for (const row of item.steps) {
      if (row.status === 'unknown' && item.cancelled) row.status = 'cancelled';
      else if (row.status === 'unknown' && item.live && row === item.steps.at(-1)) row.status = 'running';
    }
  }
  return grouped.filter(Boolean);
}

export function activityStatus(history, since = 0) {
  const item = history.findLast(item => item.kind !== 'cancelled');
  if (item?.cursor <= since) return 'Выполняю задачу…';
  if (['agent', 'progress', 'error', 'uncertain'].includes(item?.kind)) return '';
  return item?.kind === 'writing' ? 'Готовлю ответ…' : 'Выполняю задачу…';
}
