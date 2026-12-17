// Supported harnesses in display order. index.ts must provide a Turn for each one.
export const HARNESSES = ['claude', 'codex', 'opencode', 'agy'] as const;
export type Harness = (typeof HARNESSES)[number];

export function isHarness(value: string): value is Harness {
  return (HARNESSES as readonly string[]).includes(value);
}

// Hosted may restrict the visible harnesses with SECRETARY_HARNESSES=opencode,codex.
export function selectHarnesses(value = process.env.SECRETARY_HARNESSES ?? '') {
  const only = value.split(',').map(item => item.trim()).filter(Boolean);
  return HARNESSES.filter(harness => !only.length || only.includes(harness));
}
