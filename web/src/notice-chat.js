// Existing assignment replies and preview_html titles share this plain-text fallback.
// Never use the HTML body, a URL or an instruction as a navigation target.
export function noticeChatId(text) {
  if (typeof text !== 'string' || text.length > 200) return;
  const match = /^Поручение №[1-9]\d*\. [^\n.]+\. Автоповторы остановлены\. Подробности в чате №([1-9]\d*)\.$/u.exec(text);
  if (match && Number.isSafeInteger(Number(match[1]))) return Number(match[1]);
}
