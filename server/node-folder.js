// Shared by the browser, Host and Node. Missing legacy metadata grants POSIX paths only.
export function validNodeFolder(folder, platform) {
  if (typeof folder !== 'string' || /[\x00-\x1f\x7f]/.test(folder)) return false;
  if (platform !== 'win32') return /^\/(?![\\/])/.test(folder);
  if (!/^[a-z]:[\\/]/i.test(folder)) return false;
  return folder.slice(3).split(/[\\/]/).every(part =>
    !/[. ]$/.test(part) && !/[<>:"|?*]/.test(part) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part));
}
