import { existsSync } from 'node:fs';
import { join } from 'node:path';

// The Windows desktop app bundles the CLI without exporting it on PATH.
export function desktopCodexDir(location: string, exists = existsSync) {
  const root = location.trim();
  if (!/^[a-z]:\\[^\r\n;]+\\OpenAI\.Codex_[^\\;]+__2p2nqsd0c76g0$/i.test(root)) return;
  const dir = join(root, 'app', 'resources');
  return exists(join(dir, 'codex.exe')) ? dir : undefined;
}

export async function discoverDesktopCodex() {
  if (process.platform !== 'win32' || Bun.which('codex')) return;
  const shell = join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  try {
    const child = Bun.spawn([shell,'-NoProfile','-NonInteractive','-Command',
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-AppxPackage OpenAI.Codex | Select-Object -First 1).InstallLocation'], {
      stdin:'ignore', stdout:'pipe', stderr:'ignore', windowsHide:true, signal:AbortSignal.timeout(10_000),
    });
    const [exit, location] = await Promise.all([child.exited,child.stdout.text()]);
    const dir = exit===0 && desktopCodexDir(location);
    if (dir) process.env.PATH = [process.env.PATH,dir].filter(Boolean).join(';');
  } catch {
    // Desktop Codex is optional. Other installed CLIs must still be discoverable.
  }
}
