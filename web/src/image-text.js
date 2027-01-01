// Метрики в сотых долях кегля не зависят от масштаба просмотра и разрешения фото.
const lineHeight = 125, padding = 18;

export function layoutText(ctx, label) {
  const { width, height } = ctx.canvas;
  const lines = label.text.split('\n');
  const font = 'bold 100px ' + label.font;
  ctx.save();
  ctx.font = font;
  const w = Math.max(...lines.map(line => ctx.measureText(line).width)) + 2 * padding;
  ctx.restore();
  const h = lines.length * lineHeight + 2 * padding;
  const scale = Math.min(label.size / 100, width / w, height / h);
  const x = Math.max(0, Math.min(width - w * scale, label.x - w * scale / 2));
  const y = Math.max(0, Math.min(height - h * scale, label.y - h * scale / 2));
  return { ...label, fontSpec: font, lines, scale, x: x + w * scale / 2, y: y + h * scale / 2,
    box: { x, y, w: w * scale, h: h * scale } };
}

export function paintText(ctx, label) {
  const { box, scale, lines, color, style } = label;
  ctx.save();
  ctx.translate(box.x, box.y);
  ctx.scale(scale, scale);
  ctx.font = label.fontSpec;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const contrast = color === '#18181b' ? '#fff' : '#09090b';
  if (style === 'background') {
    ctx.fillStyle = contrast;
    ctx.beginPath();
    ctx.roundRect(0, 0, box.w / scale, box.h / scale, padding);
    ctx.fill();
  }
  ctx.strokeStyle = contrast;
  ctx.lineWidth = 12;
  ctx.lineJoin = 'round';
  ctx.fillStyle = color;
  lines.forEach((line, i) => {
    const x = box.w / scale / 2, y = padding + (i + 0.5) * lineHeight;
    if (style === 'outline') ctx.strokeText(line, x, y);
    ctx.fillText(line, x, y);
  });
  ctx.restore();
}
