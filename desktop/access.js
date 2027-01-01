for (const button of document.querySelectorAll('button')) {
  button.onclick = () => window.secretary.access(button.dataset.pane || button.id);
}
async function refresh() {
  const state = await window.secretary.access('status');
  for (const key of ['access','screen']) {
    document.querySelector('[data-pane="'+key+'"]').textContent = state[key] ? 'Разрешено' : 'Открыть';
  }
}
window.addEventListener('focus', refresh);
refresh();
