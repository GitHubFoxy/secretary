export function callGesture({ pointerId, clientX, clientY }, travel) {
  let moved = false;

  function follow(event) {
    if (event.pointerId !== pointerId) return;
    const dx = Math.abs(event.clientX - clientX);
    const dy = clientY - event.clientY;
    moved ||= Math.hypot(dx, dy) >= 7;
    const distance = moved && dy > dx ? Math.min(dy, travel) : 0;
    return {
      moved,
      progress: travel > 0 ? distance / travel : 0,
      expand: travel > 0 && distance >= Math.min(96, travel * 0.27),
    };
  }

  return { pointerId, follow };
}
