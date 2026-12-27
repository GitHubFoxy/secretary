// The event only wakes the page. Android owns the one-use request and checks the lock screen.
export function powerCall({take, ready, open}) {
  let generation = 0;
  let checking = false, again = false;

  async function check() {
    if (!ready()) return;
    if (checking) { again = true; return; }
    checking = true;
    const current = generation;
    let result;
    try {
      result = await take();
    } catch {
      // Older Android shells have no takePowerCall method.
    } finally {
      checking = false;
      if (again) { again = false; void check(); }
    }
    if (result?.start === true && current === generation && ready()) open();
  }

  return {check, invalidate() { generation++; again = false; }};
}
