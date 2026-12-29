type Send = (message:object) => void;
type Row = {id:number};
type State = {enabled:boolean; revision:number; rows:{id:number; json:string}[]};

// One revision chain per socket. Insertions, removals and reordering require a fresh base.
export function sessionFeed() {
  const clients = new Map<Send, State>();
  function full(send:Send, sessions:Row[]) {
    const current = clients.get(send);
    const revision = (current?.revision ?? 0) + 1;
    clients.set(send, {enabled:current?.enabled ?? false, revision, rows:sessions.map(s => ({id:s.id, json:JSON.stringify(s)}))});
    send({type:'sessions', sessions, revision});
  }
  return {
    enable(send:Send) {
      const current = clients.get(send);
      if (current) current.enabled = true;
    },
    close(send:Send) { clients.delete(send); },
    full,
    publish(sessions:Row[]) {
      if (!clients.size) return;
      const rows = sessions.map(s => ({id:s.id, json:JSON.stringify(s)}));
      for (const [send, state] of clients) {
        if (!state.enabled || state.rows.length !== rows.length || rows.some((row,i) => row.id !== state.rows[i].id)) {
          full(send, sessions);
          continue;
        }
        const changed = sessions.filter((_, i) => state.rows[i].json !== rows[i].json);
        if (!changed.length) continue;
        state.rows = rows;
        const revision = ++state.revision;
        if (changed.length < rows.length) send({type:'sessionDelta', revision, changed});
        else send({type:'sessions', revision, sessions});
      }
    },
  };
}
