// hosted/alpha/voice-trial/quotas.md. Порядок показа не меняет выбранный маршрут.
const oss = 'openai/gpt-oss-120b';
const priority = {
  llm: ['google/gemini-3.5-flash-lite', oss, 'deepseek/deepseek-v4.1-flash-1017-ultrafast',
    'anthropic/claude-haiku-5.5', 'alibaba/qwen3.8-27b'],
  direct: ['openai/gpt-live-1', 'google/gemini-live-1', 'openai/gpt-realtime-mini'],
  asr: ['inworld-realtime'],
  tts: ['inworld'],
  voice: ['Timofey'],
};

function matches(id, candidate) {
  return id === candidate || (candidate.includes('/') && id === 'vercel/' + candidate);
}

export const hasRateLimit = id => matches(id, oss);

export function ordered(kind, options) {
  const rank = ({id}) => {
    const index = priority[kind].findIndex(candidate => matches(id, candidate) || (kind === 'direct' && candidate.split('/')[1] === id));
    return index < 0 ? Infinity : index;
  };
  return [...options].sort((a, b) => rank(a) - rank(b));
}
