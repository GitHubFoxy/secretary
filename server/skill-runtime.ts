export type Access = {
  capabilities: readonly string[];
  permissions: readonly string[];
};

// Available rights come from the executor, never from tool arguments.
export function checkAccess(required: Access, available: Access) {
  for (const kind of ['capabilities', 'permissions'] as const) {
    if (!Array.isArray(required?.[kind]) || !Array.isArray(available?.[kind]) ||
        required[kind].some(name => typeof name !== 'string' || !name || !available[kind].includes(name)))
      throw new Error('Возможность или разрешение устройства недоступны');
  }
}
