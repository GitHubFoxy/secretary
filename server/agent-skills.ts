import { slashCommands, refreshCommands, type SlashCommand } from './commands';
import { hostDenial } from './model-policy';
import { isInternal, SECRETARY_ID } from './session-id';
import type { Sessions } from './sessions';

const sources = new Map([
  ['repo', 'Проект'], ['user', 'Общие'], ['system', 'Встроенные'],
  ['admin', 'Администратор'], ['plugin', 'Плагин'],
]);

function catalog(commands: SlashCommand[], harness: string) {
  const rows = new Map<string, {name:string; description:string; sources:string[]; skill:boolean; ambiguous:boolean}>();
  for (const command of commands) {
    const {name, description, path, scope} = command;
    if (!name.trim()) continue;
    const source = sources.get(scope ?? '') ?? (path ? 'Codex' : harness);
    const previous = rows.get(name);
    if (previous) {
      previous.ambiguous = true;
      if (!previous.sources.includes(source)) previous.sources.push(source);
      continue;
    }
    rows.set(name, {name, description:typeof description === 'string' ? description : '',
      sources:[source], skill:!!path, ambiguous:false});
  }
  return [...rows.values()].sort((a,b) => a.name.localeCompare(b.name));
}

async function withAgent<T>(sessions: Sessions, id: unknown, read: (harness:string, folder:string, codex:boolean) => Promise<T>) {
  if (!Number.isSafeInteger(id)) throw Error('Неверный номер чата');
  function target() {
    const session = sessions.getLocal(id);
    session.requireAccess();
    const row = session.info;
    if (row.hidden || row.orphaned_worker || (row.id !== SECRETARY_ID && isInternal(row)) ||
        hostDenial(sessions.harnesses, row)) throw Error('Каталог недоступен для этого агента');
    return row;
  }

  const {harness, folder, model} = target();
  const codex = sessions.harnesses.includes('codex');
  const result = await read(harness, folder, codex).catch(() => {
    throw Error('Не удалось получить каталог агента. Проверьте подключение и вход.');
  });
  const current = target();
  if (codex !== sessions.harnesses.includes('codex') || current.harness !== harness || current.folder !== folder || current.model !== model) throw Error('Агент изменился. Обновите список.');
  return {harness, result};
}

export async function agentCommands(sessions: Sessions, id: unknown) {
  const {result} = await withAgent(sessions, id, slashCommands);
  return {commands:result};
}

export async function agentSkills(sessions: Sessions, id: unknown) {
  const {harness, result} = await withAgent(sessions, id, refreshCommands);
  return {id, harness, items:catalog(result.commands, harness),
    warning:result.incomplete ? 'Не удалось проверить дополнительные навыки Codex.' : null};
}
