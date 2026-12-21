// request binds id and callId to the active Voice Call.
export function createStreamAsr(request) {
  let current;

  function stop() {
    const turn = current;
    if (!turn) return;
    current = undefined;
    turn.cancel.reject(new DOMException('Запись отменена', 'AbortError'));
    turn.send('stop').catch(() => {});
  }

  function start() {
    stop();
    const streamId = crypto.randomUUID();
    const send = async (action, audio) => request({type:'streamAsr', streamId, action, audio}, action === 'commit' ? 15000 : 8000);
    const cancel = Promise.withResolvers();
    const ready = Promise.race([send('start'), cancel.promise]);
    current = {send, ready, cancel, pending:[], committing:false};
    // VAD may start feeding audio before the handshake settles.
    ready.catch(() => {});
    return ready;
  }

  function audio(base64) {
    const turn = current;
    if (!turn || turn.committing) return;
    const sent = turn.ready.then(() => {
      if (turn === current) return turn.send('audio', base64);
    });
    sent.catch(() => {});
    turn.pending.push(sent);
  }

  async function commit() {
    const turn = current;
    if (!turn || turn.committing) throw new Error('Нет активной записи');
    turn.committing = true;
    const finish = async () => {
      // WS preserves frame order. Send commit without waiting another RTT for audio replies.
      await turn.ready;
      if (turn !== current) throw new DOMException('Запись отменена', 'AbortError');
      const [{text}] = await Promise.all([turn.send('commit'), ...turn.pending]);
      if (typeof text !== 'string') throw new Error('Нет расшифровки');
      return text;
    };
    try {
      const text = await Promise.race([finish(), turn.cancel.promise]);
      if (current === turn) current = undefined;
      return text;
    } catch (error) {
      if (current === turn) stop();
      throw error;
    }
  }

  return {start, audio, commit, stop};
}
