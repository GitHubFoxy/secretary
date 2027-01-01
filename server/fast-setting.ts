import type { Database } from 'bun:sqlite';

export function fastEnabled(db: Database): boolean {
  return !!db.query("SELECT 1 FROM owner_settings WHERE name='fastMode' AND enabled=1").get();
}
