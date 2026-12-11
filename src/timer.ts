// Node fires timers longer than 2^31-1 ms (~24.8 days) immediately. Chain shorter timers so any
// interval or deadline the agent chooses works as asked.
const MAX = 2 ** 31 - 1;
export function later(fn, ms) {
  const h = { t: undefined, cancelled: false };
  const step = (left) => {
    h.t = setTimeout(
      () => {
        if (h.cancelled) return;
        left > MAX ? step(left - MAX) : fn();
      },
      Math.min(left, MAX),
    ).unref();
  };
  step(Math.max(0, ms));
  return h;
}
export function cancel(h) {
  if (!h) return;
  h.cancelled = true;
  clearTimeout(h.t);
}
