import { harnessInfo } from './agents.js';

export function switchDraft(settings) {
  return { mode:'ask', candidateId:null, reserve:null, allowContext:false, equivalent:false, ...settings };
}

export function chooseCandidate(settings, candidateId) {
  return { ...settings, candidateId, reserve:null, allowContext:false, equivalent:false };
}

export function switchAgents(sessions) {
  return sessions.filter(s => s.id !== 1 && !s.internal && !s.hidden && s.node_id == null && !s.orphaned_worker);
}

export function chatOffers(sessions, sessionId, clean = false) {
  return switchAgents(sessions).filter(s => s.switchOffer && (!clean || s.switchOffer.state === 'ask') &&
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

export function offerKey(id, {queueId, version}) {
  return [id, queueId, version].join(':');
}

export function decisionLocks(request, publish) {
  const command = switchDecisions();
  const locks = new Map();
  function update(key, lock) {
    if (lock) locks.set(key, lock);
    else locks.delete(key);
    publish(new Map(locks));
  }
  return {
    sync(sessions) {
      const active = new Set(sessions.filter(s => s.switchOffer).map(s => offerKey(s.id, s.switchOffer)));
      for (const [key, lock] of locks) if (!lock.pending && !active.has(key)) update(key, null);
    },
    async send(id, offer, decision) {
      const key = offerKey(id, offer);
      const previous = locks.get(key);
      if (previous && (previous.pending || previous.decision !== decision)) return;
      const message = decision === 'cancel'
        ? {type:'cancelQueued', id, messageId:offer.queueId}
        : command(id, offer, decision);
      update(key, {pending:true, decision});
      try {
        await request(message);
        update(key, null);
      } catch (error) {
        const uncertain = error.uncertain || error.dispatched;
        update(key, uncertain ? {pending:false, decision} : previous);
        throw error;
      }
    },
  };
}

export function providerGroups(routes) {
  const groups = new Map();
  for (const route of routes) {
    const {harness, model} = route;
    const slash = harness === 'opencode' ? model.indexOf('/') : -1;
    const provider = slash > 0 ? model.slice(0, slash) : '';
    const key = JSON.stringify([harness, provider]);
    if (!groups.has(key)) {
      const title = harnessInfo(harness).title;
      groups.set(key, {key, title:provider ? provider + ' · ' + title : title, models:[]});
    }
    const group = groups.get(key);
    if (!group.models.some(m => m.model === model && m.reasoning === route.reasoning)) {
      group.models.push({...route, name:provider ? model.slice(slash + 1) : model});
    }
  }
  return [...groups.values()];
}

export function withReserve(candidate, reserve) {
  if (!Number.isFinite(candidate.maxReserve)) return candidate;
  const available = candidate.maxReserve >= (reserve ?? 5);
  return {...candidate, available, reason:available ? null : 'Недостаточно остатка с учётом резерва'};
}

export function switchEditor(request, publish, saved) {
  let generation = 0;
  let state;
  function reset(sources = [], source = null) {
    generation++;
    state = {sources, source, settings:null, candidates:[], busy:false, error:''};
    publish(state);
  }
  async function submit(command) {
    const current = generation;
    state = {...state, settings:command.settings ?? null, busy:true, error:''};
    publish(state);
    try {
      const result = await request(command);
      if (current !== generation) return;
      if (result.sourceId !== command.sourceId || !Number.isSafeInteger(result.revision) || !result.settings || !Array.isArray(result.candidates)) {
        throw new Error('Не удалось получить правило для выбранной модели');
      }
      state = {...state, revision:result.revision, settings:switchDraft(result.settings), candidates:result.candidates, busy:false};
      publish(state);
      if (command.type === 'saveSwitchSettings') saved();
    } catch (error) {
      if (current !== generation) return;
      state = {...state, busy:false, error:error.message};
      publish(state);
    }
  }
  function select(sourceId) {
    const source = state.sources.find(s => s.sourceId === sourceId);
    reset(state.sources, source);
    if (source) return submit({type:'switchSettings', sourceId});
  }
  return {
    disconnect:() => reset(),
    async connect(pair) {
      reset();
      const current = generation;
      state = {...state, busy:true};
      publish(state);
      try {
        const {sources} = await request({type:'switchSources'});
        if (current !== generation) return;
        if (!Array.isArray(sources) || sources.some(s => !s.sourceId || typeof s.sourceId !== 'string' || !s.harness || !s.model)) {
          throw new Error('Не удалось получить список моделей');
        }
        const source = pair && sources.find(s => s.harness === pair.harness && s.model === pair.model);
        state = {...state, sources, busy:false, error:pair && !source ? 'Текущая модель недоступна для настройки.' : ''};
        if (source) return select(source.sourceId);
        publish(state);
      } catch (error) {
        if (current !== generation) return;
        state = {...state, busy:false, error:error.message};
        publish(state);
      }
    },
    select,
    save(settings) {
      if (!state?.settings || state.busy) return;
      return submit({type:'saveSwitchSettings', sourceId:state.source.sourceId, revision:state.revision, settings});
    },
  };
}
