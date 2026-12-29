import {phoneCommand} from '../../server/android-command.js';

const rostics = /rostic(?:['’]?s)?|ростик/iu;
export function phoneRequest(text) {
  return /(?:покаж|проверь|посмотр|откро|найд|узна|сравн|прочита|подключ|управл|цен[ыау]|купоны)/iu.test(text) &&
    /(?:на|с|в|через|к)\s+(?:(?:мо[её]м|мой|моего|моему)\s+)?(?:телефон|android|андроид)/iu.test(text);
}

export function needsRostics(text, apps) {
  return rostics.test(text) && !apps.includes('ru.kfc.kfc_delivery');
}

export function phoneRoute(text, {eligible,ready,apps,host}, restricted) {
  const cmd = phoneCommand(text);
  if (cmd === 'off') return 'off';
  if (cmd) {
    if (cmd === 'invalid' || !eligible || restricted) return 'blocked';
    return host ? cmd : 'profile';
  }
  if (!eligible || !phoneRequest(text)) return;
  if (restricted) return 'blocked';
  if (!host || !ready || needsRostics(text, apps)) return 'profile';
}
