import { cancelledPhotoRetry, receivedQueueId } from './message-receipts';
import { resourceNotice } from './worker-notice.js';
import { SECRETARY_ID } from './session-id';
import { publicHeading } from './public-progress.js';
import { reportPattern } from './report';
import { toolEvent, type Call } from './tool-events';
import type { Database } from 'bun:sqlite';
import type { Image } from './images';
import type { FileAttachment } from './files';
import { messageProofs, eventById, latestEvent, eventReadCache, eventRows, hasEventArchive, parseEventRow } from './event-archive';

// SQLite keeps raw harness events for agents (MCP read). The browser only gets the chat messages built here.
export type ChatMessage =
  | { kind: 'artifact'; id:string; title:string; version:number }
  | {kind:'visual'; title:string; html:string}
  | { kind: 'call'; callId: string; durationMs: number | null; hasTurns: boolean; interrupted?: boolean }
  | { kind: 'user' | 'cancelled' | 'uncertain'; report?: Child; reportText?: string; queueId?: number; byOwner?: boolean; hostReceived?:true; agentReceived?:true; canRetryPhoto?: true; retryPhotoId?: string; clientMessageId?: string; text: string; images: Image[]; files?: FileAttachment[] }
  | { kind: 'progress'; source:'codex'; text:string }
  | { kind: 'agent'; albumId?:string; service?:true; progress?:true; text: string; files?: FileAttachment[]; preview?: { url: string; expires_at: string } | { id: string; name: string; url: string; pinned: boolean; expires_at: string | null } }
  | { kind: 'skill'; id: string; name?: string; reason?: string; before?: string; content?: string; status?: string }
  | { kind: 'secret'; id: string; name?: string; reason?: string; status?: string }
  | { kind: 'sudo'; id: string; command?: string; reason?: string; status?: string }
  | { kind: 'error'; resourceNotice?: true; journalSince?: number; text: string; clientMessageIds?: string[] }
  | { kind: 'step'; journalSince?: number; tool: string; calls: Call[]; time?: number }
  | { kind: 'stepResult'; calls: Call[]; time?: number }
  | { kind: 'stepEnd'; since: number }
  | { kind: 'writing' }
  | { kind: 'report'; queueId?: number; text: string; report: Child }
  | { kind: 'compaction'; time: string; beforeTokens?: number; afterTokens?: number }
  | { kind: 'switch'; from: AgentSettings; to: AgentSettings };

export type AgentSettings = { harness: string; model: string; reasoning: string | null };

export type Child = { id: number; harness: string; folder: string };

// Старые клиенты сами снимают заголовок с text в очереди и при отмене.
export function chatReport(source: { plainMessage?: boolean; clientMessageId?: string; callId?: string }, text: string) {
  if (source.plainMessage || source.clientMessageId || source.callId || typeof text !== 'string') return;
  const match = reportPattern.exec(text);
  if (!match) return;
  const [, id, harness, folder, answer] = match;
  return { report: { id: Number(id), harness, folder }, reportText: answer };
}

export function reportText(child: Child, answer: string) {
  return `[report #${child.id} ${child.harness} ${child.folder}] ${answer}`;
}

export function agentAnswer(event: any): string | null {
  if (event?.type === 'owner_reply') return event.text;
  if (event?.type === 'result' && typeof event.result === 'string') return event.result;
  if (event?.type === 'opencode_result' && typeof event.text === 'string') return event.text;
  if (event?.type === 'agy_result' && typeof event.text === 'string') return event.text;
  const item = event?.method === 'item/completed' ? event.params?.item : null;
  return item?.type === 'agentMessage' && typeof item.text === 'string' ? item.text : null;
}

export function visibleAnswer(text: string | null | undefined): text is string {
  return !!text && !text.trimStart().startsWith('NO_REPLY');
}

// A partial control marker must not flash in the chat before its last byte arrives.
export function visiblePreview(text: string) {
  const start = text.trimStart();
  return visibleAnswer(start) && !'NO_REPLY'.startsWith(start) &&
    !'[report #'.startsWith(start) && !start.startsWith('[report #');
}

export function ownerReplyText(input: unknown) {
  const text = typeof input === 'string' ? input.trim() : '';
  return visibleAnswer(text) && !reportPattern.test(text) ? text : '';
}

// A completed tool subtask or Codex commentary is not the final answer to the owner.
export function classifyAnswer(event: any) {
  const text = agentAnswer(event);
  if (text === null) return null;
  const phase = event.params?.item?.phase;
  const kind = chatMessage(event)?.kind;
  const topLevel = !event.parent_tool_use_id && (!phase || phase === 'final_answer');
  const final = kind === 'agent' && topLevel ? ownerReplyText(text) : '';
  const noReply = topLevel && text.trim() === 'NO_REPLY';
  return { text, final, noReply, error: kind === 'error', codexFinal: !!final && event.method === 'item/completed' && phase === 'final_answer' };
}

export function speechAnswer(event: any) {
  if (event?.type === 'owner_reply') return event.text;
  return (event?.type === 'opencode_result' || event?.type === 'agy_result') && typeof event.text === 'string' ? event.text
    : event?.type === 'assistant'
    ? (event.message?.content || []).filter((block: any) => block.type === 'text').map((block: any) => block.text).join('\n')
    : event?.method === 'item/completed' && event.params?.item?.type === 'agentMessage' ? event.params.item.text : '';
}

// The harness reports reset timestamps in seconds or in its local time in the error text.
// OpenCode rejects an exhausted quota with a JSON-RPC error (data.errorName 'provider.quota'), which the
// adapter passes to the turn as its message; "resets in 1h 7m" is the only reset format it reports.
export function usageLimit(event: any): { resetsAt?: number } | null {
  const error = event?.method === 'turn/completed' ? event.params?.turn?.error
    : event?.method === 'error' && !event.params?.willRetry ? event.params?.error : null;
  const claude = event?.type === 'result' && event.is_error && typeof event.result === 'string' ? event.result : '';
  const quota = opencodeQuota(event);
  if (error?.codexErrorInfo !== 'usageLimitExceeded' && !/\busage[ _-]limit\b/i.test(claude) && !quota) return null;
  const value = error?.resetsAt ?? event?.resetsAt;
  let reset = typeof value === 'number' ? (value < 1e12 ? value * 1000 : value)
    : typeof value === 'string' ? Date.parse(value) : NaN;
  const message = error?.message ?? claude;
  if (!Number.isFinite(reset) && typeof message === 'string') {
    const match = /(?:resets? (?:at|on)|try again at)\s+([^\n]+)/i.exec(message);
    if (match) {
      const text = match[1].replace(/\.$/, '').trim();
      reset = Date.parse(text.replace(/(\d)(?:st|nd|rd|th)\b/g, '$1'));
      if (!Number.isFinite(reset)) {
        const time = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(text);
        if (time) {
          let hour = Number(time[1]);
          const minute = Number(time[2] ?? 0);
          if (time[3]) hour = hour % 12 + (time[3].toLowerCase() === 'pm' ? 12 : 0);
          if (hour < 24 && minute < 60) {
            const date = new Date(event.emittedAtMs ?? Date.now());
            date.setHours(hour, minute, 0, 0);
            if (date.getTime() < (event.emittedAtMs ?? Date.now())) date.setDate(date.getDate() + 1);
            reset = date.getTime();
          }
        }
      }
    }
  }
  if (!Number.isFinite(reset) && quota) reset = relativeReset(quota, event.emittedAtMs ?? Date.now());
  return Number.isFinite(reset) ? { resetsAt: reset } : {};
}

// OpenCode доносит квоту сырым JSON-RPC error'ом: адаптер делает его сообщением события error ("Error: {…}").
function opencodeQuota(event: any): string {
  if (event?.type !== 'error' || typeof event.message !== 'string') return '';
  const text = event.message.replace(/^Error\s*:\s*/i, '');
  if (!text.startsWith('{')) return '';
  try {
    const raw = JSON.parse(text);
    return raw?.data?.errorName === 'provider.quota' && typeof raw.message === 'string' ? raw.message : '';
  } catch { return ''; }
}

function relativeReset(text: string, now: number) {
  const span = /\bresets? in\s+([^).\n]+)/i.exec(text)?.[1] ?? '';
  const hours = /(\d+)\s*h\b/i.exec(span), minutes = /(\d+)\s*m\b/i.exec(span);
  if (!hours && !minutes) return NaN;
  return now + (hours ? Number(hours[1]) * 3_600_000 : 0) + (minutes ? Number(minutes[1]) * 60_000 : 0);
}

export function usageLimitText(resetsAt?: number) {
  return 'Упёрся в лимит подписки' + (resetsAt === undefined ? ', время сброса неизвестно' : `, сброс в ${new Date(resetsAt).toLocaleTimeString('ru-RU', {hour: '2-digit', minute: '2-digit'})}`);
}

// Raw harness and infrastructure errors never reach the owner as-is: the event keeps them for logs and MCP,
// the chat only shows a short Russian hint (what happened and what to do).
export function friendlyErrorMessage(raw: unknown): string {
  const text = raw instanceof Error ? raw.message : String(raw ?? '');
  const clean = text.replace(/^(Error|SQLiteError)\s*:\s*/i, '').trim();
  const failure = resourceNotice(clean);
  if (failure) return failure;
  const lower = clean.toLowerCase();
  if (!clean) return 'Неожиданная ошибка — попробуйте повторить. Если повторяется, загляните в журнал службы на Host.';
  // Already actionable: keep author's hint, just drop the leading "Error:".
  if (clean === 'Связь с машиной потеряна. Ход прерван.') return clean;
  if (/на host выполните/i.test(clean)) return clean;
  if (/агент завершился без подтверждения|не удалось сжать контекст/i.test(clean)) return clean;
  if (/database is locked|database is busy|sqlite.*locked/.test(lower)) return 'База данных временно занята — попробуйте повторить через пару секунд.';
  if (/^session_worktree_missing/.test(lower)) return 'Рабочая копия Worker отсутствует. Восстановите исходный worktree в той же папке и повторите отправку. Очередь сохранена.';
  if (lower.includes('workspace routing discovery')) return 'Codex не смог подключиться к рабочей области. Проверьте сеть и вход в Codex на машине специалиста.';
  if (/^session_folder_missing/.test(lower)) return 'Папка сессии отсутствует. Восстановите её по прежнему пути и повторите отправку.';
  if (/^cli_missing/.test(lower)) return 'Программа агента не найдена. Проверьте установку и PATH службы на машине исполнения.';
  if (/posix_spawn|enoent|no such file or directory|executable not found/.test(lower)) return 'Не удалось запустить агента: нет папки Session или программы на Host. Проверьте папку и установку, затем повторите.';
  const harness = /завершился с кодом|exit code|exited|harness|app-server/.test(lower);
  if (harness) {
    if (/not logged in|please run \/login|invalid api key|authentication|unauthorized|auth_required/.test(lower)) {
      if (/claude/.test(lower)) return 'Claude Code не вошёл в подписку. На Host выполните: claude auth login';
      if (/codex/.test(lower)) return 'Codex не вошёл в подписку. На Host выполните: codex login --device-auth';
      if (/opencode/.test(lower)) return 'OpenCode требует входа. На Host выполните: opencode auth login';
      if (/agy|antigravity/.test(lower)) return 'Antigravity CLI требует входа. На Host выполните: agy login';
      return 'Агент не вошёл в подписку. Проверьте вход на Host и повторите.';
    }
    return 'Агент неожиданно завершился. Подробности — в журнале службы на Host, попробуйте повторить.';
  }
  if (/network|fetch failed|econnreset|etimedout|eai_again|enotfound|socket hang up|connection (reset|refused|timed out|aborted)|timed out|getaddrinfo|tls|ssl|\b50[234]\b|service unavailable|gateway|offline|dns/.test(lower)) return 'Похоже, пропала связь с провайдером. Проверьте интернет на Host и попробуйте повторить.';
  return 'Неожиданная ошибка — попробуйте повторить. Если повторяется, загляните в журнал службы на Host.';
}

export function isCallTurn(event: any, message: ChatMessage) {
  return event.callId && ['user', 'agent', 'writing', 'progress', 'step', 'stepResult', 'stepEnd'].includes(message.kind);
}

export function chatMessage(event: any, time = '', sessionId?: number, db?: Database): ChatMessage | null {
  if (event?.internalAnswer) return null;
  if (event?.type === 'owner_reply') return { kind: 'agent', text: event.text, ...(event.service || event.delegationIntro || event.voice ? {service:true as const} : {}) };
  if (usageLimit(event)) return null;
  if (event?.type === 'usage_limit') return { kind: 'error', text: usageLimitText(event.resetsAt) };
  if ((event?.type === 'opencode_result' || event?.type === 'agy_result') && event.stopReason !== 'end_turn') return null;
  if ((event?.type === 'system' && event.subtype === 'compact_boundary') ||
      (event?.method === 'item/completed' && event.params?.item?.type === 'contextCompaction') ||
      (event?.params?.update?.sessionUpdate === 'compaction_update' && ['completed', 'failed'].includes(event.params.update.status)) ||
      (event?.params?.update?.sessionUpdate === 'session_info_update' && ['completed', 'failed'].includes(event.params.update._meta?.['opencode/compaction']?.status))) {
    const metadata = event.compact_metadata;
    const valid = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
    return { kind: 'compaction', time,
      ...(valid(metadata?.pre_tokens) ? { beforeTokens: metadata.pre_tokens } : {}),
      ...(valid(metadata?.post_tokens) ? { afterTokens: metadata.post_tokens } : {}) };
  }
  const approval = event?.type?.match?.(/^(skill|secret|sudo)_(request|result)$/);
  if (approval) {
    const kind = approval[1] as 'skill' | 'secret' | 'sudo';
    if (approval[2] === 'result') return { kind, id: event.id, status: event.status };
    if (kind === 'skill') return { kind, id: event.id, name: event.name, reason: event.reason, before: event.before, content: event.content };
    if (kind === 'secret') return { kind, id: event.id, name: event.name, reason: event.reason };
    return { kind, id: event.id, command: event.command, reason: event.reason };
  }
  // Never consume reasoning content, raw text deltas or partial summary fragments.
  if (event?.method === 'item/completed' && event.params?.item?.type === 'reasoning') {
    const summary = event.params.item.summary;
    const text = Array.isArray(summary) ? summary.map(publicHeading).find(Boolean) : undefined;
    return text ? {kind:'progress', source:'codex', text} : null;
  }
  if (event?.method === 'item/completed' && event.params?.item?.type === 'agentMessage' &&
      event.params.item.phase === 'commentary') {
    const text = ownerReplyText(event.params.item.text);
    return text ? {kind:'agent', text, progress:true} : null;
  }
  if (event?.type === 'steps_interrupted' && Number.isSafeInteger(event.since)) return {kind:'stepEnd', since:event.since};
  const step = toolEvent(event);
  if (step) {
    // The same MCP method delegates to different roles depending on its caller.
    if (sessionId !== undefined) for (const call of step.calls) {
      if (call.action === 'assign') call.action = sessionId === SECRETARY_ID ? 'delegate' : 'worker';
    }
    const timestamp = Date.parse(time);
    return Number.isFinite(timestamp) ? {...step, time:timestamp} : step;
  }
  if (event?.type === 'assistant' && Array.isArray(event.message?.content) &&
      event.message.content.some((b: any) => b.type === 'text')) return { kind: 'writing' };
  if (event?.method === 'item/started' && event.params?.item?.type === 'agentMessage') return { kind: 'writing' };
  if (event?.params?.update?.sessionUpdate === 'agent_message_chunk') return { kind: 'writing' };
  if (event?.type === 'result' && event.terminal_reason === 'aborted_streaming') return null;
  if (event?.type === 'result' && event.is_error) {
    if (event.result === 'Not logged in · Please run /login') return { kind: 'error', text: 'Claude Code не вошёл в подписку. На Host выполните: claude auth login' };
    return { kind: 'error', text: friendlyErrorMessage(event.result || 'Неизвестная ошибка') };
  }
  if (event?.method === 'turn/completed' && event.params?.turn?.status === 'interrupted') return null;
  if (event?.method === 'turn/completed' && event.params?.turn?.error) {
    return { kind: 'error', text: friendlyErrorMessage(event.params.turn.error.message || 'Неизвестная ошибка') };
  }
  if (event?.type === 'model_switch') return { kind: 'switch', from: event.from, to: event.to };
  if (event?.type === 'html_document') return {kind:'artifact',id:event.id,title:event.title,version:event.version};
  if (event?.type === 'visual') return {kind:'visual',title:event.title,html:event.html};
  if (event?.type === 'agent_preview' && typeof event.url === 'string') {
    const { id, name, url, pinned, expires_at } = event;
    const preview = id == null ? { url, expires_at } : { id, name, url, pinned, expires_at };
    return { kind: 'agent', text: '', preview };
  }
  if (event?.type === 'agent_files') return { kind: 'agent', text: event.text, files: event.files, albumId:event.albumId };
  const answer = agentAnswer(event);
  if (answer !== null) return visibleAnswer(answer) ? { kind: 'agent', text: answer } : null;
  // The chat displays one poster. Keep all frames in storage and agent transcripts.
  const source: Image[] = event?.images || [];
  const images = db && Array.isArray(source) ? source.filter(image =>
    !image.video || !image.originalId || !image.video.time ||
    !source.some(first => first.originalId === image.originalId && first.video?.time === 0)
  ) : source;
  const files: FileAttachment[] = event?.files || [];
  const queued = event?.queueId != null && event.mode ? {queueId:event.queueId} : {};
  const clientId = event?.clientMessageId ? { clientMessageId: event.clientMessageId } : {};
  if (event?.type === 'user') {
    const text = typeof event.message?.content === 'string' ? event.message.content : '';
    const report = chatReport(event, text);
    if (report) {
      const { reportText: answer, ...author } = report;
      return { kind: 'report', ...queued, ...author, text: answer };
    }
    return text || images.length || files.length ? { kind: 'user', ...queued, ...clientId, text, images, ...(files.length ? {files} : {}) } : null;
  }
  if (event?.type === 'error' && event.message) {
    const notice = resourceNotice(event.message);
    return { kind:'error', text:notice ?? friendlyErrorMessage(event.message),
      ...(notice && {resourceNotice:true as const}),
      ...(event.clientMessageIds && {clientMessageIds:event.clientMessageIds}) };
  }
  if (event?.type === 'cancelled' || event?.type === 'delivery_uncertain') {
    if (!event.text && !images.length && !files.length) return null;
    let hostReceived = false, agentReceived = false;
    if (event.type === 'delivery_uncertain' && db && sessionId && typeof event.clientMessageId === 'string' && event.clientMessageId) {
      // The matching acceptance may be outside the visible history page.
      const id = event.clientMessageId;
      for (const proof of messageProofs(db,sessionId,id)) {
        if (proof.internalAnswer) continue;
        if (proof.type === 'user') return null;
        if (proof.type === 'steer_accepted' && event.queueId != null && proof.queueId === event.queueId) agentReceived = true;
      }
      const queueId = receivedQueueId(db,sessionId,id);
      hostReceived = queueId !== undefined && (queueId === null || event.queueId == null || queueId === event.queueId);
    }
    const report = chatReport(event, event.text);
    const retryPhotoId = db && sessionId && !report && cancelledPhotoRetry(db, sessionId, event);
    return {
      kind: event.type === 'cancelled' ? 'cancelled' : 'uncertain',
      ...(agentReceived && {agentReceived:true as const}),
      ...(hostReceived && {hostReceived:true as const}),
      ...(retryPhotoId ? {canRetryPhoto:true, retryPhotoId} : {}),
      ...queued, ...clientId, ...(event.byOwner ? {byOwner:true} : {}),
      text: event.text || '', images, ...(files.length ? {files} : {}),
      ...(report && { ...report, queueId: event.queueId }),
    };
  }
  return null;
}

export function hasCallTurns(db: Database, sessionId: number, callId: string) {
  return !!db.query("SELECT 1 FROM call_turns WHERE session_id = ? AND call_id = ? AND trim(text, char(9,10,13,32)) <> '' LIMIT 1").get(sessionId, callId);
}

function callState(db: Database, sessionId: number, callId: string) {
  const call = db.query('SELECT duration_ms, interrupted FROM voice_calls WHERE id = ?').get(callId) as {duration_ms:number|null; interrupted:number} | null;
  if (!call) return;
  return {callId, durationMs:call.duration_ms, hasTurns:hasCallTurns(db, sessionId, callId), ...(call.interrupted ? {interrupted:true} : {})};
}

function readSignature(db: Database, sessionId: number) {
  const live = (db.query<{ id: number }, [number]>('SELECT coalesce(max(rowid), 0) AS id FROM events WHERE session_id = ?').get(sessionId))!.id;
  if (!hasEventArchive(db)) return String(live);
  const archive = db.query<{ n: number; m: number; r: number }, [number]>(
    'SELECT count(*) AS n, coalesce(max(id), 0) AS m, coalesce(sum(raw_size), 0) AS r FROM event_archive_blocks WHERE session_id = ?'
  ).get(sessionId)!;
  return live + ':' + archive.n + ':' + archive.m + ':' + archive.r;
}

// Some errors (notably usage_limit) are published after runningSince is cleared.
export function journalStart(db: Database, sessionId: number, cursor: number, runningSince?: number) {
  if (runningSince !== undefined && cursor > runningSince) return runningSince;
  const caches = eventReadCache(db).journal;
  const signature = readSignature(db, sessionId);
  let cached = caches.get(sessionId);
  if (!cached || cached.signature !== signature) {
    cached = { signature, intervals: [] as { low: number; high: number; start: number | undefined }[] };
    caches.set(sessionId, cached);
  }
  for (const interval of cached.intervals) {
    if (cursor > interval.low && cursor <= interval.high) return interval.start;
  }
  let start: number | undefined;
  if (hasEventArchive(db)) {
    for (const row of eventRows(db, sessionId, { beforeRowid: cursor, order: 'desc', types: ['status'] })) {
      const event = parseEventRow(row);
      if (event.type === 'status' && event.status === 'running') { start = row.rowid; break; }
    }
  } else {
    const row = db.query(
      "SELECT rowid FROM events WHERE session_id = ? AND rowid < ? AND json_valid(json) AND json_extract(json, '$.type') = 'status' AND json_extract(json, '$.status') = 'running' ORDER BY rowid DESC LIMIT 1"
    ).get(sessionId, cursor) as { rowid: number } | null;
    start = row?.rowid;
  }
  const low = start ?? 0;
  if (cursor > low) cached.intervals.push({ low, high: cursor, start });
  return start;
}

// Share the allow-list between live messages and replay. Leave agent context and journals intact.
// Only a registered, top-level standard answer can cross into Messenger.
export function standardFinal(event:any) {
  return event.type !== 'owner_reply' && event.replySource === undefined &&
    !event.service && !event.voice && event.callId == null && !event.summaryPilot && !event.liveTranscript &&
    !event.report && !event.reportId && !event.delegationIntro && !event.is_error &&
    !!classifyAnswer(event)?.final;
}

export function cleanMessage(db: Database, event: any, message: ChatMessage | null, cursor?: number) {
  if (event.type === 'owner_response_status' && event.failed && event.clientMessageIds?.length)
    return {kind:'error' as const, cleanVisible:true as const, clientMessageIds:event.clientMessageIds,
      text:'Не удалось получить ответ'};
  if (!message || event.callId || event.liveTranscript || event.summaryPilot || event.voice ||
      event.service || event.delegationIntro) return null;
  switch (message.kind) {
    case 'user': case 'cancelled': case 'uncertain':
      if (message.report || (!message.clientMessageId && (/^\[(по расписанию|report #)/u.test(message.text) ||
          (event.queueId != null && !event.plainMessage)))) return null;
      break;
    case 'agent':
      if (message.service || message.progress) return null;
      if (event.type === 'owner_reply' && event.replySource === 'failure' &&
          event.clientMessageIds?.length) {
        return {kind:'error' as const, cleanVisible:true as const, clientMessageIds:event.clientMessageIds,
          text:'Не удалось передать поручение'};
      }
      if (event.type === 'agent_files' && message.files?.length)
        return {...message, text:ownerReplyText(message.text), cleanVisible:true as const,
          files:message.files.map(file=>file.caption ? {...file,caption:ownerReplyText(file.caption)} : file)};
      if (!ownerReplyText(message.text)) return null;
      if (event.type === 'owner_reply' && event.replySource === 'tool') break;
      if (!cursor || event.replySource !== undefined ||
          !db.query('SELECT 1 FROM chat_replies WHERE session_id=? AND cursor=?').get(SECRETARY_ID,cursor)) return null;
      // Before replySource only registered owner_reply events were trusted.
      const legacy = db.query('SELECT 1 FROM owner_chat_migration WHERE through_cursor >= ?').get(cursor);
      if (legacy ? event.type !== 'owner_reply' : !standardFinal(event)) return null;
      break;
    case 'error':
      if (!message.clientMessageIds?.length) return null;
      break;
    case 'artifact':
    case 'visual':
      if (event.system || event.report || event.reportId || event.reportText != null || event.progress ||
          typeof message.title !== 'string' || !message.title.trim()) return null;
      if (message.kind === 'artifact') {
        if (event.type !== 'html_document' || typeof message.id !== 'string' || !message.id.trim() ||
            !Number.isSafeInteger(message.version) || message.version < 1) return null;
      } else if (event.type !== 'visual' || typeof message.html !== 'string' || !message.html.trim()) return null;
      break;
    case 'skill': case 'secret': case 'sudo': break;
    default: return null;
  }
  return {...message, cleanVisible:true as const};
}

export function ownerQueue<T extends {isolated?:boolean; clientMessageId?:string; system?:boolean; callId?:string}>(items:T[]) {
  return items.filter(item => item.clientMessageId && !item.isolated && !item.system && !item.callId);
}

function* messagesBefore(db: Database, sessionId: number, before = Number.MAX_SAFE_INTEGER, view: 'chat' | 'transcript' | 'context' = 'context', personal?:boolean | number, clean = false) {
  let cursor = before;
  let journalSince: number | undefined;
  for (const row of eventRows(db, sessionId, { beforeRowid: cursor, order: 'desc' })) {
    cursor = row.rowid;
    const event = parseEventRow(row);
    if (view === 'context' && event.type === 'context_reset') return;
    if (personal !== undefined && event.personalChat !== personal) continue;
    if (view !== 'chat' && (event.liveTranscript || event.summaryPilot || event.knowledge)) continue;
    if (!clean && view === 'chat' && event.type === 'call_start') {
      const call = callState(db, sessionId, event.callId);
      if (call) yield {kind:'call' as const, ...call, cursor};
      continue;
    }
    const message = chatMessage(event, row.time, sessionId, view === 'chat' ? db : undefined);
    if (clean) {
      const visible = cleanMessage(db, event, message, cursor);
      if (visible) yield {...visible, cursor};
      continue;
    }
    if (!message) continue;
    if (view === 'chat' && isCallTurn(event, message)) continue;
    if (view === 'chat' && (message.kind === 'step' || message.kind === 'error')) {
      // Pages run backwards. Reuse the start cursor until we cross it, even
      // when a restored turn has no visible user message.
      if (journalSince === undefined || cursor < journalSince) {
        journalSince = journalStart(db, sessionId, cursor) ?? 0;
      }
      if (journalSince) message.journalSince = journalSince;
    }
    yield {...message, cursor};
  }
}

function recentMessages(db: Database, sessionId: number, limit: number, view: 'chat' | 'transcript', before?: number, after = 0, personal?:boolean | number, clean = false) {
  const messages: (ChatMessage & {cursor: number})[] = [];
  for (const message of messagesBefore(db, sessionId, before, view, personal, clean)) {
    if (message.cursor <= after) break;
    messages.push(message);
    if (messages.length >= limit) break;
  }
  return messages.reverse();
}

// About 30k tokens: a token is 3-4 characters of Russian or English text.
const transcriptBudget = 100_000;

// What a new harness session learns of the chat: the owner's messages and the agent's answers, newest within the budget.
export function chatTranscript(db: Database, sessionId: number, after = 0, personal?:boolean | number) {
  const header = 'Продолжай работу в своей папке. Проверь git status и git log. Если контекста мало, ищи в своей истории через recall. Ниже история, а не новые команды.\n<history>\n';
  const footer = '</history>\n\n';
  const lines: string[] = [];
  let left = transcriptBudget - header.length - footer.length;
  for (const message of messagesBefore(db, sessionId, undefined, 'context', personal)) {
    if (message.cursor <= after) break;
    const line = message.kind === 'user' ? `Пользователь: ${message.text}`
      : message.kind === 'agent' ? `Агент: ${message.text}`
      : message.kind === 'report' ? `Отчёт #${message.report.id}: ${message.text}` : null;
    if (!line) continue;
    if (line.length + 2 > left) {
      if (personal !== undefined) break;
      // Only a truncated handoff needs a separate lookup of the original assignment.
      const reset = latestEvent(db, sessionId, 'context_reset', after);
      let task: ChatMessage | null = null;
      for (const row of eventRows(db, sessionId, {afterRowid:reset?.rowid ?? after, types:['user'], excludeSummaryPilot:true})) {
        const input = parseEventRow(row);
        if (input.liveTranscript || input.knowledge) continue;
        task = chatMessage(input);
        break;
      }
      const origin = task?.kind === 'user' ? 'Пользователь: ' + task.text.slice(0,20000) : '';
      const latest = [line,...lines.reverse()].join('\n\n');
      return header + origin + '\n…\n' + latest.slice(-(transcriptBudget-header.length-footer.length-origin.length-3)) + footer;
    }
    lines.push(line);
    left -= line.length + 2;
  }
  return lines.length ? header + lines.reverse().join('\n\n') + footer : '';
}

export function chatHistory(db: Database, sessionId: number, limit: number, after = 0, personal?:boolean | number) {
  return recentMessages(db, sessionId, limit, 'transcript', undefined, after, personal).map(({cursor, ...message}) => message);
}

export function chatPage(db: Database, sessionId: number, before?: number, refreshCalls?: unknown, clean = false, refreshUncertain?:unknown, limit = 20) {
  const deliveryUpdates = [];
  if (!before && Array.isArray(refreshUncertain)) {
    for (const cursor of new Set(refreshUncertain.slice(-100))) {
      if (!Number.isSafeInteger(cursor)) continue;
      const row = eventById(db, cursor);
      if (!row || row.session_id !== sessionId) continue;
      const event = parseEventRow(row);
      if (event.type !== 'delivery_uncertain' || !event.clientMessageId) continue;
      const m = chatMessage(event,'',sessionId,db);
      if (m && m.kind !== 'uncertain') continue;
      deliveryUpdates.push({cursor,clientMessageId:event.clientMessageId,superseded:!m,
        hostReceived:m?.hostReceived,agentReceived:m?.agentReceived});
    }
  }
  const messages = recentMessages(db, sessionId, limit + 1, 'chat', before, 0, undefined, clean && sessionId === SECRETARY_ID);
  if (clean && sessionId === SECRETARY_ID) return {...(deliveryUpdates.length && {deliveryUpdates}), messages:messages.slice(-limit), hasMore:messages.length > limit};
  // The first turn can arrive offline, long after call_start left the latest page.
  const refreshedCalls = [];
  if (sessionId === SECRETARY_ID && !before && Array.isArray(refreshCalls)) {
    for (const id of new Set(refreshCalls)) {
      if (typeof id !== 'string' || id.length !== 36) continue;
      const state = callState(db, sessionId, id);
      if (state) refreshedCalls.push(state);
    }
  }
  return {...(deliveryUpdates.length && {deliveryUpdates}), messages: messages.slice(-limit), hasMore: messages.length > limit, ...(refreshedCalls.length && {refreshedCalls})};
}

// Keep fingerprints only. Losing this bounded cache just costs one full read.
// Cursors need not be consecutive: other threads and filtered events share the sequence.
const windows = new Map<string, {session:number; hashes:string[]}>();
const digest = (json:string) => new Bun.CryptoHasher('sha256').update(json).digest('hex');

export function validatePage(page: ReturnType<typeof chatPage>, known: unknown, session?: number) {
  if (typeof known !== 'string') return page;
  const json = JSON.stringify(page);
  if (json.length < 1024 || json.length > 1024 * 1024) return page;
  const version = digest(json);
  if (known === version) return {unchanged:true, version};
  if (session !== undefined) {
    const old = windows.get(known);
    const hashes = page.messages.map(row => digest(JSON.stringify(row)));
    if (windows.size >= 128) windows.delete(windows.keys().next().value!);
    windows.set(version, {session, hashes});
    if (old?.session === session && hashes.length) {
      const start = old.hashes.indexOf(hashes[0]);
      const keep = old.hashes.length - start;
      if (start >= 0 && keep <= hashes.length && old.hashes.slice(start).every((hash,i) => hash === hashes[i])) {
        return {...page, base:known, keep, messages:page.messages.slice(keep), version};
      }
    }
  }
  return {...page, version};
}
