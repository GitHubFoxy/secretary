import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withAgyHooks } from './agy-hooks';

test('AGY блокирует только invoke_subagent и сохраняет настройки владельца после ошибки', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-home-'));
  const config = join(home, '.gemini/config');
  const original = JSON.stringify({ owner: { Stop: [{ command: 'true' }] } });
  let overlay = '';
  try {
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, 'hooks.json'), original);
    writeFileSync(join(config, 'config.json'), '{}');
    await expect(withAgyHooks(home, async dir => {
      overlay = join(home, dir);
      const effective = join(overlay, 'config');
      const hooks = JSON.parse(readFileSync(join(effective, 'hooks.json'), 'utf8'));
      expect(hooks.owner).toEqual(JSON.parse(original).owner);
      expect(readFileSync(join(effective, 'config.json'), 'utf8')).toBe('{}');
      const [group] = hooks['secretary-delegation'].PreToolUse;
      const match = new RegExp(group.matcher);
      expect(match.test('invoke_subagent')).toBe(true);
      for (const name of ['send', 'mcp_secretary_send', 'run_command', 'mcp_other_invoke_subagent'])
        expect(match.test(name)).toBe(false);
      const result = Bun.spawnSync(['sh', '-c', group.hooks[0].command], { cwd: effective });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString()).decision).toBe('deny');
      throw Error('ACP failed');
    })).rejects.toThrow('ACP failed');
    expect(existsSync(overlay)).toBe(false);
    expect(readFileSync(join(config, 'hooks.json'), 'utf8')).toBe(original);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
