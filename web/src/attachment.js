export const isHtml = file => /\.html$/i.test(file.name);
export const fileUrl = file => `/files/${file.id}/${encodeURIComponent(file.name)}`;
export const isMarkdown = file => /\.(md|markdown)$/i.test(file.name) || /^text\/markdown(?:;|$)/i.test(file.type);
