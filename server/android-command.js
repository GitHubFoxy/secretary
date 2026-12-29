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
