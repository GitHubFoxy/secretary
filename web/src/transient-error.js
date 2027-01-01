export function transientError(display) {
  let timer, revision = 0;
  function show(message = '') {
    revision++;
    clearTimeout(timer);
    display(message);
    if (message) timer = setTimeout(() => display(''), 5000);
  }
  show.pending = () => {
    const current = ++revision;
    return message => { if (current === revision) show(message); };
  };
  return show;
}
