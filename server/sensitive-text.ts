// Reject the entire message before truncation, including multiline credentials.
const pathPattern = /[/\\]|%2f|%5c/i;
const credential = /password|passwd|secret(?!ary)|token|authorization|bearer|cookie|api[ _-]?key|private[ _-]?key|парол|секрет|токен|ключ|номер аккаунта|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)/iu;
const verification = /для\s+(?:входа|авторизации|подтверждения)|введи(?:те)?\s*[:–—-]?\s*\p{Nd}|[сc][мm][сc]|sms|пин[ -]?код|(?<!\p{L})(?:пин|pin|otp|totp|2fa|mfa|cvv2?|cvc2?)(?!\p{L})|passcode|passphrase|one[ -]?time|(?:verification|security|login|access|recovery) code|одноразов|кодовое слово|(?:ваш|твой|мой|разовый|проверочный) код(?!\p{L})/iu;
const codeLabel = /(?:код(?:а|ом)?|code)\s*(?:[:=№#–—-]|\p{Nd}|из\s|доступа|подтверждения|входа|для входа|проверки|безопасности|авторизации|восстановления)/iu;
const shortCode = /(?:\p{Nd}[\s.-]?){4}|^\s*\p{Nd}{3}\s*$/u;
const opaqueValue = /[a-z0-9_+-]{24,}|\b\w+\s*=|\[report #|NO_REPLY/iu;

export function sensitive(text: string) {
  const normalized = text.normalize('NFKC').replace(/\p{Cf}/gu, '');
  return pathPattern.test(normalized) || credential.test(normalized) || verification.test(normalized)
    || codeLabel.test(normalized) || shortCode.test(normalized) || opaqueValue.test(normalized);
}
