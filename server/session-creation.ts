export type SessionSettings = { harness: string; model: string; reasoning: string | null };
export type NewSession = SessionSettings & { groupLead?: boolean; folder: string; nodeId?: string | null; branch?: string | null; parentId?: number | null; name?: string | null };

export class SessionCreationRejected extends Error {}
