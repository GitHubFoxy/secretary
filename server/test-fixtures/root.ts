import { test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function testWithRoot(name: string, run: (root: string) => void | Promise<void>) {
  test(name, async () => {
    const root = mkdtempSync(join(tmpdir(), 'secretary-'));
    try {
      await run(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
