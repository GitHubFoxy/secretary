import {test, expect} from 'bun:test';
import {toolAction} from './tool-action.js';
import {actionLabel} from './tool-label.js';

test('only known targets, no arguments or quoted command examples', () => {
  for (const [command, code] of [
    ["/usr/bin/bash -lc 'systemctl --user is-active secretary.service'", 'secretaryService'],
    ['systemctl status private-token.service', 'service'],
    ['sqlite3 -readonly /private "SELECT count(*) FROM pending_messages"', 'queue'],
    ["bash -lc 'git status -sb'", 'gitStatus'],
    ['gh pr checks 123', 'ci'],
    ['bun test /private', 'tests'],
  ]) {
    expect(toolAction('Bash', {command})).toBe(code);
    expect(actionLabel(code)).toBeTruthy();
  }
  expect(toolAction('Bash',{command:'echo "systemctl status"'})).toBeUndefined();
  expect(toolAction('Read',{command:'git diff'})).toBeUndefined();
  expect(actionLabel('constructor')).toBeUndefined();
});

test('Codex shell wrappers distinguish SQLite targets without retaining script text', () => {
  for (const [table,action] of [['pending_messages','pythonQueue'],['sessions','pythonSessions'],['sqlite_master','pythonSchema']]) {
    const command = `/usr/bin/bash -lc "python3 - <<'PY'
import sqlite3
c=sqlite3.connect('secretary.sqlite')
c.execute('select * from ${table}')
PY"`;
    expect(toolAction('Bash',{command})).toBe(action);
  }
  expect(toolAction('Bash',{command:"/usr/bin/bash -lc 'cd /tmp && systemctl --user is-active demo'"})).toBe('service');
});
