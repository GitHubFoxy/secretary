export const SECRETARY_ID = 1;

export type SessionRow = { id: number; node_id: string | null; parent_id: number | null; harness: string; model: string; folder: string; branch: string | null; harness_session_id: string | null; status: string; name: string | null; reasoning: string | null; hidden: number; group_lead?: number; orphaned_worker?: number };

// The main Secretary Agent session and sessions inside its folder belong to Secretary itself, not to the owner's list.
export function isInternal(row: Pick<SessionRow, 'id' | 'folder'>) {
  return row.id === SECRETARY_ID || row.folder.split('/').includes('.secretary');
}

// Level-1 Specialist: direct child of Secretary Agent or a top-level session created by the Owner.
export function isSpecialist(row: Pick<SessionRow, 'id' | 'parent_id' | 'orphaned_worker'>) {
  return row.id !== SECRETARY_ID && !row.orphaned_worker && (row.parent_id === null || row.parent_id === SECRETARY_ID);
}
