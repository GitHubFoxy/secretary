export async function loadVoiceOptions(signal = AbortSignal.timeout(15000)) {
  const response = await fetch('/voice/options', {signal});
  if (!response.ok) throw new Error('Не удалось загрузить настройки речи.');
  const data = await response.json();
  if (!Array.isArray(data?.asr?.options) || !Array.isArray(data?.tts?.options))
    throw new Error('Некорректные настройки речи.');
  return data;
}

export function activeAsr({asr}) {
  return asr.options.find(option => option.id === asr.selected && option.available);
}
