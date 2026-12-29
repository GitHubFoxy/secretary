// Fixed Russian request and a closed vocabulary for the four synthetic cards only.
export const request = 'Сравни острые купоны с сырным соусом без наггетсов и добавь самый дешёвый в тестовую корзину';
type Element = {id:string; label:string; actions:string[]};
type Call = (args:Record<string,string>) => Promise<any>;

function parseCard(label:string) {
  const match = /^(Острые крылья \d+ шт\.|Острые стрипсы \d+ шт\.|Классический бургер)((?:, (?:картофель фри|наггетсы \d+ шт\.|сырный соус))*) · ([1-9]\d{0,4}) ₽$/.exec(label);
  if (!match) throw Error('Неизвестный состав');
  return {label, price:Number(match[3]), suitable:match[1].startsWith('Острые ') &&
    match[2].includes('сырный соус') && !match[2].includes('наггетсы')};
}

export async function shop(text:string, call:Call):Promise<string> {
  const command = text.trim().replace(/[.!]$/, '');
  const limit = / до ([1-9]\d{0,4}) ₽$/.exec(command);
  if ((limit ? command.slice(0,limit.index) : command) !== request)
    return 'Демо понимает только запрос из инструкции. Управление не запускалось.';
  let attempted = false;
  try {
    const caps = await call({action:'capabilities'});
    const target = 'rostics_demo';
    if (caps.devices !== 1 || !caps.available || caps.busy || !caps.registration ||
        caps.protocol !== 2 || !caps.installed.includes(target))
      return 'Нет доступа к тестовым купонам. Проверьте подключение и выбор приложения.';
    let screen = '';
    let elements:Element[] = [];
    async function step(action:string, element?:string) {
      const args:Record<string,string> = {action,target,registration:caps.registration};
      if (action !== 'inspect' && action !== 'open') args.screen = screen;
      if (element) {
        if (!elements.some(e => e.id === element && e.actions.includes(action))) throw Error('Нет кнопки');
        args.element = element;
      }
      const result = await call(args);
      if (result.status !== 'verified' || !result.screen || !Array.isArray(result.elements))
        throw Error('Нет подтверждения');
      screen = result.screen;
      elements = result.elements;
    }
    const label = (id:string) => elements.find(e => e.id === id)?.label;
    const cards = new Map<string,ReturnType<typeof parseCard>>();
    const empty = 'Корзина: 0. №1: 0, №2: 0, №3: 0, №4: 0';
    function observe() {
      if (label('count') !== empty || !label('search')) throw Error('Проверьте каталог');
      for (const e of elements) {
        const id = /^coupon_([1-4])$/.exec(e.id)?.[1];
        if (!id) continue;
        if (cards.has(id) && cards.get(id)?.label !== e.label) throw Error('Каталог изменился');
        cards.set(id,parseCard(e.label));
      }
    }
    await step('open');
    await step('inspect');
    if (label('count') && label('count') !== empty)
      return 'Корзина уже заполнена или её состав непонятен. Ничего не добавлял.';
    observe();
    for (let page = 0; cards.size < 4 && page < 4; page++) {
      await step(cards.has('4') ? 'scroll_up' : 'scroll_down');
      await step('inspect');
      observe();
    }
    if (cards.size !== 4) throw Error('Неполный каталог');
    const matches = [...cards].filter(([,c]) => c.suitable && c.price <= Number(limit?.[1] ?? Infinity))
      .sort((a,b) => a[1].price - b[1].price);
    if (!matches.length) return 'Сравнил четыре купона. Подходящих нет. Корзина осталась пустой.';
    const [[id,chosen]] = matches;
    const button = 'add_' + id;
    for (let page = 0; (!label(button) || !label('coupon_' + id)) && page < 4; page++) {
      const visible = elements.map(e => /^coupon_([1-4])$/.exec(e.id)?.[1]).filter(Boolean).map(Number);
      if (!visible.length) throw Error('Нет видимых купонов');
      await step(Number(id) < Math.min(...visible) ? 'scroll_up' : 'scroll_down');
      await step('inspect');
      observe();
    }
    if (label('coupon_' + id) !== chosen.label || !label(button)) throw Error('Нет выбранного купона');
    attempted = true;
    await step('click',button);
    const expected = 'Корзина: 1. ' + ['1','2','3','4'].map(n => '№'+n+': '+Number(n === id)).join(', ');
    if (label('count') !== expected) throw Error('Количество не подтверждено');
    await step('click','show_cart');
    if (label('count') !== expected || label('search') || label('show_cart') ||
        label('coupon_' + id) !== chosen.label || elements.filter(e => e.id.startsWith('coupon_')).length !== 1)
      throw Error('Корзина не подтверждена');
    const list = matches.map(([n,c]) => '№'+n+' — '+c.label).join('\n\n');
    return 'Подходящие купоны по цене от меньшей к большей:\n\n'+list+
      '\n\nПроверил корзину. В ней один купон №'+id+' за '+chosen.price+' ₽. Заказ не оформлял.';
  } catch {
    return attempted ? 'Результат не подтверждён. Проверьте корзину вручную. Повторного добавления не будет.'
      : 'Проверка остановлена. Не удалось подтвердить доступ или каталог. Ничего не добавлял.';
  }
}
