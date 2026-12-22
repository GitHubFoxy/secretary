import { checkAccess, type Access } from '../skill-runtime';

type Contact = {id:string; name:string; relation:string};
type Preview = {id:string; recipient:string; name:string; text:string};

const required: Access = {capabilities:['fixture.message'], permissions:['fixture.write']};

// A single synthetic conversation. No Android bridge, network, contacts API or database.
export function testChat(context: readonly Contact[]) {
  const contacts = context.map(contact => ({...contact}));
  const inbox: {recipient:string; text:string}[] = [];
  let available: Access = {capabilities:['fixture.message'], permissions:['fixture.write']};
  let draft: {text:string; choices:Contact[]} | undefined;
  let preview: Preview | undefined;

  function cancel() {
    draft = undefined;
    preview = undefined;
  }

  function select(id:string) {
    preview = undefined;
    const matches = draft?.choices.filter(contact => contact.id === id);
    if (!draft || matches?.length !== 1) throw new Error('Неоднозначный или неизвестный получатель');
    const {name} = matches[0];
    preview = {id:crypto.randomUUID(), recipient:id, name, text:draft.text};
    return {...preview};
  }

  function request(line:string) {
    cancel();
    const match = /^напиши (\S+?), (.+)$/iu.exec(line);
    if (!match || !match[2].trim()) throw new Error('Нужны адресат и текст');
    const choices = contacts.filter(contact => contact.relation === match[1]);
    if (!choices.length) throw new Error('Нет получателя в контексте');
    draft = {text:match[2], choices};
    if (choices.length === 1) return {preview:select(choices[0].id)};
    return {choices:choices.map(({id,name}) => ({id,name}))};
  }

  function decide(approval: Preview, consent: boolean) {
    const expected = preview;
    if (!expected || approval.id !== expected.id) throw new Error('Нет актуального подтверждения');
    cancel();
    if (consent !== true) return 'declined';
    if (approval.recipient !== expected.recipient || approval.name !== expected.name || approval.text !== expected.text)
      throw new Error('Получатель или текст изменились');
    checkAccess(required, available);
    inbox.push({recipient:expected.recipient, text:expected.text});
    return 'recorded';
  }

  return {request, select, decide, cancel, inbox,
    revoke() { available = {...available, permissions:[]}; },
  };
}
