export const slashToken = text => /(?:^|\s)\/([^\s/]*)$/.exec(text);

export function filterCommands(commands, text) {
  const match = slashToken(text);
  if (!match) return [];
  const query = match[1].toLocaleLowerCase();
  const seen = new Set();
  return commands.filter(({name}) => {
    if (seen.has(name) || !name.toLocaleLowerCase().includes(query)) return false;
    seen.add(name);
    return true;
  });
}
