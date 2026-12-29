// Only output nodes are replaced. The microphone can share this clock.
export function playback(context, changed) {
  const queue = new Set();
  let focused = true, vadPaused = false;
  let paused = false, next = 0, duration = 0;
  function schedule(item) {
    const source = item.source = context.createBufferSource();
    source.buffer = item.buffer;
    source.connect(context.destination);
    source.onended = () => {
      if (item.source === source && queue.delete(item) && !queue.size) changed();
    };
    item.start = Math.max(next, context.currentTime);
    source.start(item.start, item.offset);
    item.onStart?.(item.start);
    item.onStart = undefined;
    next = item.start + item.buffer.duration - item.offset;
  }
  function stopNode(item) {
    const source = item.source;
    item.source = null;
    source?.stop();
  }
  function syncPause() {
    const value = !focused || vadPaused;
    if (value === paused) return;
    paused = value;
    if (!queue.size) { next = 0; return; }
    const now = context.currentTime;
    next = 0;
    for (const item of queue) {
      if (!paused) { schedule(item); continue; }
      stopNode(item);
      item.offset += Math.max(0, now - item.start);
      if (item.offset >= item.buffer.duration) queue.delete(item);
      else next += item.buffer.duration - item.offset;
    }
    if (!queue.size) changed();
  }
  return {
    get playing() { return queue.size > 0; },
    get heard() { return duration - (paused ? next : Math.max(0, next - context.currentTime)); },
    add(buffer, onStart) {
      const item = {buffer, offset:0, onStart};
      queue.add(item);
      duration += buffer.duration;
      if (paused) next += buffer.duration;
      else schedule(item);
      return item.start;
    },
    focus(value) {
      focused = value;
      syncPause();
    },
    pause(value) {
      vadPaused = value && queue.size > 0;
      syncPause();
    },
    stop() {
      for (const item of queue) stopNode(item);
      queue.clear();
      vadPaused = false;
      paused = !focused;
      duration = next = 0;
    },
  };
}

export function resumeAudio(context) {
  if (context?.state !== 'suspended' && context?.state !== 'interrupted') return;
  context.resume().catch(error => {
    if (context.state !== 'closed') console.warn('Не удалось возобновить звук', error.name);
  });
}

export function watchCallAudio(page, view, recover) {
  function restore() {
    if (!page.hidden) recover();
  }
  page.addEventListener('visibilitychange', restore);
  page.addEventListener('pointerup', restore, true);
  view.addEventListener('focus', restore);
  return () => {
    page.removeEventListener('visibilitychange', restore);
    page.removeEventListener('pointerup', restore, true);
    view.removeEventListener('focus', restore);
  };
}

// PCM chunks are scheduled against one audio clock, so consecutive chunks play in order.
export function createSpeechPlayer(onChange, AudioContextImpl = AudioContext, onPlaying = () => {}) {
  let context, output, carry = null, active = false;
  function changed() { onChange(active || !!output?.playing); onPlaying(!!output?.playing); }
  function unlock() {
    context ||= new AudioContextImpl();
    output ||= playback(context, changed);
    resumeAudio(context);
  }
  function stop() {
    active = false; carry = null;
    output?.stop(); changed();
  }
  return {
    unlock, stop, recover() { if (active || output?.playing) resumeAudio(context); },
    pause(value) { output?.pause(value); },
    start() { stop(); active = true; changed(); },
    done() { active = false; changed(); },
    audio(data, rate) {
      if (!active) return;
      unlock();
      const raw = Uint8Array.from(atob(data), c => c.charCodeAt(0));
      const bytes = new Uint8Array(raw.length + (carry === null ? 0 : 1));
      if (carry !== null) bytes[0] = carry;
      bytes.set(raw, carry === null ? 0 : 1);
      carry = bytes.length % 2 ? bytes[bytes.length - 1] : null;
      const count = Math.floor(bytes.length / 2);
      if (!count) return;
      const buffer = context.createBuffer(1, count, rate), samples = buffer.getChannelData(0), view = new DataView(bytes.buffer);
      for (let i = 0; i < count; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
      output.add(buffer); changed();
      return true;
    },
  };
}
