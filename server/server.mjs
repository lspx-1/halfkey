import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
import * as desk from './desk.mjs';

const root = process.env.WEB_DIR ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '../web/dist');
// Only our own scripts run, and no other site can show this page in a frame. Wallets and nodes need open connections, and the Nym library needs eval.
const CSP = "default-src 'self'; script-src 'self' 'unsafe-eval' blob:; worker-src 'self' blob:; connect-src 'self' https: wss: data: blob:; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json' };
const hits = new Map();
setInterval(() => hits.clear(), 60_000);
const who = req => req.headers['cf-connecting-ip'] ?? req.socket.remoteAddress;
const limit = (req, name, max) => {
  const k = name + who(req), n = (hits.get(k) ?? 0) + 1;
  hits.set(k, n); if (n > max) throw Object.assign(Error('too many requests, wait a minute'), { code: 429 });
};
const body = req => new Promise((ok, no) => { let s = ''; req.on('data', d => { s += d; if (s.length > 200_000) { no(Object.assign(Error('too large'), { code: 413 })); req.destroy(); } }); req.on('end', () => { try { ok(JSON.parse(s)); } catch { no(Object.assign(Error('bad JSON'), { code: 400 })); } }); });

// One failed request must not take the desk down. Every step is derived from the chains, so going on is safe.
for (const e of ['uncaughtException', 'unhandledRejection']) process.on(e, x => console.error(e, x));

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'), json = (o, c = 200) => { res.writeHead(c, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };
  try {
    if (u.pathname === '/api/config') return json(await desk.config());
    if (u.pathname === '/api/swaps' && req.method === 'POST') { limit(req, 'c', 4); return json(await desk.create(await body(req), who(req))); }
    if (u.pathname.startsWith('/api/swaps/')) { limit(req, 's', 120); return json(desk.find(u.pathname.slice(11))); }
    if (u.pathname === '/api/blocks') { limit(req, 'b', 60); const b = await desk.blocks(+u.searchParams.get('from')); res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' }); return res.end(b); }
    if (u.pathname === '/api/zcash/broadcast' && req.method === 'POST') { limit(req, 't', 10); return json(await desk.broadcast((await body(req)).raw)); }
    if (u.pathname.startsWith('/api/')) return json({ error: 'not found' }, 404);
    const f = path.join(root, path.normalize(decodeURIComponent(u.pathname === '/' ? '/index.html' : u.pathname)));
    if (!f.startsWith(path.resolve(root) + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404); return res.end('Not found'); }
    const headers = { 'content-type': TYPES[path.extname(f)] ?? 'application/octet-stream', 'cache-control': /-[0-9A-Za-z]{8}\.\w+$/.test(f) ? 'public, max-age=31536000, immutable' : 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'content-security-policy': CSP };
    const gz = f + '.gz';
    if (fs.existsSync(gz) && /gzip/.test(req.headers['accept-encoding'] ?? '')) { res.writeHead(200, { ...headers, 'content-encoding': 'gzip', vary: 'accept-encoding' }); return fs.createReadStream(gz).pipe(res); }
    res.writeHead(200, headers); fs.createReadStream(f).pipe(res);
  } catch (e) {
    // Some errors carry a number of their own, such as 23 for a timeout. Only ours are HTTP codes.
    const ours = e.code >= 400 && e.code < 600; if (!ours) console.error(e);
    if (res.headersSent) return res.end();
    json({ error: ours ? e.message : 'the desk could not do that right now' }, ours ? e.code : 500);
  }
}).listen(process.env.PORT ?? 8787, () => console.log('desk', desk.deskAddress));
// Without a network the desk waits and tries again. It never gives up, because nothing may restart it.
const begin = () => desk.start().catch(e => { console.error(e); setTimeout(begin, 5000); });
begin();
