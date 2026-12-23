import type { Database } from 'bun:sqlite';

// A Host database belongs to one Owner. Location and radio data stay on the phone.
export function initGeo(db: Database) {
  db.run(`CREATE TABLE IF NOT EXISTS geo_rules (
    id TEXT PRIMARY KEY, source TEXT UNIQUE NOT NULL, text TEXT NOT NULL,
    rev INTEGER NOT NULL DEFAULT 1, deviceId TEXT, placeId TEXT NOT NULL DEFAULT 'home',
    placeVersion INTEGER NOT NULL DEFAULT 0, desired TEXT NOT NULL DEFAULT 'draft',
    observed TEXT NOT NULL DEFAULT 'pending', reason TEXT, lastAckAt INTEGER, seq INTEGER DEFAULT 0
  )`);
}

export function geoRequest(db: Database, source: string, input: string) {
  const match = /^когда (?:я )?(?:приду|вернусь|приеду|вернусь снова) домой,? напомни (?:мне )?(.+)$/iu.exec(input.trim());
  if (!match) return;
  const task = match[1].replace(/[.!]$/, '').trim();
  if (!task || task.length > 500) return 'Что напомнить? Укажи текст до 500 символов.';
  const text = task[0].toUpperCase() + task.slice(1);
  db.query('INSERT INTO geo_rules(id,source,text) VALUES(?,?,?)').run(crypto.randomUUID(),source,text);
  return text + '. Где твой дом?';
}
