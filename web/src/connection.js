export function createConnection({url, canRequest = () => true, onAttempt, onOpen, onClose, onMessage, WebSocketImpl = WebSocket, schedule = setTimeout, cancel = clearTimeout}) {
  let socket, timer, stopped = false, attempts = 0;
  let fastRetryAt = 0, probing, recovering = false;
  // Every command gets one answer with its requestId: `reply` or `error`. Unanswered ones fail when the socket closes.
  const waiting = new Map(), late = new Map();
  function failWaiting() {
    for (const {reject, timer} of waiting.values()) { if (timer != null) cancel(timer); reject(Object.assign(new Error('нет соединения'), {disconnected:true, dispatched:true})); }
    waiting.clear();
    late.clear();
  }
  function connect() {
    if (stopped || socket && socket.readyState < 2) return;
    if (socket) disconnect();
    clearTimer();
    const current = socket = new WebSocketImpl(url);
    let opened = false, openedAt;
    onAttempt?.();
    current.onopen = () => { if (socket !== current || stopped) return; opened = true; openedAt = performance.now(); attempts = 0; onOpen?.(); };
    current.onmessage = event => {
      if (socket !== current || stopped) return;
      const message = JSON.parse(event.data);
      // A durable queue entry or committed user row proves receipt, not execution.
      if (waiting.size && ((message.type === 'queue' && Array.isArray(message.items)) || (message.type === 'message' && message.message?.kind === 'user'))) {
        const rows = message.type === 'queue' ? message.items : [message.message];
        for (const [id, pending] of waiting) {
          if (!pending.key || pending.session !== message.sessionId ||
              !rows.some(row => row.clientMessageId === pending.key)) continue;
          waiting.delete(id);
          if (pending.timer != null) cancel(pending.timer);
          pending.resolve({type:'reply', requestId:id});
        }
      }
      if ((message.type === 'sessionDelta' || message.type === 'sessions') && message.committed) {
        const pending = waiting.get(message.committed);
        if (pending?.edit) {
          waiting.delete(message.committed);
          if (pending.timer != null) cancel(pending.timer);
          pending.resolve({type:'reply', requestId:message.committed});
        }
      }
      if (late.has(message.requestId) && ['reply','error'].includes(message.type)) {
        const callback = late.get(message.requestId);
        late.delete(message.requestId);
        if (message.type === 'reply') callback();
        return;
      }
      const answer = (message.type === 'reply' || message.type === 'error') && waiting.get(message.requestId);
      if (!answer) { if (message.type !== 'reply' && !(message.type === 'error' && message.requestId)) onMessage(message); return; }
      waiting.delete(message.requestId);
      if (answer.timer != null) cancel(answer.timer);
      if (message.type === 'reply') answer.resolve(message);
      else answer.reject(Object.assign(new Error(message.message), {nodeImagesRejected:message.nodeImagesRejected === true}));
    };
    current.onclose = () => {
      if (socket !== current || stopped) return;
      socket = null;
      failWaiting();
      onClose();
      // Allow one immediate recovery, even if a flapping server accepts every handshake.
      const now = performance.now();
      const fast = opened && now >= fastRetryAt;
      if (fast) fastRetryAt = now + 10_000;
      // A network handover can reject the first handshake before the new route exists.
      const stable = opened && now - openedAt >= 1000;
      const brief = stable || (recovering && !opened);
      const delay = fast ? 0 : brief ? 250 : Math.min(2000, 1000 * 2 ** attempts++);
      recovering = fast;
      timer = schedule(connect, delay);
    };
    current.onerror = () => current.close();
  }
  function clearTimer() { if (timer != null) { cancel(timer); timer = null; } }
  function disconnect() {
    clearTimer();
    failWaiting();
    const current = socket;
    socket = null;
    current?.close();
    if (current && !stopped) onClose();
  }
  return {
    connect, disconnect,
    // Returning from airplane mode can leave an OPEN socket whose TCP peer is gone.
    probe(canRecover) {
      const current = socket;
      if (!current || current.readyState !== 1 || probing === current) return;
      probing = current;
      this.request({type:'ping'}, 4000).catch(error => {
        if (error.uncertain && socket === current && canRecover()) {
          disconnect();
          connect();
        }
      }).finally(() => { if (probing === current) probing = undefined; });
    },
    get pending() { return waiting.size > 0; },
    confirmSend(sessionId,clientMessageId) {
      for (const [requestId, pending] of waiting) {
        if (!pending.send || pending.send.id !== sessionId || pending.send.key !== clientMessageId) continue;
        waiting.delete(requestId);
        if (pending.timer != null) cancel(pending.timer);
        pending.resolve({type:'reply',requestId,received:true});
      }
    },
    request(command, timeout = 0, onLateReply) {
      if (!socket || socket.readyState !== 1 || !canRequest()) return Promise.reject(Object.assign(new Error('нет соединения'), {disconnected:true}));
      const requestId = command.requestId ?? crypto.randomUUID();
      if (waiting.has(requestId) || late.has(requestId)) return Promise.reject(new Error('Запрос с таким id уже выполняется'));
      return new Promise((resolve, reject) => {
        const timer = timeout ? schedule(() => {
          if (!waiting.delete(requestId)) return;
          if (onLateReply) {
            if (late.size >= 64) late.delete(late.keys().next().value);
            late.set(requestId,onLateReply);
          }
          reject(Object.assign(new Error('Время ожидания истекло'), {uncertain:true}));
        }, timeout) : null;
        const send = command.type==='send' && onLateReply && command.clientMessageId
          ? {id:command.id,key:command.clientMessageId} : null;
        waiting.set(requestId, {resolve, reject, timer, send, session:command.id,
          edit:command.type === 'visibility' || command.type === 'rename',
          key:command.type === 'send' && !command.voice ? command.clientMessageId : undefined});
        try { socket.send(JSON.stringify({...command, requestId})); }
        catch (error) {
          waiting.delete(requestId);
          if (timer != null) cancel(timer);
          reject(error);
        }
      });
    },
    stop() { stopped = true; disconnect(); },
  };
}
