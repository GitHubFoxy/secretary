import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentCommands, agentSkills } from './agent-skills';
import { parseCodexSkills, slashCommands } from './commands';
import type { Sessions } from './sessions';

test('каталог сессии читает включённые навыки, сохраняет ограничения и обновляется без кеша', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'catalog-'));
  const env = process.env.PATH;
  const row = {id:2, harness:'codex', folder, model:'fixture', node_id:null, hidden:0};
  let denied = false;
  const sessions = {
    harnesses:['codex'],
    getLocal(id:number) {
      if (id !== row.id) throw Error('Нет чата');
      return {info:row, requireAccess() { if (denied) throw Error('Нет доступа'); }};
    },
  } as unknown as Sessions;
  try {
    process.env.PATH = folder;
    for (const name of ['codex', 'opencode']) {
      writeFileSync(join(folder,name), `#!/bin/sh
exec "${process.execPath}" "${import.meta.dir}/test-fixtures/fake-${name}.ts"
`, {mode:0o755});
    }
    mkdirSync(join(folder,'.agents','skills','unlisted'), {recursive:true});
    writeFileSync(join(folder,'.agents','skills','unlisted','SKILL.md'),'private');
    const skill = (name:string, scope:string) => ({name,scope,path:'/private/'+scope+'/'+name,enabled:true,description:'Описание '+name});
    const skills = [skill('one','user'), skill('two','repo'),
      {...skill('three','user'), path:'/private/plugins/cache/plugin/version/skills/three/SKILL.md'},
      skill('same','repo'), skill('same','user'), {...skill('disabled','user'),enabled:false}];
    const save = () => writeFileSync(join(folder,'skills.fixture.json'), JSON.stringify(skills));
    save();
    await slashCommands('codex',folder);
    const result = await agentSkills(sessions,2);
    expect(result.items.map(i => [i.name,i.sources,i.ambiguous])).toEqual([
      ['one',['Общие'],false], ['same',['Проект','Общие'],true], ['three',['Плагин'],false], ['two',['Проект'],false]
    ]);
    expect(result.items[0].description).toBe('Описание one');
    expect(JSON.stringify(result)).not.toContain('/private');
    skills.push(skill('added','repo'));
    save();
    expect((await agentSkills(sessions,2)).items[0].name).toBe('added');
    expect((await slashCommands('codex',folder)).some(c => c.name === 'added')).toBe(true);
    // Both adapters consume the same Codex source. Refresh in either profile
    // must also update the other adapter's already cached slash commands.
    await slashCommands('opencode',folder,true);
    const plugin = {...skill('attached','user'),pluginId:'fixture'};
    skills.push(plugin);
    save();
    const attached = (await agentSkills(sessions,2)).items.find(i=>i.name==='attached');
    expect(attached).toMatchObject({skill:true, description:'Описание attached', sources:['Плагин']});
    expect((await slashCommands('opencode',folder,true)).some(c=>c.name==='attached')).toBe(true);
    expect((await slashCommands('codex',folder)).some(c=>c.name==='attached')).toBe(true);
    plugin.enabled=false;
    save();
    row.harness = 'opencode';
    sessions.harnesses.push('opencode');
    skills.push(skill('review','user'));
    save();
    const mixed = await agentSkills(sessions,2);
    expect(mixed.items.some(i=>i.name==='attached')).toBe(false);
    expect((await slashCommands('codex',folder)).some(c=>c.name==='attached')).toBe(false);
    expect(mixed.items.filter(i => i.name === 'review')).toMatchObject([{skill:false, ambiguous:false}]);
    expect(mixed.items.some(i => i.name === 'added')).toBe(true);
    expect((await agentCommands(sessions,2)).commands.some(c => c.name === 'added')).toBe(true);
    sessions.harnesses.shift();
    expect((await agentCommands(sessions,2)).commands.map(c => c.name)).toEqual(['review']);
    expect((await agentSkills(sessions,2)).items.map(i => i.name)).toEqual(['review']);
    const changed = agentSkills(sessions,2);
    row.model = 'different';
    await expect(changed).rejects.toThrow('Агент изменился');
    const reading = agentSkills(sessions,2);
    denied = true;
    await expect(reading).rejects.toThrow('Нет доступа');
    denied = false;
    row.hidden = 1;
    await expect(agentSkills(sessions,2)).rejects.toThrow('недоступен');
    row.hidden = 0;
    sessions.harnesses.push('codex');
    expect((await agentCommands(sessions,2)).commands.some(c=>c.name==='added')).toBe(true);
    row.harness = 'codex';
    rmSync(join(folder,'codex'));
    await expect(agentSkills(sessions,2)).rejects.toThrow('Не удалось получить каталог');
    row.harness = 'opencode';
    expect((await agentCommands(sessions,2)).commands.map(c=>c.name)).toEqual(['review']);
    expect((await agentSkills(sessions,2)).warning).toContain('Codex');
    sessions.harnesses.length = 0;
    await expect(agentSkills(sessions,2)).rejects.toThrow('недоступен');
  } finally {
    process.env.PATH = env;
    rmSync(folder,{recursive:true,force:true});
  }
});

test('каталог не включает навыки из другой рабочей папки', () => {
  const skill = {name:'other',enabled:true,path:'/private'};
  expect(parseCodexSkills({data:[{skills:[skill]}]}, '/current')).toEqual([]);
  expect(parseCodexSkills({data:[{cwd:'/other',skills:[skill]}]}, '/current')).toEqual([]);
});
