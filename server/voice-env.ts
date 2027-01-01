import {closeSync, constants, fstatSync, openSync, readFileSync} from 'node:fs';

// Consume Host-only credentials before any harness, MCP or helper inherits the environment.
function take(name: string) {
  const value = process.env[name];
  delete process.env[name];
  return value;
}

function vercelKey() {
  const key = take('SECRETARY_VERCEL_VOICE_KEY');
  const path = take('SECRETARY_VERCEL_VOICE_KEY_FILE');
  if (key !== undefined || !path?.startsWith('/')) return key;
  return voiceKeyFile(path);
}

export function voiceKeyFile(path:string) {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o077) || file.size > 4096) return;
      const value = readFileSync(fd, 'utf8').trim();
      if (/^[!-~]+$/.test(value)) return value;
    } finally { closeSync(fd); }
  } catch { /* Missing or inaccessible credentials disable this route only. */ }
}

export const voiceEnv = {
  SECRETARY_PAG_BASE_URL: take('SECRETARY_PAG_BASE_URL'),
  SECRETARY_VERCEL_VOICE_KEY: vercelKey(),
  SECRETARY_DEEPGRAM_KEY: take('SECRETARY_DEEPGRAM_KEY'),
  SECRETARY_CARTESIA_KEY: take('SECRETARY_CARTESIA_KEY'),
  SECRETARY_CARTESIA_VOICES: take('SECRETARY_CARTESIA_VOICES'),
  SECRETARY_CALL_MODELS: take('SECRETARY_CALL_MODELS'),
  SECRETARY_CALL_ENDPOINT: take('SECRETARY_CALL_ENDPOINT'),
  SECRETARY_CALL_KEY: take('SECRETARY_CALL_KEY'),
  SECRETARY_OPENAI_ASR_KEY: take('SECRETARY_OPENAI_ASR_KEY'),
  SECRETARY_REALTIME_KEY: take('SECRETARY_REALTIME_KEY'),
  SECRETARY_REALTIME_ENDPOINT: take('SECRETARY_REALTIME_ENDPOINT'),
  SECRETARY_REALTIME_MODEL: take('SECRETARY_REALTIME_MODEL'),
};
