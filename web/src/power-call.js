// A delayed bridge call may overlap a new Power invocation. Only Android can
// consume a request, and only by the ID observed in the same generation.
export function powerCall({state, take, ready, open}) {
  let generation = 0;

  async function check() {
    const current = generation;
    const valid = () => current === generation && ready();
    if (!valid()) return;
    let result;
    try {
      const {id} = await state();
      if (!id || !valid()) return;
      result = await take(id);
    } catch {
      return; // Older Android shells have no Power handshake.
    }
    if (result?.start === true && valid()) open();
  }

  return {check, invalidate() { generation++; }};
}

// Permission UI may outlive the Activity or the WebView that requested it.
export async function powerMicrophoneAllowed(state, valid) {
  if (!valid()) return false;
  try { return (await state()).allowed === true && valid(); }
  catch { return false; }
}
