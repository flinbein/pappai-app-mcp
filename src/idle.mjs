/**
 * Ends a process that has nothing to do: the next call starts another one, and pappai keeps the methods in the meantime.
 * @param {() => boolean} busy
 * @param {() => Promise<void>} end
 */
export function endWhenIdle(busy, end, {idleMs = 60_000, everyMs = 5000} = {}) {
  let since = performance.now(), ending = false;
  const timer = setInterval(() => {
    if (busy()) { since = performance.now(); return; }
    if (ending || performance.now() - since < idleMs) return;
    ending = true;
    // Without an answer the process simply goes on.
    end().catch(() => { ending = false; since = performance.now(); });
  }, everyMs);
  timer.unref();
  return {touch: () => { since = performance.now(); }, stop: () => clearInterval(timer)};
}
