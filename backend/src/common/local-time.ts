/** The date, weekday and hour on the wall where the workspace is. */
export function localTime(now: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const of = (type: string) => parts.find((p) => p.type === type)!.value;
  return {
    date: `${of('year')}-${of('month')}-${of('day')}`,
    monday: of('weekday').startsWith('Mon'),
    weekend: /^S(at|un)/.test(of('weekday')),
    hour: Number(of('hour')),
  };
}
