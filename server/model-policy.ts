// Hosted model restrictions are the same for discovery and Session settings.
export function allowedModel(harness: string, model: string, allowlist = process.env.SECRETARY_OPENCODE_MODELS ?? '') {
  if (harness !== 'opencode') return true;
  const allowed = allowlist.split(',').map(value => value.trim()).filter(Boolean);
  return !allowed.length || allowed.includes(model);
}
