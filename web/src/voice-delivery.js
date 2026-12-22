export function createVoiceDelivery({items, update, discard, forget, request, send}) {
  const checking = new Map();
  let connected = false;

  function find(key) {
    return items().find(item => item.key === key);
  }

  async function check({id, key, checkCall}) {
    if (!connected || checking.has(key)) return;
    const command = {type:'callReceipt', id, callId:checkCall, clientMessageId:key};
    checking.set(key, command);
    let result;
    try {
      result = await request(command, 15000);
    } catch {
      // Keep the original call ID until the Host gives a definite answer.
    }
    if (checking.get(key) !== command) return;
    checking.delete(key);
    if (!result) return;
    const current = find(key);
    if (current?.checkCall !== checkCall) return;
    if (result.received === true) discard(current);
    else if (result.received === false) {
      update(key, {checkCall:null, error:'Фраза не доставлена. Можно отправить её отдельно в чат.'});
    }
  }

  function setConnected(value) {
    connected = value;
    if (!connected) checking.clear();
    else for (const item of items()) if (item.checkCall) check(item);
  }

  function recover(key, call, error) {
    const checkCall = error.disconnected || error.uncertain ? call.callId : null;
    if (!checkCall && call.controller.signal.reason !== 'offline') return false;
    const item = find(key);
    if (!item?.speech) return true;
    // Drop the cached live command before allowing an explicit chat retry with the same UUID.
    forget(key);
    update(key, {
      speech:false, immediate:false, timing:undefined, signal:undefined, dispatching:false, checkCall,
      error:checkCall ? 'Доставка фразы не подтверждена. Проверьте её в чате.' : 'Связь прервалась. Можно отправить фразу отдельно в чат.',
    });
    if (checkCall) check(find(key));
    return true;
  }

  function retry({key, checkCall}) {
    const item = find(key);
    if (!item?.error || item.checkCall !== checkCall) return;
    return checkCall ? check(item) : send(item);
  }

  return {setConnected, recover, retry};
}
