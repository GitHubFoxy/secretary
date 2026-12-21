// Inputs stay on Host. Only a fixed action code may leave this module.
export function toolAction(tool, input) {
  const name = tool.toLowerCase();
  if (name === 'mcp__secretary__list') return 'agents';
  if (name === 'mcp__secretary__read') return 'conversation';
  if (name === 'mcp__secretary__send') return 'assign';
  if (name === 'mcp__secretary__apps' && input?.action === 'list') return 'apps';
  if (!['bash','shell','exec','execute','exec_command','run_command','run_shell_command'].includes(name)) return;
  const raw = input?.command ?? input?.cmd;
  if (typeof raw !== 'string') return;
  // Codex wraps shell invocations. Do not infer a target from prose or arbitrary output.
  const command = raw.trim().replace(/^(?:\/[^\s]+\/)?(?:bash|zsh|sh) -l?c (['"])([\s\S]*)\1$/, '$2').trim();
  // Recognise the shape of a local diagnostic, never return any SQL or paths.
  if (/^python3? - <<['"]?\w+['"]?\r?\n/.test(command) &&
      /\bsqlite3\.connect\(/.test(command) && /\bsecretary\.sqlite\b/.test(command) && /\.execute\(/.test(command)) {
    if (/\bselect\b[^;\n]*?\bfrom\s+pending_messages\b/i.test(command)) return 'pythonQueue';
    if (/\bselect\b[^;\n]*?\bfrom\s+sessions\b/i.test(command)) return 'pythonSessions';
    if (/\bfrom\s+sqlite_master\b/i.test(command)) return 'pythonSchema';
    return 'pythonDatabase';
  }
  if (/^(?:\/usr\/bin\/)?systemctl (?:--user )?(?:is-active|status|show|is-enabled)\b/.test(command))
    return /^(?:\/usr\/bin\/)?systemctl (?:--user )?\S+ (?:--user )?secretary(?:\.service)?(?:\s|$)/.test(command) ? 'secretaryService' : 'service';
  if (/(?:^|&&|;|\n)\s*systemctl --user is-active\b/.test(command) &&
      !/['"`]/.test(command.split('systemctl')[0])) return 'service';
  if (/^journalctl\b/.test(command)) return 'logs';
  if (/^sqlite3\s/.test(command)) {
    if (/^sqlite3\s+(?:-readonly\s+)?\S+\s+["']?\s*select\s+[^;\n]*?\bfrom\s+(?:pending_messages|queue)\b/i.test(command)) return 'queue';
    return 'database';
  }
  if (/^git\s+status\b/.test(command)) return 'gitStatus';
  if (/^git\s+diff\b/.test(command)) return 'diff';
  if (/^git\s+log\b/.test(command)) return 'log';
  if (/^gh\s+pr\s+checks\b/.test(command)) return 'ci';
  if (/^gh\s+pr\s+(?:view|list)\b/.test(command)) return 'pr';
  if (/^(?:bun|npm|pnpm) (?:run )?(?:test|verify)\b/.test(command)) return 'tests';
  if (/^(?:rg|grep)\s/.test(command)) return 'grep';
  if (/^(?:head|tail|cat|less)\s/.test(command)) return 'file';
  if (/^ls(?:\s|$)/.test(command)) return 'directory';
  if (/^curl\s+(?:-[a-zA-Z]+\s+)*https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/health(?:\s|$)/.test(command)) return 'health';
}
