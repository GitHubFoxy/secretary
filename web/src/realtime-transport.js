export function realtimeTransport(request, current, onstop) {
  let stream;

  function send({call, streamId}, type, fields) {
    return request({type, id:call.id, callId:call.callId, streamId, ...fields}, 15000);
  }

  function stop(receive) {
    if (receive && stream?.receive !== receive) return;
    const old = stream;
    stream = undefined;
    if (old) onstop?.();
    if (old?.started && current() === old.call) {
      return send(old, 'realtimeStop').catch(() => {});
    }
  }

  function transmit(type, fields) {
    const active = stream;
    if (!active?.started || current() !== active.call) return;
    return send(active, type, fields).catch(() => {
      if (stream !== active) return;
      stop();
      active.receive({kind:'error', message:'Передача звука прервалась. Подключитесь снова.'});
    });
  }

  function matches(message) {
    return !!stream?.started && stream.call === current() && stream.call.callId === message.callId &&
      stream.streamId === message.streamId;
  }

  return {
    matches,
    voiceAccount: (action = 'status', key, revision, provider = 'openai', secret) => request({type:'voiceAccount', id:1, action, key, revision, provider, secret}, 15000),
    catalog: () => request({type:'cascadeCatalog', id:1}, 8000),
    preview: (tts, voice) => request({type:'cascadePreview', id:1, tts, voice}, 15000),
    async models() {
      const result = await request({type:'realtimeModels', id:1}, 8000);
      return result.models ?? [];
    },
    async start(model, voice, receive) {
      stop();
      const call = current();
      const pending = stream = {call, receive, streamId:crypto.randomUUID()};
      if (!call || !await call.ready || current() !== call || stream !== pending) throw new Error('Звонок прерван');
      pending.started = true;
      try {
        await send(pending, 'realtimeStart', {model, voice});
        if (stream !== pending || current() !== call) throw new Error('Звонок прерван');
      } catch (error) {
        if (stream === pending) stop();
        throw error;
      }
    },
    event(message) {
      if (matches(message)) {
        const active = stream;
        if (message.kind === 'error' && message.closed) stream = undefined;
        const accepted = active.receive(message);
        if (message.kind === 'answer' && message.turnId && stream === active) {
          if (accepted === true) active.turnId = message.turnId;
          else if (accepted === false) transmit('realtimeCancel',{playedMs:0,turnId:message.turnId});
        }
      }
    },
    audio: (audio, turnId) => transmit('realtimeAudio', {audio, turnId}),
    discard: turnId => transmit('realtimeDiscard', {turnId}),
    commit(turnId) {
      if (!stream?.started) return;
      stream.turnId = turnId;
      return transmit('realtimeCommit', {turnId});
    },
    played(turnId) {
      if (turnId && turnId === stream?.turnId) return transmit('realtimePlayed', {turnId});
    },
    cancel(playedMs, turnId) {
      if (turnId === stream?.turnId) return transmit('realtimeCancel', {playedMs, turnId});
    },
    stop,
  };
}
