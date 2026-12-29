import {phoneCommand} from '../../server/android-command.js';

const rostics = /rostic(?:['’]?s)?|ростик/iu;
export function phoneRequest(text) {
  if (/на android (?:и|или|либо) /iu.test(text)) return false;
  return /(?:покаж|проверь|посмотр|откро|найд|узна|сравн|прочита|подключ|управл|цен[ыау]|купоны)/iu.test(text) &&
    /(?:^|[^\p{L}])(?:(?:на|в)\s+(?:мо[её]м\s+)?(?:телефоне|android|андроиде?)|с\s+(?:моего\s+)?(?:телефона|android|андроида)|через\s+(?:мой\s+)?(?:телефон|android|андроид)|к\s+(?:моему\s+)?(?:телефону|android|андроиду))(?![\p{L}\d])/iu.test(text);
}

export function needsRostics(text, apps) {
  return rostics.test(text) && !apps.includes('ru.kfc.kfc_delivery');
}

export function phoneRoute(text, {eligible,ready,apps,host,allApps}, restricted) {
  const cmd = phoneCommand(text);
  if (cmd === 'off') return 'off';
  if (cmd) {
    if (cmd === 'invalid' || !eligible || restricted) return 'blocked';
    return host ? cmd : 'profile';
  }
  if (!eligible || !phoneRequest(text)) return;
  if (restricted) return 'blocked';
  if (!host || !ready || (!allApps && needsRostics(text, apps))) return 'profile';
}
