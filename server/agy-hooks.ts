import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

// agy acp читает глобальные hooks только из <gemini-dir>/config/hooks.json.
// Оставляем профиль и историю общими, а правила добавляем только для этого хода.
export async function withAgyHooks<T>(home: string, run: (dir: string) => Promise<T>): Promise<T> {
  const profile = join(home, '.gemini');
  const overlay = await mkdtemp(join(home, '.secretary-agy-'));
  try {
    await mkdir(join(overlay, 'config'));
    for (const sub of ['', 'config']) {
      const source = join(profile, sub);
      const names = await readdir(source).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      for (const name of names) {
        if (name === (sub ? 'hooks.json' : 'config')) continue;
        await symlink(join(source, name), join(overlay, sub, name));
      }
    }
    const original = await readFile(join(profile, 'config/hooks.json'), 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '{}';
      throw error;
    });
    const hooks = JSON.parse(original);
    if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) throw Error('Некорректный hooks.json AGY');
    const deny = JSON.stringify({ decision: 'deny', reason: 'Use Secretary MCP send for delegation when available.' });
    hooks['secretary-delegation'] = {
      enabled: true,
      PreToolUse: [{ matcher: '^invoke_subagent$', hooks: [{ type: 'command', command: `printf '%s\\n' '${deny}'` }] }],
    };
    await writeFile(join(overlay, 'config/hooks.json'), JSON.stringify(hooks), { mode: 0o600 });
    return await run(basename(overlay));
  } finally {
    await rm(overlay, { recursive: true, force: true });
  }
}
