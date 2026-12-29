import { expect, test } from 'bun:test';
import { filterCommands } from './slash-commands.js';

test('фильтрует команды только после начального слеша', () => {
  const commands = [{name:'Alpha'}, {name:'beta'}];
  expect(filterCommands(commands, '/LP')).toEqual([commands[0]]);
  expect(filterCommands(commands, '/')).toEqual(commands);
  expect(filterCommands(commands, 'текст /a')).toEqual(commands);
  expect(filterCommands(commands, '/alpha текст')).toEqual([]);
});

test('находит команду после переноса и не открывает её внутри URL', () => {
  const commands = [{name:'review'}];
  expect(filterCommands(commands, 'текст\n/rev')).toEqual(commands);
  expect(filterCommands(commands, 'https://example.com/rev')).toEqual([]);
});

test('для /improve показывает первое совпадение каждого имени в исходном порядке', () => {
  const skill = {name:'improve-codebase-architecture', description:'Разбор архитектуры', path:'/project/SKILL.md'};
  const other = {name:'improve-tests', description:skill.description};
  const commands = [skill, {...skill, path:'/user/SKILL.md'}, other, skill];
  expect(filterCommands(commands, 'Проверь /improve')).toEqual([skill, other]);
});

test('в основном чате /androi доступен без ответа Host и не дублирует его команды', () => {
  const names = ['android apps', 'android off', 'android on'];
  for (const commands of [[], [{name:'android apps'}, {name:'android off'}]]) {
    expect(filterCommands(commands, '/androi', true).map(c => c.name)).toEqual(names);
  }
  expect(filterCommands([], '/androi', false)).toEqual([]);
  expect(filterCommands([], 'текст /androi', true)).toEqual([]);
});
