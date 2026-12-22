// Zeitrechnung in der Zeitzone des Handys, auch über die Zeitumstellung hinweg.
export const START = '2027-01-01';

export function local(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(ms).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, asUtc: Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) };
}
export function toUtc(day, time, tz) {
  const want = Date.parse(`${day}T${time}:00Z`);
  let t = want;
  for (let i = 0; i < 3; i++) t += want - local(t, tz).asUtc;
  return t;
}
const addDays = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);

/** Nächste Erinnerung nach "now": { at, day, time } oder null ohne Zeiten. */
export function next(now, times, tz) {
  if (!times.length) return null;
  const today = local(now, tz).day, first = today < START ? START : today;
  for (let i = 0; i < 3; i++) {
    const day = addDays(first, i);
    for (const time of [...times].sort()) { const at = toUtc(day, time, tz); if (at > now) return { at, day, time }; }
  }
  return null;
}
export const goalOf = (day) => (Date.parse(day) - Date.parse(day.slice(0, 4) + '-01-01')) / 864e5 + 1;

/** Text der Nachricht, oder null, wenn das Tagesziel erreicht ist. */
export function message({ day, time }, times, progress) {
  const goal = goalOf(day), have = progress?.day === day ? progress.count : 0, left = goal - have;
  if (left <= 0) return null;
  const last = time === [...times].sort().at(-1) && times.length > 1;
  const body = have ? `Noch ${left} von ${goal} für heute.` : goal === 1 ? 'Heute steht 1 Liegestütz an.' : `Heute stehen ${goal} Liegestütze an.`;
  return { title: last ? 'Letzte Erinnerung für heute' : `Tag ${goal}`, body };
}
