export function transientError(display) {
  let timer;
  return function show(message = '') {
    clearTimeout(timer);
    display(message);
    if (message) timer = setTimeout(() => display(''), 5000);
  };
}
