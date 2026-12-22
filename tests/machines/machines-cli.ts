// Synthetic Claude stream-json. Record only the input text and the actual execution location.
import { appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type !== 'user') continue;
  const text = frame.message.content;
  appendFileSync(join(homedir(), 'calls.log'), JSON.stringify({ text, cwd: process.cwd() }) + '\n');
  if (text === 'NO_ACK') continue;
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'test' }));
  if (text === 'LONG') continue;
  console.log(JSON.stringify({ type: 'result', is_error: false, result: 'ANSWER ' + text, session_id: 'test' }));
  break;
}
