// Fixed synthetic prompts only. Do not query devices to discover installed packages.
type Call = (args:Record<string,string>) => Promise<any>;
export async function phone(text:string, call:Call) {
  const cases:Record<string,string> = {
    'Проверь прокрутку на телефоне':'sample.catalog',
    'Покажи купоны в каталоге на телефоне':'sample.catalog',
    'Открой справку на телефоне':'sample.help',
    'Проверь недоступный экран на телефоне':'sample.blocked',
  };
  // The profile adds a one-line routing header, not a second instruction.
  const lines = text.split('\n');
  if (lines.length === 2 && Object.hasOwn(cases,lines[1]) &&
      (lines[0] === 'На моём телефоне · '+cases[lines[1]] ||
       lines[0] === 'На моём телефоне · Одно приложение из просьбы')) text = lines[1];
  if (!Object.hasOwn(cases,text)) return 'Запрос не входит в сценарий стенда.';
  const target = cases[text];
  const {protocol,registration,installed,allApps} = await call({action:'capabilities'});
  if (!registration || !Array.isArray(installed) ||
      !(protocol === 4 && allApps === true && !installed.length ||
        protocol === 3 && installed.includes(target))) return 'Нет доступа к приложению.';
  let screen = '';
  const scroll = text === 'Проверь прокрутку на телефоне';
  const actions = scroll ? ['open','inspect','click','scroll_down','inspect','back'] : ['open','inspect','click','input','back'];
  for (const [index,action] of actions.entries()) {
    // Let the synthetic ScrollView finish its animation before observing it again.
    if (actions[index-1] === "scroll_down") await Bun.sleep(850);
    const args:Record<string,string> = {target,action,registration};
    if (action !== 'open' && action !== 'inspect') args.screen = screen;
    if (action === 'click') args.element = target === 'sample.catalog' ? 'coupons' : 'help';
    if (action === 'input') Object.assign(args,{element:'search',text:target === 'sample.catalog' ? 'Крылья' : 'Правила'});
    const result = await call(args);
    if (result.status !== 'verified' || !result.screen) return target+' · '+action+' · результат не подтверждён.';
    if (target === 'sample.blocked' && action === 'inspect') return 'Ошибка проверки блокировки экрана.';
    screen = result.screen;
  }
  if (scroll) return target+' · подтверждены прокрутка и возврат.';
  return target+' · подтверждены открытие, чтение меню, переход, поиск и возврат.';
}
