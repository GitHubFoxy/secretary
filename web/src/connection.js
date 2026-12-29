export function createConnection({url, canRequest = () => true, onAttempt, onOpen, onClose, onMessage, WebSocketImpl = WebSocket, schedule = setTimeout, cancel = clearTimeout}) {
  let socket, timer, stopped = false, attempts = 0;
  let fastRetryAt = 0, probing;
  // Every command gets one answer with its requestId: `reply` or `error`. Unanswered ones fail when the socket closes.
  const waiting = new Map();
  function failWaiting() {
    for (const {reject, timer} of waiting.values()) { if (timer != null) cancel(timer); reject(Object.assign(new Error('нет соединения'), {disconnected:true, dispatched:true})); }
    waiting.clear();
  }
  function connect() {
    if (stopped || socket && socket.readyState < 2) return;
    if (socket) disconnect();
    clearTimer();
    const current = socket = new WebSocketImpl(url);
    let opened = false;
    onAttempt?.();
    current.onopen = () => { if (socket !== current || stopped) return; opened = true; attempts = 0; onOpen?.(); };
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
      const answer = (message.type === 'reply' || message.type === 'error') && waiting.get(message.requestId);
      if (!answer) { if (message.type !== 'reply' && !(message.type === 'error' && message.requestId)) onMessage(message); return; }
      waiting.delete(message.requestId);
      if (answer.timer != null) cancel(answer.timer);
      if (message.type === 'reply') answer.resolve(message);
      else answer.reject(new Error(message.message));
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
      const delay = fast ? 0 : Math.min(2000, 1000 * 2 ** attempts++);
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
    request(command, timeout = 0) {
      if (!socket || socket.readyState !== 1 || !canRequest()) return Promise.reject(Object.assign(new Error('нет соединения'), {disconnected:true}));
      const requestId = command.requestId ?? crypto.randomUUID();
      if (waiting.has(requestId)) return Promise.reject(new Error('Запрос с таким id уже выполняется'));
      return new Promise((resolve, reject) => {
        const timer = timeout ? schedule(() => { waiting.delete(requestId); reject(Object.assign(new Error('Время ожидания истекло'), {uncertain:true})); }, timeout) : null;
        waiting.set(requestId, {resolve, reject, timer, session:command.id,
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
