import {phoneCommand, trustedRequest} from '../../server/android-command.js';

const rostics = /rostic(?:['’]?s)?|ростик/iu;
export function phoneRequest(text) {
  if (/на android (?:и|или|либо) /iu.test(text)) return false;
  return /(?:покаж|проверь|посмотр|откро|найд|узна|сравн|прочита|подключ|управл|цен[ыау]|купоны)/iu.test(text) &&
    /(?:^|[^\p{L}])(?:(?:на|в)\s+(?:мо[её]м\s+)?(?:телефоне|android|андроиде?)|с\s+(?:моего\s+)?(?:телефона|android|андроида)|через\s+(?:мой\s+)?(?:телефон|android|андроид)|к\s+(?:моему\s+)?(?:телефону|android|андроиду))(?![\p{L}\d])/iu.test(text);
}

export function needsRostics(text, apps) {
  return rostics.test(text) && !apps.includes('ru.kfc.kfc_delivery');
}

// Offer a shortcut without intercepting an ordinary chat message.
export function offerMenu(text, {eligible, apk, active, pending}, restricted) {
  return !!(eligible && apk && !restricted && !active && !pending && rostics.test(text) &&
    /^(?:открой|покажи|посмотри|проверь|сравни|прочитай)\s/iu.test(text) &&
    /(?:меню|цен[ыу]|купоны)/iu.test(text) && !/сайт|интернет|онлайн|браузер|https?:|\n/iu.test(text));
}

export function phoneRoute(text, {eligible,ready,apps,host,allApps,trusted,trustHost}, restricted) {
  const cmd = phoneCommand(text);
  if (cmd === 'off') return 'off';
  if (cmd) {
    if (cmd === 'invalid' || !eligible || restricted) return 'blocked';
    return host ? cmd : 'profile';
  }
  if (!eligible || !(phoneRequest(text) || (trustHost && trustedRequest(text)))) return;
  if (restricted) return 'blocked';
  if (trusted && host) return;
  if (!host || !ready || (!allApps && needsRostics(text, apps))) return 'profile';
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
