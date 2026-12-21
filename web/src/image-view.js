export const maxZoom = 12;

export function fitView(width, height, imageWidth, imageHeight) {
  const scale = Math.min(width / imageWidth, height / imageHeight);
  return { width, height, scale, zoom: 1, w: imageWidth * scale, h: imageHeight * scale,
    x: (width - imageWidth * scale) / 2, y: (height - imageHeight * scale) / 2 };
}

export function imagePoint(view, point) {
  return { x: (point.x - view.x) / view.scale, y: (point.y - view.y) / view.scale };
}

function offset(value, space) {
  return space >= 0 ? space / 2 : Math.max(space, Math.min(0, value));
}

// При щипке точка под серединой пальцев должна двигаться вместе с ними.
export function moveView(view, from, to, zoom) {
  zoom = Math.min(maxZoom, Math.max(1, zoom));
  const ratio = zoom / view.zoom;
  const w = view.w * ratio, h = view.h * ratio;
  return { ...view, zoom, w, h, scale: view.scale * ratio,
    x: offset(to.x - (from.x - view.x) * ratio, view.width - w),
    y: offset(to.y - (from.y - view.y) * ratio, view.height - h) };
}
