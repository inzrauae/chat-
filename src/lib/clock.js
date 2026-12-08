/** Injectable clock so lifecycle/billing jobs can be tested deterministically. */
let offsetMs = 0;
export const clock = {
  now: () => new Date(Date.now() + offsetMs),
  iso: () => new Date(Date.now() + offsetMs).toISOString(),
  advance(ms) { offsetMs += ms; },
  reset() { offsetMs = 0; },
};
export const DAY = 86400000;
export const addDays = (d, n) => new Date(new Date(d).getTime() + n * DAY);
export function addInterval(d, interval, count = 1) {
  const x = new Date(d);
  if (interval === 'year') x.setUTCFullYear(x.getUTCFullYear() + count);
  else if (interval === 'month') x.setUTCMonth(x.getUTCMonth() + count);
  else if (interval === 'lifetime') x.setUTCFullYear(x.getUTCFullYear() + 100);
  return x;
}
export const period = (d = clock.now()) => new Date(d).toISOString().slice(0, 7); // YYYY-MM
