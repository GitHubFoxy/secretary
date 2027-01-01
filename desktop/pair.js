const form = document.querySelector('form');
form.onsubmit = async event => {
  event.preventDefault();
  const button = form.querySelector('button');
  if (button.disabled) return;
  button.disabled = true;
  try {
    form.querySelector('output').textContent = await window.secretary.pair(
      form.elements.host.value.trim(), form.elements.code.value.trim());
  } finally {
    form.elements.code.value = '';
    button.disabled = false;
  }
};
