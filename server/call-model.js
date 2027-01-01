export const localModel = 'secretary-local';
const chatPrefix = 'secretary-chat/';

export function chatModel(providerModel) {
  return chatPrefix + providerModel;
}

export function chatProvider(id) {
  if (typeof id === 'string' && id.startsWith(chatPrefix)) return id.slice(chatPrefix.length);
}

export function isChat(id) {
  return id === localModel || chatProvider(id) !== undefined;
}
