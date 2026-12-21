import { harnesses } from './agents.js';

export function allowedHarnesses(nodes, id) {
  return id === null ? null : nodes.find(n => n.id === id)?.harnesses ?? [];
}

export function selectDraft(drafts, session, nodes, nodeId = session.node_id ?? null) {
  const saved = drafts.find(d => d.nodeId === nodeId);
  if (saved) return saved;
  const allowed = allowedHarnesses(nodes, nodeId);
  const keep = !allowed || allowed.includes(session.harness);
  drafts.push({
    nodeId, folder: '',
    harness: keep ? session.harness : harnesses.find(h => allowed.includes(h.value))?.value,
    model: keep ? session.model : '',
    reasoning: keep ? session.reasoning ?? null : null,
  });
  return drafts.at(-1);
}

export function validFolder(folder) {
  return folder.trim().startsWith('/') && !folder.includes('\0');
}

export function canCreate(draft, nodes) {
  const allowed = allowedHarnesses(nodes, draft.nodeId);
  return validFolder(draft.folder)
    && (allowed === null || allowed.includes(draft.harness));
}
