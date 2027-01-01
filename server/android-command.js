export function parseAndroid(text) {
  const match = /^(открой|свайп вверх|свайп вниз|прокрути вверх|прокрути вниз) (?:в )?(телеграмм?|telegram|ютуб|youtube)[.!]?$/iu.exec(text.trim().toLowerCase());
  if (!match) return;
  const actions = {'открой':'open', 'свайп вверх':'swipe_up', 'свайп вниз':'swipe_down', 'прокрути вверх':'scroll_up', 'прокрути вниз':'scroll_down'};
  return {action:actions[match[1]], target:/^(т|t)/.test(match[2]) ? 'telegram' : 'youtube'};
}

// Reserved local controls must never become prompts, even from an older web client.
export function phoneCommand(text) {
  if (typeof text !== 'string' || !/^\s*(?:\[Голосовое \d+:\d\d\]\s*)?\/androi(?:d)?(?=$|[^a-z])/im.test(text.trim())) return;
  return /^\/android[ \t]+(apps|on|off)$/i.exec(text.trim())?.[1].toLowerCase() ?? 'invalid';
}

// Never forward arbitrary Accessibility data, exception text or URLs as diagnostics.
const inspectionReasons = new Set([
  'screen_changed', 'window_changed', 'no_root', 'wrong_package', 'not_foreground',
  'unsupported_window', 'unsupported_layout', 'unsupported_node', 'webview',
  'sensitive', 'protected', 'empty', 'timeout', 'access_revoked', 'invalid_target',
  'expired', 'locked', 'check_denied', 'unknown_screen', 'not_ready', 'authorization', 'unverified',
  'tree_limit', 'custom_action', 'hidden_node', 'unknown_control', 'unknown_label',
  'missing_title', 'price_unverified'
]);

export function inspectionReason(value) {
  return inspectionReasons.has(value) ? value : undefined;
}

// A phone mention in an example or nested instruction is not an authorization.
const imperative = /^(?:открой|запусти|покажи|найди|проверь|посмотри|прочитай|узнай|сравни|прокрути|нажми|введи|вернись)$/iu;
const discussion = /^(?:истори|чат|сообщени|отч[её]т|диалог|цитат|пример|фраз|команд|слов|текст|переписк|формулиров|инструкци|предложени|орфограф|пунктуаци|грамматик|правописани|написан|перевод|произношени)/iu;

export function trustedRequest(text) {
  if (typeof text !== 'string' || /[\p{C}\p{Zl}\p{Zp}]/u.test(text)) return false;
  const request = text.trim().replace(/\p{Zs}+/gu, ' ').replace(/^пожалуйста,? /iu, '');
  if (!/^[\p{L}\p{N} ,’'–-]+[.!]?$/u.test(request) || /(?<!\p{L})['’]|['’](?!\p{L})/u.test(request)) return false;
  const phone = /(?:^| )(?:на|в) (?:мо[её]м )?телефоне(?=[ ,.!]|$)/iu;
  const location = phone.exec(request);
  if (!location) return false;
  // Accept the location before/after the verb or after a short object at the
  // end. Never search arbitrary prose for a second, embedded instruction.
  const before = request.slice(0,location.index).trim();
  const after = request.slice(location.index + location[0].length).replace(/^,? */, '');
  if (before && !imperative.test(before) && !/^[.!]?$/.test(after)) return false;
  const command = (before + ' ' + after).trim().replace(/[.!]$/, '').trim();
  // One imperative and one short object, optionally followed by an app name.
  // Never authorize searches inside a source ("найди в истории …").
  const [action, ...object] = command.toLowerCase().split(' ');
  if (!object.length || !imperative.test(action) || /^(в|из|по|с|про|о)$/.test(object[0])) return false;
  const filler = /^(?:пожалуйста|сейчас|срочно|быстро|потом|теперь|ну|же|мне|его|её|ее|их|там|это|в|и|да|нет)$/u;
  if (!object.some(word => !filler.test(word))) return false;
  const separator = object.indexOf('в');
  if (separator < 0 ? object.length > 2 :
      separator > 2 || separator === object.length - 1 || object.length - separator > 3) return false;
  if (object.some(word => !/^[\p{L}\p{N}][\p{L}\p{N}’'-]*$/u.test(word))) return false;
  const words = object.join(' ').match(/[\p{L}\p{N}]+/gu) ?? [];
  return !words.some(word =>
    imperative.test(word) || discussion.test(word) || /^(?:не|как|вслух|если|будто|чтобы)$/iu.test(word));
}
