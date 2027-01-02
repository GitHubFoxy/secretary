import {phoneCommand, trustedRequest} from '../../server/android-command.js';

const rostics = /rostic(?:['’]?s)?|ростик/iu;
export function needsRostics(text, apps) {
  return rostics.test(text) && !apps.includes('ru.kfc.kfc_delivery');
}

// Offer a shortcut without intercepting an ordinary chat message.
export function offerMenu(text, {eligible, apk, active, pending}, restricted) {
  return !!(eligible && apk && !restricted && !active && !pending && rostics.test(text) &&
    /^(?:открой|покажи|посмотри|проверь|сравни|прочитай)\s/iu.test(text) &&
    /(?:меню|цен[ыу]|купоны)/iu.test(text) && !/сайт|интернет|онлайн|браузер|https?:|\n/iu.test(text));
}

export function phoneRoute(text, {eligible,host,apk,trusted,trustHost}, restricted) {
  const cmd = phoneCommand(text);
  if (cmd === 'off') return 'off';
  if (cmd) {
    if (cmd === 'invalid' || !eligible || restricted) return 'blocked';
    return host ? cmd : 'profile';
  }
  // A chat message can use existing trust, but cannot open the grant screen.
  if (!eligible || !host || !trustHost || !trustedRequest(text)) return;
  if (restricted) return 'blocked';
  if (!apk && !trusted) return 'remote';
}

export function phoneTarget(phone, text) {
  if (phone.allApps && rostics.test(text)) return 'Rostic’s (ru.kfc.kfc_delivery)';
  if (phone.allApps) return 'Одно приложение из просьбы';
  return phone.apps.map(app => app === 'ru.kfc.kfc_delivery' ? 'Rostic’s (' + app + ')' : app).join(', ');
}

export function phoneLaunch(phone, text) {
  const request = text.trim();
  if (!phone.ready || !phone.active || !phone.host || !phone.apk || !phone.eligible || phone.busy ||
      !request || /^[\/]|^(?:дал|дала|разрешил[аи]?|готово|да|ок|спасибо)[.!…\s]*$/iu.test(request) ||
      phoneCommand(request) || (!phone.allApps && (!phone.apps.length || needsRostics(request, phone.apps)))) return;
  if (phone.screenshot) return 'На моём телефоне · ' + phoneTarget(phone, request) +
    '\nПосмотри подтверждённые снимки меню через android_action. При необходимости прокрути список. Только чтение.\n' + request;
  return 'На моём телефоне · ' + phoneTarget(phone, request) + '\n' + request;
}
