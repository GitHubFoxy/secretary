// Keep the common edges even when the middle is too large for a line LCS.
export function skillDiff(active, draft) {
  const a = active.split('\n'), b = draft.split('\n');
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const n = endA - start, m = endB - start;
  const changes = [];
  if (n + m > 4000 || (n + 1) * (m + 1) > 1_000_000) {
    if (n) changes.push({removed:true, line:start + 1, text:a.slice(start, endA).join('\n')});
    if (m) changes.push({removed:false, line:start + 1, text:b.slice(start, endB).join('\n')});
    return changes;
  }
  const width = m + 1;
  const lengths = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const k = i * width + j;
      lengths[k] = a[start+i] === b[start+j] ? 1 + lengths[k+width+1] : Math.max(lengths[k+width], lengths[k+1]);
    }
  }
  let i = 0, j = 0;
  while (i < n || j < m) {
    const k = i * width + j;
    if (i < n && j < m && a[start+i] === b[start+j]) { i++; j++; continue; }
    const removed = j === m || (i < n && lengths[k+width] >= lengths[k+1]);
    const index = start + (removed ? i++ : j++);
    changes.push({removed, line:index + 1, text:(removed ? a : b)[index]});
  }
  return changes;
}
