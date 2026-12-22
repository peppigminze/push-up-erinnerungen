import { DurableObject } from 'cloudflare:workers';
import { next, message } from './time.js';
import { newVapid, send, unb64 } from './webpush.js';
import { TOPIC, after, event, stream, wire } from './ntfy.js';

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
    return { next: next(Date.now(), d.times, d.tz)?.at ?? null, seen: await this.seen() };
  }
  /** Hat sich die ntfy-App in den letzten 15 Minuten gemeldet? */
  async seen() { return this.ctx.getWebSockets().length > 0 || Date.now() - ((await this.ctx.storage.get('seen')) ?? 0) < 9e5; }
  async inbox(since) {
    const d = await this.ctx.storage.get('d');
    if (d?.via !== 'ntfy') return null;
    if (Date.now() - ((await this.ctx.storage.get('seen')) ?? 0) > 3e5) await this.ctx.storage.put('seen', Date.now());
    return { messages: after((await this.ctx.storage.get('log')) ?? [], since), due: (await this.ctx.storage.get('due'))?.at ?? null };
  }
  /** WebSocket der ntfy-App. Schläft zwischen den Nachrichten und kostet dann nichts. */
  async fetch(req) {
    const url = new URL(req.url), topic = url.pathname.split('/')[1], box = await this.inbox(url.searchParams.get('since') ?? 'none');
    if (!box) return new Response(null, { status: 404 });
    const [client, mine] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(mine);
    mine.send(JSON.stringify(event('open', topic)));
    for (const m of box.messages) mine.send(wire(m));
    return new Response(null, { status: 101, webSocket: client });
  }
  webSocketMessage() {}
  webSocketClose(ws) { try { ws.close(); } catch { /* schon zu */ } }
  async post(msg, ttl) {
    const { id } = await this.ctx.storage.get('d'), m = { ...event('message', `liegestuetze-${id}`), title: msg.title, message: msg.body, priority: 4, click: this.env.APP_URL, until: Date.now() + ttl * 1000 };
    await this.ctx.storage.put('log', [...((await this.ctx.storage.get('log')) ?? []), m].slice(-10));
    for (const ws of this.ctx.getWebSockets()) try { ws.send(wire(m)); } catch { /* Verbindung weg */ }
    return 200;
  }
  async remove() { for (const ws of this.ctx.getWebSockets()) try { ws.close(1000, 'aus'); } catch { /* schon zu */ } await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll(); }
  async plan(now) {
    const d = await this.ctx.storage.get('d'), due = d && next(now, d.times, d.tz);
    await this.ctx.storage.put('due', due ?? null);
    if (due) await this.ctx.storage.setAlarm(due.at); else await this.ctx.storage.deleteAlarm();
  }
  async deliver(msg, ttl) {
    const d = await this.ctx.storage.get('d');
    if (!d) return 404;
    if (d.via === 'ntfy') return this.post(msg, ttl);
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
  const via = b.via === 'ntfy' ? 'ntfy' : 'push', url = via === 'push' && new URL(b.sub.endpoint);
  if (via === 'push') {
    if (url.protocol !== 'https:' || !PUSH_HOSTS.test(url.hostname) || url.port) throw new Error('endpoint');
    if (unb64(b.sub.keys.p256dh).length !== 65 || unb64(b.sub.keys.auth).length !== 16) throw new Error('keys');
  }
  if (!Array.isArray(b.times) || b.times.length > 8 || !b.times.every((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t))) throw new Error('times');
  new Intl.DateTimeFormat('en', { timeZone: b.tz });
  const p = b.progress;
  if (!p || !day.test(p.day) || !Number.isInteger(p.count) || p.count < 0) throw new Error('progress');
  return {
    via, ...(url && { sub: { endpoint: url.href, keys: { p256dh: b.sub.keys.p256dh, auth: b.sub.keys.auth } } }),
    times: [...new Set(b.times)], tz: String(b.tz), progress: { day: p.day, count: p.count },
  };
}

export default {
  async fetch(req, env) {
    const allowed = env.ORIGINS.split(' '), origin = req.headers.get('Origin');
    const cors = { 'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0], 'Access-Control-Allow-Methods': 'GET, PUT, POST, DELETE', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400', Vary: 'Origin' };
    const json = (body, status = 200) => Response.json(body, { status, headers: cors });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const { pathname: path, searchParams } = new URL(req.url);
    if (path === '/key' && req.method === 'GET') return json({ app: 'liegestuetz-jahr', key: (await env.KEYS.getByName('main').vapid()).pub });
    const t = path.match(TOPIC);
    if (t && req.method === 'GET') {
      const dev = env.DEVICE.getByName(t[1]);
      if (t[2] === 'auth') return json({ success: true });
      if (t[2] === 'ws') return req.headers.get('Upgrade') === 'websocket' ? dev.fetch(req) : json({ error: 'WebSocket erwartet' }, 426);
      const topic = path.split('/')[1], since = searchParams.get('since') ?? 'none', box = await dev.inbox(since);
      if (!box) return json({ error: 'Kanal unbekannt' }, 404);
      const poll = searchParams.has('poll');
      return new Response(poll ? box.messages.map((x) => wire(x) + '\n').join('') : stream(dev, topic, since, box), { headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    const m = path.match(/^\/device\/([a-f0-9]{32})(\/test)?$/);
    if (!m) return json({ error: 'Nicht gefunden' }, 404);
    const dev = env.DEVICE.getByName(m[1]);
    if (m[2] && req.method === 'POST') { const status = await dev.test(); return json({ status, seen: await dev.seen() }, status < 300 ? 200 : status === 429 ? 429 : 502); }
    if (!m[2] && req.method === 'DELETE') { await dev.remove(); return json({ ok: true }); }
    if (!m[2] && req.method === 'PUT') {
      const raw = await req.text();
      if (raw.length > 4000) return json({ error: 'Zu gross' }, 413);
      let d; try { d = check(JSON.parse(raw)); } catch { return json({ error: 'Ungültig' }, 400); }
      return json(await dev.save({ ...d, id: m[1] }));
    }
    return json({ error: 'Nicht erlaubt' }, 405);
  },
};
