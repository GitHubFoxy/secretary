import { parseVoice } from './voice.js';

export function memorySource(message) {
  const {kind, cursor, text} = message;
  if (!Number.isSafeInteger(cursor) || cursor <= 0 || typeof text !== 'string' || !text.trim() ||
      message.report || message.reportText != null || message.progress || message.preview ||
      message.files?.length || message.images?.length || message.callId || message.voice ||
      message.system || message.service || message.hidden || message.delegationIntro) return false;
  if (kind === 'user') return !!message.clientMessageId && !parseVoice(text);
  return kind === 'agent';
}
