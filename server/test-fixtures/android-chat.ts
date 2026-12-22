// One isolated conversation. No persistence, accounts, contacts API or transport.
export function testChat() {
  const contacts = ['Мира Тест', 'Лина Пример'];
  const inbox: {recipient:string, text:string}[] = [];
  let draft: {recipient?:string, text:string} | undefined;
  function say(line:string) {
    if (line === 'отмена') {
      draft = undefined;
      return 'Отменено';
    }
    const message = /^напиши жене[, ]+(.+)$/iu.exec(line);
    if (message) {
      draft = {text:message[1]};
      return 'Кому именно? ' + contacts.join(' или ');
    }
    if (!draft) return 'Нет черновика';
    if (contacts.includes(line)) draft.recipient = line;
    else if (line === 'подтверждаю' && draft.recipient) {
      inbox.push({recipient:draft.recipient, text:draft.text});
      draft = undefined;
      return 'Доставлено только в тестовый чат';
    } else {
      draft = undefined;
      return 'Отменено';
    }
    return `Отправить «${draft.text}» → ${draft.recipient}? Ответьте «подтверждаю»`;
  }
  return {say, inbox};
}
