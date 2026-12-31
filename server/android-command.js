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
const discussion = /^(?:цитат|пример|фраз|команд|формулиров|инструкци|предложени|орфограф|пунктуаци|грамматик|правописани|написан|перевод|произношени)/iu;

export function trustedRequest(text) {
  if (typeof text !== 'string' || /[\p{C}\p{Zl}\p{Zp}]/u.test(text)) return false;
  const request = text.trim().replace(/\p{Zs}+/gu, ' ').replace(/^пожалуйста,? /iu, '');
  if (!/^[\p{L}\p{N} ,’'–-]+[.!]?$/u.test(request) || /(?<!\p{L})['’]|['’](?!\p{L})/u.test(request)) return false;
  const phone = /(?:^| )(?:на|в) (?:мо[её]м )?телефоне(?=[ ,.!]|$)/iu;
  if (!phone.test(request)) return false;
  const [verb,...words] = request.replace(phone,' ').match(/[\p{L}\p{N}]+/gu) ?? [];
  return imperative.test(verb) && !words.some(word =>
    imperative.test(word) || discussion.test(word) || /^(?:не|как|вслух|если|будто|чтобы)$/iu.test(word));
}
