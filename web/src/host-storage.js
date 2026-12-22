// Standalone keeps the origin-wide key. Hosted waits for hello before accessing storage.
export function storageKey(key, host) {
  return host === undefined ? key : host ? key + ':' + host : null;
}
