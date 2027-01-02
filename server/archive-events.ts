import type { Database } from 'bun:sqlite';
import { prepareArchive, invalidateEventCache, type ArchiveEventsOptions, type ArchiveEventsSummary } from './event-archive';
import { indexMissingCandidateEvents } from './search';

export function archiveEvents(db: Database, options: ArchiveEventsOptions = {}): ArchiveEventsSummary {
  const { sessionIds, searchReady, moveSession } = prepareArchive(db, options);
  const summary: ArchiveEventsSummary = { sessions: 0, events: 0, bytes: 0, blocks: 0, compressedBytes: 0 };
  const searchVersion = searchReady
    ? ((db.query('SELECT version FROM search_projection').get() as { version: number } | null)?.version ?? null)
    : null;
  let searchNeedsScan = false;
  if (searchReady && searchVersion !== null) {
    const progress = (db.query('SELECT scanned_through FROM search_projection LIMIT 1').get() as { scanned_through: number | null } | null)?.scanned_through ?? 0;
    const maxLive = (db.query('SELECT coalesce(max(rowid), 0) AS id FROM events').get() as { id: number }).id;
    searchNeedsScan = maxLive > progress;
  }

  for (const sessionId of sessionIds) {
    const result = db.transaction(() => {
      if (searchReady && searchVersion !== null && searchNeedsScan) indexMissingCandidateEvents(db, sessionId);
      const moved = moveSession(sessionId);
      if (!moved) return null;
      if (searchReady && searchVersion !== null)
        db.run("INSERT INTO event_archive_meta(name, value) VALUES ('search_projection', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value", [String(searchVersion)]);
      if (searchReady) {
        const liveMax = (db.query('SELECT coalesce(max(rowid), 0) AS id FROM events').get() as { id: number }).id;
        db.run('UPDATE search_projection SET scanned_through = CASE WHEN scanned_through > ? THEN ? ELSE scanned_through END', [liveMax, liveMax]);
      }
      return moved;
    })();
    if (!result) continue;
    invalidateEventCache(db);
    summary.sessions++;
    summary.events += result.events;
    summary.bytes += result.bytes;
    summary.blocks += result.blocks;
    summary.compressedBytes += result.compressedBytes;
  }
  return summary;
}
