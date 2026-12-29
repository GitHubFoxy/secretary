// Confirmed sessions stay authoritative for routing, persistence and access checks.
export function sessionEdits({request, change, failed, refresh}) {
  const pending = new Map();
  function render() { change(new Map(pending)); }
  return {
    clear() { pending.clear(); render(); },
    async submit(command) {
      const {id} = command;
      if (pending.has(id)) return;
      pending.set(id, command);
      render();
      try {
        // Host publishes the complete sessions snapshot before acknowledging the edit.
        await request(command, 12000);
      } catch (error) {
        if (pending.get(id) !== command) return;
        failed(error, command);
        if (error.uncertain) refresh();
      } finally {
        if (pending.get(id) === command) {
          pending.delete(id);
          render();
        }
      }
    },
  };
}

export function previewSessions(sessions, pending) {
  if (!pending.size) return sessions;
  return sessions.map(session => {
    const edit = pending.get(session.id);
    if (!edit) return session;
    const patch = edit.type === 'visibility' ? {hidden:edit.hidden} : {name:edit.name};
    return {...session, ...patch, saving:true};
  });
}
