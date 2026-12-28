// Hosted model restrictions are the same for discovery and Session settings.
export function allowedModels(allowlist = process.env.SECRETARY_OPENCODE_MODELS ?? '') {
  return allowlist.split(',').map(value => value.trim()).filter(Boolean);
}

export function allowedModel(harness: string, model: string, allowlist = process.env.SECRETARY_OPENCODE_MODELS ?? '') {
  if (harness !== 'opencode') return true;
  const allowed = allowedModels(allowlist);
  return !allowed.length || allowed.includes(model);
}

// Availability on the Host is necessary on both local and remote routes.
// Node connectivity and access to a particular Session are separate checks.
export function hostDenial(enabled: readonly string[], {harness,model}: {harness:string; model:string}) {
  if (!enabled.includes(harness)) return 'harness';
  if (!allowedModel(harness, model)) return 'model';
}
