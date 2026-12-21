export function liveTestClock() {
  const originalNow = performance.now;
  const original = {setTimeout,clearTimeout};
  const timers = new Map<number,{at:number;fn:()=>void}>();
  let now = 0, id = 0;
  performance.now = ()=>now;
  Object.assign(globalThis,{
    setTimeout(fn:()=>void,delay:number) { timers.set(++id,{at:now+delay,fn}); return id; },
    clearTimeout(key:number) { timers.delete(key); },
  });
  function advance(ms:number) {
    const end = now + ms;
    while (true) {
      const first = [...timers].sort((a,b)=>a[1].at-b[1].at)[0];
      if (!first || first[1].at>end) break;
      timers.delete(first[0]);
      now = first[1].at;
      first[1].fn();
    }
    now = end;
  }
  return {advance, restore() { performance.now = originalNow; Object.assign(globalThis,original); }};
}
