export function switchDraft(settings) {
  return { mode:'ask', candidateId:null, reserve:null, allowContext:false, equivalent:false, ...settings };
}

export function chooseCandidate(settings, candidateId) {
  return { ...settings, candidateId, reserve:null, allowContext:false, equivalent:false };
}

export function switchAgents(sessions) {
  return sessions.filter(s => s.id === 1 || (!s.internal && !s.hidden && s.node_id == null && !s.orphaned_worker));
}

export function chatOffers(sessions, sessionId) {
  return switchAgents(sessions).filter(s => s.switchOffer &&
    (s.id === sessionId || (sessionId === 1 && s.parent_id != null)));
}

export function switchDecisions() {
  const attempts = new Map();
  return (id, {queueId, version}, decision) => {
    const key = JSON.stringify([id, queueId, version, decision]);
    if (!attempts.has(key)) attempts.set(key, crypto.randomUUID());
    return {type:'switchDecision', id, queueId, version, decision, clientMessageId:attempts.get(key)};
  };
}

export function applySwitchReply(sessions, command, reply) {
  return sessions.map(session => {
    const offer = session.switchOffer;
    if (session.id !== command.id || reply.id !== command.id ||
        offer?.queueId !== command.queueId || offer.version !== command.version) return session;
    return {...session, switchOffer:reply.switchOffer};
  });
}
