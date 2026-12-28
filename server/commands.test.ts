import { expect, test } from 'bun:test';
import { parseAgyCommands, parseClaudeCommands, parseCodexSkills, parseOpencodeCommands } from './commands';

test('команды Claude исключают compact и ошибки не скрываются', () => {
  expect(parseClaudeCommands({response:{subtype:'success', response:{commands:[{name:'compact'}, {name:'test', description:'описание'}]}}})).toEqual([{name:'test', description:'описание'}]);
  expect(() => parseClaudeCommands({response:{subtype:'error'}})).toThrow();
});

test('Codex возвращает только включённые skills с путями', () => {
  expect(parseCodexSkills({data:[{skills:[{name:'one', path:'/one', enabled:true}, {name:'two', path:'/two', enabled:false}]}]})).toEqual([{name:'one', path:'/one', description:''}]);
  expect(() => parseCodexSkills({data:[{errors:[{message:'ошибка'}]}]})).toThrow('ошибка');
});

test('Agy возвращает команды ACP кроме compact и не скрывает ошибки', () => {
  expect(parseAgyCommands({ availableCommands: [{ name: 'compact', description: 'сжать' }, { name: 'plan', description: 'план' }, { name: 'x' }] }))
    .toEqual([{ name: 'plan', description: 'план' }, { name: 'x', description: '' }]);
  expect(() => parseAgyCommands({})).toThrow('Antigravity CLI не вернул список команд');
});

test('OpenCode возвращает команды кроме compact, skills выполняет сам', () => {
  expect(parseOpencodeCommands({availableCommands:[{name:'compact', description:'сжать'}, {name:'review', description:'ревью'}, {name:'x'}]})).toEqual([{name:'review', description:'ревью'}, {name:'x', description:''}]);
  expect(() => parseOpencodeCommands({})).toThrow();
});

test('Claude сообщает источник, но не гарантирует, что команда является навыком', () => {
  const commands = [{name:'a',source:'project'}, {name:'b',source:'user'}, {name:'c',source:'/private'}];
  const list=parseClaudeCommands({response:{subtype:'success',response:{commands}}});
  expect(list.map(c=>c.scope)).toEqual(['repo','user',undefined]);
  expect(list.every(c=>!c.path)).toBe(true);
  expect(JSON.stringify(list)).not.toContain('/private');
});
