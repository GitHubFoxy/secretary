type Send = (message:object) => void;
type Row = {id:number};
type State = {enabled:boolean; revision:number; rows:ReturnType<typeof snapshot>};

function snapshot(sessions:Row[]) {
  return sessions.map(s => ({id:s.id, json:JSON.stringify(s)}));
}

// One revision chain per socket. Insertions, removals and reordering require a fresh base.
export function sessionFeed() {
  const clients = new Map<Send, State>();
  return {
    enable(send:Send) {
      const current = clients.get(send);
      if (current) current.enabled = true;
    },
    close(send:Send) { clients.delete(send); },
    full(send:Send, sessions:Row[]) {
      const current = clients.get(send);
      const revision = (current?.revision ?? 0) + 1;
      clients.set(send, {enabled:current?.enabled ?? false, revision, rows:snapshot(sessions)});
      send({type:'sessions', sessions, revision});
    },
    publish(sessions:Row[], edit?:{send:Send; requestId:string}) {
      if (!clients.size) return;
      const rows = snapshot(sessions);
      for (const [send, state] of clients) {
        const committed = edit?.send === send ? edit.requestId : undefined;
        const stable = state.enabled && state.rows.length === rows.length &&
          rows.every((row,i) => row.id === state.rows[i].id);
        const changed = stable ? sessions.filter((_,i) => state.rows[i].json !== rows[i].json) : sessions;
        if (stable && !changed.length && !committed) continue;
        state.rows = rows;
        const revision = ++state.revision;
        if (changed.length < rows.length) send({type:'sessionDelta', revision, changed, committed});
        else send({type:'sessions', revision, sessions, committed});
      }
    },
  };
}
