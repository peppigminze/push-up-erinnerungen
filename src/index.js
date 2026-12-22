import { DurableObject } from 'cloudflare:workers';
import { next, message } from './time.js';
import { newVapid, send, unb64 } from './webpush.js';

// Nur echte Push-Dienste, damit niemand den Dienst für andere Anfragen missbraucht
const PUSH_HOSTS = /^(fcm\.googleapis\.com|jmt\d+\.google\.com|web\.push\.apple\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*notify\.windows\.com)$/;

/** Ein gemeinsames Schlüsselpaar, beim ersten Aufruf erzeugt. Der private Teil verlässt den Dienst nie. */
export class Keys extends DurableObject {
  vapid() {
    return this.ctx.blockConcurrencyWhile(async () => {
      let v = await this.ctx.storage.get('vapid');
      if (!v) { v = await newVapid(); await this.ctx.storage.put('vapid', v); }
      return v;
    });
  }
}

/** Ein Handy: Abo, Uhrzeiten, heutiger Stand und ein Wecker für die nächste Erinnerung. */
export class Device extends DurableObject {
  async save(d) {
    await this.ctx.storage.put('d', d);
    await this.plan(Date.now());
    return next(Date.now(), d.times, d.tz)?.at ?? null;
  }
  async remove() { await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll(); }
  async plan(now) {
    const d = await this.ctx.storage.get('d'), due = d && next(now, d.times, d.tz);
    await this.ctx.storage.put('due', due ?? null);
    if (due) await this.ctx.storage.setAlarm(due.at); else await this.ctx.storage.deleteAlarm();
  }
  async deliver(msg, ttl) {
    const d = await this.ctx.storage.get('d');
    if (!d) return 404;
    const vapid = await this.env.KEYS.getByName('main').vapid();
    const res = await send(d.sub, JSON.stringify(msg), vapid, this.env.APP_URL, ttl);
    if (res.status === 404 || res.status === 410) await this.remove(); // Abo wurde auf dem Handy beendet
    return res.status;
  }
  async test() {
    const now = Date.now(), last = (await this.ctx.storage.get('tested')) ?? 0;
    if (now - last < 5000) return 429;
    await this.ctx.storage.put('tested', now);
    return this.deliver({ title: 'Es klappt', body: 'So sehen deine Erinnerungen aus.' }, 300);
  }
  async alarm(info) {
    const d = await this.ctx.storage.get('d'), due = await this.ctx.storage.get('due');
    if (!d || !due) return;
    const msg = message(due, d.times, d.progress);
    if (msg) {
      const status = await this.deliver(msg, 3600);
      if (status === 404 || status === 410) return;
      // Bei einer Störung des Push-Diensts nochmals versuchen, danach normal weiterplanen
      if ((status === 429 || status >= 500) && (info?.retryCount ?? 0) < 3) throw new Error(`Push-Dienst: ${status}`);
      if (status >= 400) console.error('Push abgelehnt', status);
    }
    await this.plan(Math.max(Date.now(), due.at));
  }
}

function check(b) {
  const day = /^\d{4}-\d{2}-\d{2}$/;
  const url = new URL(b.sub.endpoint);
  if (url.protocol !== 'https:' || !PUSH_HOSTS.test(url.hostname) || url.port) throw new Error('endpoint');
  if (unb64(b.sub.keys.p256dh).length !== 65 || unb64(b.sub.keys.auth).length !== 16) throw new Error('keys');
  if (!Array.isArray(b.times) || b.times.length > 8 || !b.times.every((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t))) throw new Error('times');
  new Intl.DateTimeFormat('en', { timeZone: b.tz });
  const p = b.progress;
  if (!p || !day.test(p.day) || !Number.isInteger(p.count) || p.count < 0) throw new Error('progress');
  return {
    sub: { endpoint: url.href, keys: { p256dh: b.sub.keys.p256dh, auth: b.sub.keys.auth } },
    times: [...new Set(b.times)], tz: String(b.tz), progress: { day: p.day, count: p.count },
  };
}

export default {
  async fetch(req, env) {
    const allowed = env.ORIGINS.split(' '), origin = req.headers.get('Origin');
    const cors = { 'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0], 'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400', Vary: 'Origin' };
    const json = (body, status = 200) => Response.json(body, { status, headers: cors });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const path = new URL(req.url).pathname;
    if (path === '/key' && req.method === 'GET') return json({ app: 'liegestuetz-jahr', key: (await env.KEYS.getByName('main').vapid()).pub });
    const m = path.match(/^\/device\/([a-f0-9]{32})(\/test)?$/);
    if (!m) return json({ error: 'Nicht gefunden' }, 404);
    const dev = env.DEVICE.getByName(m[1]);
    if (m[2] && req.method === 'POST') { const status = await dev.test(); return json({ status }, status < 300 ? 200 : status === 429 ? 429 : 502); }
    if (!m[2] && req.method === 'DELETE') { await dev.remove(); return json({ ok: true }); }
    if (!m[2] && req.method === 'PUT') {
      const raw = await req.text();
      if (raw.length > 4000) return json({ error: 'Zu gross' }, 413);
      let d; try { d = check(JSON.parse(raw)); } catch { return json({ error: 'Ungültig' }, 400); }
      return json({ next: await dev.save(d) });
    }
    return json({ error: 'Nicht erlaubt' }, 405);
  },
};
