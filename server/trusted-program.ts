import fs from 'node:fs';

// Call immediately before spawning. The owner must also secure parent directories.
export function trustedProgram(path:string) {
  const file=fs.lstatSync(path);
  if (!file.isFile() || (file.mode & 0o022) || (file.uid !== 0 && file.uid !== process.geteuid?.())) return false;
  fs.accessSync(path, fs.constants.X_OK);
  return true;
}
