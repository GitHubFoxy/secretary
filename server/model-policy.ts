// Hosted model restrictions are the same for discovery and Session settings.
export function allowedModels(allowlist = process.env.SECRETARY_OPENCODE_MODELS ?? '') {
  return allowlist.split(',').map(value => value.trim()).filter(Boolean);
}

export function allowedModel(harness: string, model: string, allowlist = process.env.SECRETARY_OPENCODE_MODELS ?? '') {
  if (harness !== 'opencode') return true;
  const allowed = allowedModels(allowlist);
  return !allowed.length || allowed.includes(model);
}
