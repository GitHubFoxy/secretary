import { sensitive } from './sensitive-text';
import type { Database } from 'bun:sqlite';
import { type Child, chatMessage, visibleAnswer } from './chat';
import { filePath, validateFiles, type FileAttachment } from './files';
import type { Message } from './queue';
import { SECRETARY_ID } from './session-id';

type Pending = (Pick<Message,'plainMessage'|'text'|'clientMessageId'|'callId'|'id'> & { report?: Child; reportText?: string })[];
const budget = 6000;

export { sensitive };

function attachment(file: FileAttachment) {
  try {
    const [valid] = validateFiles([file]);
    return `${valid.type.startsWith('image/') ? 'Фото' : 'Файл'}: ${filePath(valid)}`;
  } catch {
    // An original can disappear independently of the rest of the message.
    return '';
  }
}

export class VoiceContext {
  constructor(private db: Database) {}

  private *events(pending: Pending) {
    for (const item of pending) {
      const event = {type:'user', queueId:item.id, plainMessage:item.plainMessage, clientMessageId:item.clientMessageId, callId:item.callId, message:{content:item.text}};
      const message = item.report ? {kind:'report' as const, report:item.report, text:item.reportText ?? item.text} : chatMessage(event);
      yield {event, message};
    }
    using rows = this.db.prepare<{json:string}, [number]>(
      'SELECT json FROM events WHERE session_id = ? ORDER BY rowid DESC'
    );
    for (const row of rows.iterate(SECRETARY_ID)) {
      const event = JSON.parse(row.json);
      if (event.liveTranscript === true || event.summaryPilot) continue;
      if (event.type === 'context_reset') return;
      if (event.hidden || event.system || event.type === 'system' || event.message?.role === 'system') continue;
      yield {event, message:chatMessage(event)};
    }
  }

  private *messages(pending: Pending = []) {
    const seen = new Set<string>();
    for (const {event, message} of this.events(pending)) {
      if (message?.kind !== 'report' && message?.kind !== 'user' && message?.kind !== 'agent') continue;
      const key = event.clientMessageId ? 'client:' + event.clientMessageId
        : event.queueId != null ? 'queue:' + event.queueId
        : event.uuid ? 'uuid:' + event.uuid
        : event.params?.item?.id ? 'item:' + event.params.item.id : undefined;
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      if (message.kind === 'report') {
        const text = message.text.trim();
        if (visibleAnswer(text)) yield {label:'Отчёт #' + message.report.id, text, report:true, queueId:event.queueId};
      } else {
        const owner = message.kind === 'user';
        const call = !!event.callId;
        const label = (call ? 'Звонок · ' : '') + (owner ? 'Владелец' : 'Secretary');
        const text = (message.text ?? '').trim();
        if (!owner && text && !visibleAnswer(text)) continue;
        yield {label, text, call:call && !event.cascade, files:owner ? message.files : undefined, report:false};
      }
    }
  }

  private report(pending: Pending) {
    // Promotion changes delivery order, but the queue ID survives acceptance.
    let latest: {label:string; text:string; queueId?:number} | undefined;
    for (const message of this.messages(pending)) {
      if (!message.report) continue;
      // Legacy reports predate queue IDs and are scanned newest first.
      if (message.queueId == null) return latest ?? message;
      if (!latest || message.queueId > (latest.queueId ?? 0)) latest = message;
    }
    return latest;
  }

  latestReport(pending: Pending = []): string {
    const report = this.report(pending);
    return report ? report.label + ': ' + report.text : '';
  }

  publicReport(pending: Pending = []): string {
    const report = this.report(pending);
    if (!report) return '';
    if (sensitive(report.text)) return 'Последний отчёт доступен только в чате.';
    const text = report.label + ': ' + report.text;
    return text.length > budget ? text.slice(0,budget-1) + '…' : text;
  }

  context(): string { return this.history('local'); }

  // The caller must obtain explicit consent for this call before sharing with GPT Live.
  publicContext(details = false): string { return this.history('public', !details); }

  resumeContext(): string { return this.history('resume'); }

  private history(view: 'local' | 'public' | 'resume', compact = false) {
    const lines: string[] = [];
    const files = new Set<string>();
    let remaining = budget;
    for (const message of this.messages()) {
      if (view === 'public' && (message.report || sensitive(message.text))) continue;
      const paths: string[] = [];
      if (view !== 'public') {
        for (const file of message.files ?? []) {
          if (files.has(file.id)) continue;
          const path = attachment(file);
          if (!path) continue;
          paths.push(path);
          files.add(file.id);
        }
      }
      const prefix = message.label + ': ';
      if (!message.text && !paths.length) continue;
      const suffix = paths.length ? '\n' + paths.join('\n') : '';
      const room = remaining - prefix.length - suffix.length;
      if (room < 1) break;
      const clipped = compact && message.text.length > 320;
      const excerpt = clipped ? message.text.slice(0,319).replace(/[\uD800-\uDBFF]$/, '') + '…' : message.text;
      const text = excerpt.slice(0, room).replace(/[\uD800-\uDBFF]$/, '');
      const entry = prefix + text + suffix;
      // Use the same recency window on resume, without replaying ordinary chat.
      if (view !== 'resume' || message.call) lines.push(entry);
      else if (paths.length) lines.push(paths.join('\n'));
      remaining -= prefix.length + message.text.length + suffix.length + 1;
      if (remaining <= 0 || (compact && lines.length >= 8)) break;
    }
    return lines.reverse().join('\n');
  }
}
