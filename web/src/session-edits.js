// Confirmed sessions stay authoritative for routing, persistence and access checks.
export function sessionEdits({request, change, failed, refresh}) {
  const pending = new Map();
  function render() { change(new Map(pending)); }
  return {
    clear() { pending.clear(); render(); },
    observe(rows) {
      for (const [id, edit] of pending) {
        const row = rows.find(row => row.id === id);
        const field = edit.type === 'visibility' ? 'hidden' : 'name';
        if (row && (field === 'hidden' ? !!row.hidden : row.name) === edit[field]) {
          pending.delete(id);
          render();
        }
      }
    },
    async submit(command) {
      const {id} = command;
      if (pending.has(id)) return;
      pending.set(id, command);
      render();
      try {
        // Host publishes session changes before acknowledging the edit.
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

export function applySessionDelta(rows, revision, delta) {
  if (delta.revision !== revision + 1 || !Array.isArray(delta.changed)) return null;
  const changes = new Map(delta.changed.map(row => [row.id, row]));
  if (changes.size !== delta.changed.length) return null;
  const next = rows.map(row => {
    const update = changes.get(row.id);
    changes.delete(row.id);
    return update ?? row;
  });
  return changes.size ? null : next;
}
