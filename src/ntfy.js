// Privater Kanal für die ntfy-App (Android), für Handys ohne funktionierendes Google-Push.
// Nur das, was die App braucht: /<kanal>/json (Stream und Abfrage), /<kanal>/ws und /<kanal>/auth.
export const TOPIC = /^\/liegestuetze-([a-f0-9]{32})\/(json|ws|auth)$/;
const POLL = 20_000, KEEPALIVE = 45_000, LIFETIME = 10 * 60_000;
const now = () => Math.floor(Date.now() / 1000);

export const event = (type, topic) => ({ id: crypto.randomUUID().slice(0, 12), time: now(), event: type, topic });

/** Nachrichten nach "since" (ID, "all" oder "none"), abgelaufene nie. */
export function after(log, since, at = Date.now()) {
  const live = log.filter((m) => m.until > at), i = log.findIndex((m) => m.id === since);
  // "none" schickt die App, bis sie je etwas empfangen hat. Kurz Zurückliegendes trotzdem liefern: Doppeltes erkennt sie an der ID.
  if (since === 'none') return live.filter((m) => m.time * 1000 > at - LIFETIME);
  return i < 0 ? live : live.filter((m) => log.indexOf(m) > i);
}
export const wire = ({ until, ...m }) => JSON.stringify(m);

/**
 * Dauerstream. Läuft im Worker und fragt das Gerät kurz ab, statt es dauernd wach zu halten.
 * Nach zehn Minuten endet er sauber, die App verbindet sich dann sofort neu.
 */
export function stream(dev, topic, since, first) {
  const enc = new TextEncoder(); let open = true, wake;
  const sleep = (ms) => new Promise((r) => { wake = r; setTimeout(r, ms); });
  return new ReadableStream({
    async start(c) {
      const line = (s) => c.enqueue(enc.encode(s + '\n'));
      const end = Date.now() + LIFETIME; let beat = Date.now() + KEEPALIVE, box = first;
      try {
        line(JSON.stringify(event('open', topic)));
        while (open) {
          for (const m of box.messages) { line(wire(m)); since = m.id; }
          if (Date.now() >= end) break;
          const due = box.due ? box.due + 1500 - Date.now() : Infinity;
          await sleep(Math.max(1000, Math.min(POLL, due > 0 ? due : POLL, beat - Date.now())));
          if (!open) return;
          if (Date.now() >= beat) { line(JSON.stringify(event('keepalive', topic))); beat = Date.now() + KEEPALIVE; }
          box = await dev.inbox(since);
          if (!box) break;
        }
        c.close();
      } catch (e) { if (open) c.error(e); }
    },
    cancel() { open = false; wake?.(); },
  });
}
