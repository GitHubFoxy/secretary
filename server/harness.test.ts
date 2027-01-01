import { afterAll, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeTurn } from './claude';
import { codexTurn } from './codex';
import { opencodeTurn } from './opencode';
import { slashCommands } from './commands';
import { harnessTiming, type Turn } from './harness';
import { ensurePersona, SECRETARY_PROMPT } from './persona';

const root = mkdtempSync(join(tmpdir(), 'secretary-harness-'));
const bin = join(root, 'bin');
mkdirSync(bin);
for (const name of ['claude', 'codex', 'opencode']) {
  writeFileSync(join(bin, name), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(import.meta.dir, 'test-fixtures', `fake-${name}.ts`))} "$@"\n`);
  chmodSync(join(bin, name), 0o755);
}
process.env.PATH = `${bin}:${process.env.PATH}`;
harnessTiming.interruptDeadlineMs = 300;
afterAll(() => rmSync(root, { recursive: true, force: true }));

let folders = 0;
function run(turn: Turn, text: string, { resumeId = null as string | null, folder = 'f', persona = false, compact = false, legacyProcedureCheck = undefined as Parameters<Turn>[0]['legacyProcedureCheck'] } = {}) {
  const dir = join(root, `${folder}-${++folders}`);
  mkdirSync(dir);
  if (persona) {
    writeFileSync(join(dir, 'AGENTS.md'), '# Старые правила\n\n## Предпочтения владельца\n\nЛюблю чай.\n\n## Системный контракт (лучше не менять)\n\nСтарый контракт.\n');
    ensurePersona(dir);
  }
  const interrupt = new AbortController(), stop = new AbortController();
  const log: string[] = [];
  const previews: (string | null)[] = [];
  const result = turn({
    onPreview: text => previews.push(text),
    folder: dir, model: 'm', reasoning: null, resumeId, compact, legacyProcedureCheck, secretary: persona, systemPrompt: persona ? SECRETARY_PROMPT : undefined, interrupt: interrupt.signal, stop: stop.signal,
    onSessionId: id => log.push(`session ${id}`),
    onEvent: event => { const answer = event.result || event.params?.item?.text || event.text; if (answer) log.push(answer); },
    onDispatching: () => log.push('dispatching'),
    onAccepted: () => log.push('accepted'),
  }, text, []);
  const calls = () => existsSync(join(dir, 'calls.log')) ? readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return { result, previews, log, calls, interrupt, stop, dir };
}
const until = async (check: () => boolean) => { for (let i = 0; !check(); i++) { if (i > 400) throw new Error('timeout'); await Bun.sleep(10); } };

test('Codex resumes ordinary chat and compaction without fetching turns', async () => {
  for (const compact of [false, true]) {
    const t = run(codexTurn, 'новая задача', { resumeId: 'codex-thread', compact });
    await t.result;
    expect(JSON.parse(readFileSync(join(t.dir, 'resume.json'), 'utf8'))).toMatchObject({
      threadId: 'codex-thread', excludeTurns: true,
    });
  }
});

test('Codex blocks legacy procedure input before both dispatch and compaction', async () => {
  for (const compact of [false, true]) {
    const t = run(codexTurn, 'новая задача', {
      folder: 'legacy-procedure', resumeId: 'codex-thread', compact, legacyProcedureCheck: messages => {
        expect(messages).toEqual(['Служебное сообщение']);
        return true;
      },
    });
    await expect(t.result).rejects.toThrow('правило прежней версии');
    expect(t.calls()).toEqual([]);
    expect(t.log).toEqual([]);
  }
});

for (const [name, turn, resumeKey] of [['claude', claudeTurn, 'resume'], ['codex', codexTurn, 'thread']] as const) {
  test(`${name}: ход отдаёт ответ, принимает сообщение один раз и продолжает сессию`, async () => {
    const t = run(turn, 'привет', { resumeId: `${name}-old` });
    expect(await t.result).toBe(true);
    expect(t.log.filter(entry => !entry.startsWith('session'))).toEqual(['dispatching', 'accepted', 'ANSWER привет']);
    if (name === 'codex') expect(t.calls()[0].summary).toBe('auto');
    expect(t.calls()[0][resumeKey]).toBe(name === 'claude' ? 'claude-old' : 'codex-thread');
  });

  test(`${name}: прерывание завершает долгий ход`, async () => {
    const t = run(turn, 'LONG');
    await until(() => t.log.includes('accepted'));
    t.interrupt.abort();
    expect(await t.result).toBe(false);
  });
}

test('claude: упавший harness отдаёт владельцу код выхода и конец stderr', async () => {
  await expect(run(claudeTurn, 'CRASH').result).rejects.toThrow('Claude Code завершился с кодом 1: Invalid API key · Please run /login');
});

test('claude: ход, который игнорирует прерывание, убивается после дедлайна', async () => {
  const t = run(claudeTurn, 'STUBBORN');
  await until(() => t.log.includes('accepted'));
  t.interrupt.abort();
  expect(await t.result).toBe(false);
});

test('codex: зависший turn/start убивается после дедлайна, сообщение отправлено, но не принято', async () => {
  const t = run(codexTurn, 'HANG');
  await until(() => t.calls().length > 0);
  t.interrupt.abort();
  await expect(t.result).rejects.toThrow();
  expect(t.log).not.toContain('accepted');
  expect(t.log).toContain('dispatching');
});

test('codex: прерывание до turn/start отменяет отправку', async () => {
  const t = run(codexTurn, 'не отправлять', { folder: 'slow-thread' });
  await Bun.sleep(50);
  t.interrupt.abort();
  expect(await t.result).toBe(false);
  expect(t.log).not.toContain('dispatching');
  expect(t.calls()).toEqual([]);
});

test('codex без входа показывает команду для авторизации до отправки', async () => {
  const t = run(codexTurn, 'привет', { folder: 'no-auth' });
  await expect(t.result).rejects.toThrow('codex login --device-auth');
  expect(t.log).not.toContain('dispatching');
  expect(t.calls()).toEqual([]);
});

for (const [name, turn] of [['claude', claudeTurn], ['codex', codexTurn]] as const) {
  test(`${name}: существующая установка получает новые правила и сохраняет предпочтения`, async () => {
    const t = run(turn, 'привет', { persona: true, resumeId: 'existing-session' });
    expect(await t.result).toBe(true);
    expect(t.calls()[0].prompt).toContain('Говори как живой человек');
    expect(readFileSync(join(t.dir, 'AGENTS.md'), 'utf8')).toBe('## Предпочтения владельца\n\nЛюблю чай.\n\n');
    expect(readFileSync(join(t.dir, 'AGENTS.md.bak'), 'utf8')).toContain('Старый контракт.');
    expect(readFileSync(join(t.dir, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n');
    if (name === 'codex') {
      expect(t.calls()[0].prompt).toContain('Люблю чай.');
      expect(t.calls()[0].model).toBe('m');
    }
  });
}

test('миграция старого файла по умолчанию сохраняет пустые предпочтения', () => {
  const dir = join(root, 'old-default');
  mkdirSync(dir);
  const old = '# Secretary Agent\n\n## Предпочтения владельца\n\n*(Пока пусто — заполняется по просьбе владельца.)*\n\n## Системный контракт (лучше не менять)\n\nКонтракт.\n';
  writeFileSync(join(dir, 'AGENTS.md'), old);
  ensurePersona(dir);
  ensurePersona(dir);
  expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toBe('## Предпочтения владельца\n\n*(Пока пусто — заполняется по просьбе владельца.)*\n\n');
  expect(readFileSync(join(dir, 'AGENTS.md.bak'), 'utf8')).toBe(old);
});

test('миграция persona сохраняет блок Owner с именем', () => {
  const dir = join(root, 'owner-block');
  mkdirSync(dir);
  writeFileSync(join(dir, 'AGENTS.md'),
    '# Старые правила\n\n## Предпочтения владельца\n\nЛюблю чай.\n\n<!-- secretary:owner -->\n## Owner\n\nВладельца зовут **Михаил**. Обращайся к нему по имени.\n<!-- /secretary:owner -->\n\n## Системный контракт (лучше не менять)\n\nСтарый контракт.\n');
  ensurePersona(dir);
  const text = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
  expect(text).toContain('Люблю чай.');
  expect(text).toContain('Владельца зовут **Михаил**');
  expect(text).not.toContain('Системный контракт');
  expect(text.match(/secretary:owner/g)).toHaveLength(2);
});

test('opencode: ход отдаёт ответ, принимает сообщение один раз и продолжает сессию', async () => {
  const t = run(opencodeTurn, 'привет', { resumeId: 'opencode-old' });
  expect(await t.result).toBe(true);
  expect(t.log.filter(entry => !entry.startsWith('session'))).toEqual(['dispatching', 'accepted', 'ANSWER привет']);
  expect(t.calls().filter(call => call.text).map(call => call.session)).toEqual(['opencode-old']);
  expect(t.previews).toEqual(['ANSWER ', 'ANSWER привет', null]);
});

test('opencode: частичный NO_REPLY не виден в чате', async () => {
  const t = run(opencodeTurn, 'silent');
  expect(await t.result).toBe(true);
  expect(t.previews).toEqual([]);
});

test('opencode: прерывание завершает долгий ход', async () => {
  const t = run(opencodeTurn, 'LONG');
  await until(() => t.previews.length > 0);
  expect(t.log).toContain('accepted');
  expect(t.previews).toEqual(['начало']);
  t.interrupt.abort();
  expect(await t.result).toBe(false);
  expect(t.previews).toEqual(['начало', null]);
});

test('opencode: зависший session/prompt убивается после дедлайна, сообщение отправлено, но не принято', async () => {
  const t = run(opencodeTurn, 'HANG');
  await until(() => t.calls().some(call => call.text));
  t.interrupt.abort();
  await expect(t.result).rejects.toThrow();
  expect(t.log).not.toContain('accepted');
  expect(t.log).toContain('dispatching');
});

test('opencode: прерывание до session/prompt отменяет отправку', async () => {
  const t = run(opencodeTurn, 'не отправлять', { folder: 'slow-resume' });
  await Bun.sleep(50);
  t.interrupt.abort();
  expect(await t.result).toBe(false);
  expect(t.log).not.toContain('dispatching');
  expect(t.calls().filter(call => call.text)).toEqual([]);
});

test('opencode без входа показывает команду для авторизации', async () => {
  const t = run(opencodeTurn, 'привет', { folder: 'no-auth' });
  await expect(t.result).rejects.toThrow('opencode auth login');
  expect(t.log).not.toContain('accepted');
});

test('opencode: упавший harness отдаёт владельцу код выхода и конец stderr', async () => {
  await expect(run(opencodeTurn, 'CRASH').result).rejects.toThrow('OpenCode завершился с кодом 1: connection refused');
});

test('opencode: исчерпанная квота доходит до хода сырой JSON-RPC ошибкой provider.quota', async () => {
  const t = run(opencodeTurn, 'привет', { folder: 'quota' });
  await expect(t.result).rejects.toThrow('"errorName":"provider.quota"');
  expect(t.log).toContain('dispatching');
});

test('opencode: compact принимается и с обновлением сжатия, и без него', async () => {
  for (const folder of ['f', 'quiet-compact']) {
    const t = run(opencodeTurn, '/compact', { folder, resumeId: 'opencode-old', compact: true });
    expect(await t.result).toBe(true);
    expect(t.log).toContain('dispatching');
    expect(t.log).toContain('accepted');
    expect(t.calls().filter(call => call.text)).toEqual([{ text: '/compact', session: 'opencode-old' }]);
  }
});

test('opencode: загрузка команд удаляет пустую сессию листинга', async () => {
  const dir = join(root, `commands-${++folders}`);
  mkdirSync(dir);
  const commands = await slashCommands('opencode', dir);
  expect(commands).toContainEqual({ name: 'review', description: 'review changes' });
  const calls = readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  expect(calls).toContainEqual({ delete: 'opencode-session' });
});

test('opencode: системный промпт едет файлом в OPENCODE_CONFIG_CONTENT поверх настроек владельца', async () => {
  const previous = process.env.OPENCODE_CONFIG_CONTENT;
  process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ model: 'pag/custom', permissions: [] });
  try {
    const t = run(opencodeTurn, 'привет', { persona: true, resumeId: 'existing-session' });
    expect(await t.result).toBe(true);
    const config = JSON.parse(t.calls().find(call => call.setup)?.config);
    expect(config.model).toBe('pag/custom');
    expect(config.permissions).toEqual([{ action: '*', resource: '*', effect: 'allow' }, { action: 'websearch', resource: '*', effect: 'deny' }, { action: 'subagent', resource: '*', effect: 'deny' }]);
    expect(config.instructions).toHaveLength(1);
    expect(readFileSync(config.instructions[0], 'utf8')).toBe(SECRETARY_PROMPT);
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT = previous;
  }
});

test('спавн: setsid идёт абсолютным путём, пропавшая папка даёт маркер для понятной ошибки', async () => {
  const { spawnHarness } = await import('./harness');
  const { friendlyErrorMessage } = await import('./chat');
  const interrupt = new AbortController(), stop = new AbortController();
  expect(() => spawnHarness(['echo', 'hi'], join(root, 'нет-такой-папки'), { interrupt: interrupt.signal, stop: stop.signal }))
    .toThrow('SESSION_FOLDER_MISSING');
  try {
    spawnHarness(['echo', 'hi'], join(root, 'нет-такой-папки'), { interrupt: interrupt.signal, stop: stop.signal });
  } catch (error) {
    expect(friendlyErrorMessage(error)).toBe('Папка сессии отсутствует. Восстановите её по прежнему пути и повторите отправку.');
  }
  const dir = join(root, 'spawn-ok');
  mkdirSync(dir, { recursive: true });
  const harness = spawnHarness(['echo', 'hi'], dir, { interrupt: interrupt.signal, stop: stop.signal }, {});
  await harness.close();
});

for (const [name, turn] of [['claude', claudeTurn], ['codex', codexTurn], ['opencode', opencodeTurn]] as const) {
  test(`${name}: отмена во время подготовки не отправляет сообщение`, async () => {
    const t = run(turn, 'не отправлять');
    t.interrupt.abort();
    expect(await t.result).toBe(false);
    expect(t.log).not.toContain('dispatching');
    expect(t.calls()).toEqual([]);
  });
  test(`${name}: stop во время подготовки не отправляет сообщение`, async () => {
    const t = run(turn, 'не отправлять');
    t.stop.abort();
    expect(await t.result).toBe(false);
    expect(t.log).not.toContain('dispatching');
    expect(t.calls()).toEqual([]);
  });
}

test('opencode: длинный ответ не пересылается полностью с каждым токеном', async () => {
  const t = run(opencodeTurn, 'fragments');
  expect(await t.result).toBe(true);
  const answer = 'abcd'.repeat(512);
  expect(t.log.at(-1)).toBe(answer);
  expect(t.previews[0]).toBe('abcd');
  expect(t.previews.at(-1)).toBeNull();
  const snapshots = t.previews.filter((text): text is string => text !== null);
  expect(snapshots.at(-1)!.length).toBeGreaterThan(answer.length * 0.95);
  expect(snapshots.reduce((size, text) => size + text.length, 0)).toBeLessThan(34 * answer.length);
});

test('процесс Specialist добавляется один раз и после удаления не возвращается', () => {
  const dir = join(root, 'workflow');
  mkdirSync(dir);
  const path = join(dir, 'specialists.md');
  const owner = 'Не публикуй без разрешения.';
  writeFileSync(path, owner);
  ensurePersona(dir);
  ensurePersona(dir);
  const text = readFileSync(path,'utf8');
  expect(text.startsWith(owner)).toBe(true);
  expect(text.match(/Research →/g)).toHaveLength(1);
  writeFileSync(path, owner);
  ensurePersona(dir);
  expect(readFileSync(path,'utf8')).toBe(owner);
  rmSync(path);
  ensurePersona(dir);
  expect(existsSync(path)).toBe(false);
});

test('Codex показывает только части своего final_answer до завершения элемента', async () => {
  const turn = run(codexTurn,'STREAM');
  expect(await turn.result).toBe(true);
  expect(turn.previews).toEqual(['Первая','Первая часть',null]);
});

test('Claude останавливает ход при подмене модели до подтверждения и в ответе', async () => {
  for (const text of ['WRONG_MODEL', 'MODEL_CHANGED']) {
    const t = run(claudeTurn, text);
    await expect(t.result).rejects.toThrow('Claude Code подтвердил другую модель');
    expect(t.log).toEqual(text === 'WRONG_MODEL' ? ['dispatching'] : ['dispatching', 'session claude-session', 'accepted']);
    expect(t.calls()).toHaveLength(1);
  }
});

test('OpenCode не подставляет путь навыка из кеша после отключения Codex', async () => {
  for (const allowCodexSkills of [false, true]) {
    const t = run(async (options, text, images) => {
      const fixture = [{name:'QA', enabled:true, path:'/fixture/QA/SKILL.md', description:'test'}];
      writeFileSync(join(options.folder,'skills.fixture.json'), JSON.stringify(fixture));
      await slashCommands('opencode', options.folder, true);
      return opencodeTurn({...options, allowCodexSkills}, text, images);
    }, '/QA');
    await t.result;
    const sent = t.calls().find(call => call.text)?.text;
    expect(sent).toContain('/QA');
    expect(sent.includes('/fixture/QA/SKILL.md')).toBe(allowCodexSkills);
  }
});
