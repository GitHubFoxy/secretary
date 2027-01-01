import { validNodeFolder } from '../../server/node-folder.js';
import { isVMDisabling } from './nodes.js';
import { harnesses } from './agents.js';

export function allowedHarnesses(nodes, id) {
  return id === null ? null : nodes.find(n => n.id === id)?.harnesses ?? [];
}

export function selectDraft(drafts, session, nodes, nodeId = session.node_id ?? null) {
  const saved = drafts.find(d => d.nodeId === nodeId);
  if (saved) return saved;
  const node = nodes.find(n => n.id === nodeId);
  const allowed = allowedHarnesses(nodes, nodeId);
  const keep = !allowed || allowed.includes(session.harness);
  drafts.push({
    nodeId, folder: node?.parentNodeId ? node.home : '',
    harness: keep ? session.harness : harnesses.find(h => allowed.includes(h.value))?.value,
    model: keep ? session.model : '',
    reasoning: keep ? session.reasoning ?? null : null,
  });
  return drafts.at(-1);
}

export function validFolder({ folder, nodeId }, nodes) {
  const platform = nodeId === null ? 'linux' : nodes.find(n => n.id === nodeId)?.platform;
  return validNodeFolder(platform === 'win32' ? folder : folder.trim(), platform);
}

export function canCreate(draft, nodes) {
  if (isVMDisabling(nodes.find(n => n.id === draft.nodeId))) return false;
  const allowed = allowedHarnesses(nodes, draft.nodeId);
  return validFolder(draft, nodes)
    && (allowed === null || allowed.includes(draft.harness));
}
