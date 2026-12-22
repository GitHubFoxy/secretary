// Bind only after the microphone and the audio pipeline have started.
// Native shares its audio clock with capture. Only the caller can pause output safely.
export function watchCallAudioRoute({recover, onFocus, cascade = false}, view = window) {
  const bridge = view.SecretaryCallAudio ?? (cascade && view.SecretaryCallVolume);
  if (!bridge) return;
  let active = false, focus;

  function restore() {
    if (active && focus === 'ready' && !view.document.hidden) recover();
  }
  function message({data}) {
    if (!active) return;
    if (data === 'route') return restore();
    if (!['ready', 'interrupted', 'lost'].includes(data)) return;
    focus = data;
    onFocus(data === 'ready');
    restore();
  }
  function start() {
    if (active) return;
    active = true;
    bridge.postMessage('start');
  }
  function stop() {
    if (!active) return;
    active = false;
    if (focus === 'ready') onFocus(false);
    focus = undefined;
    bridge.postMessage('stop');
  }
  function gesture() {
    if (active && focus === 'lost') {
      focus = undefined;
      bridge.postMessage('start');
    } else restore();
  }

  if (view.SecretaryCallAudio) bridge.onmessage = message;
  view.addEventListener('pageshow', start);
  view.addEventListener('pagehide', stop);
  view.addEventListener('focus', restore);
  view.addEventListener('pointerup', gesture, true);
  view.document.addEventListener('visibilitychange', restore);
  start();
  return () => {
    stop();
    if (view.SecretaryCallAudio) bridge.onmessage = null;
    view.removeEventListener('pageshow', start);
    view.removeEventListener('pagehide', stop);
    view.removeEventListener('focus', restore);
    view.removeEventListener('pointerup', gesture, true);
    view.document.removeEventListener('visibilitychange', restore);
  };
}
