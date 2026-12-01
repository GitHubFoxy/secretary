export function ownerLabel(name) {
  const value = typeof name === 'string' ? name.trim() : '';
  return value || 'Профиль';
}

export function ownerInitial(name) {
  const value = typeof name === 'string' ? name.trim() : '';
  return value ? [...value][0].toLocaleUpperCase('ru') : 'П';
}
