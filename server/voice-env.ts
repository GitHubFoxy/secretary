// Consume Host-only credentials before any harness, MCP or helper inherits the environment.
function take(name: string) {
  const value = process.env[name];
  delete process.env[name];
  return value;
}

export const voiceEnv = {
  SECRETARY_OPENAI_ASR_KEY: take('SECRETARY_OPENAI_ASR_KEY'),
  SECRETARY_REALTIME_KEY: take('SECRETARY_REALTIME_KEY'),
  SECRETARY_REALTIME_ENDPOINT: take('SECRETARY_REALTIME_ENDPOINT'),
  SECRETARY_REALTIME_MODEL: take('SECRETARY_REALTIME_MODEL'),
};
