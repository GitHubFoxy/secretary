export const slashToken = text => /(?:^|\s)\/([^\s/]*)$/.exec(text);

const androidCommands = [
  {name:'android apps', description:'Показать приложения телефона'},
  {name:'android off', description:'Отключить управление телефоном'},
  {name:'android on', description:'Запросить доступ к управлению телефоном'},
];

export function filterCommands(commands, text, secretary = false) {
  const match = slashToken(text);
  if (!match) return [];
  const query = match[1].toLocaleLowerCase();
  if (secretary && !text.slice(0, match.index).trim()) {
    commands = [...androidCommands, ...commands];
  }
  const seen = new Set();
  return commands.filter(({name}) => {
    if (seen.has(name) || !name.toLocaleLowerCase().includes(query)) return false;
    seen.add(name);
    return true;
  });
}
