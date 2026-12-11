// Tianchang food plaza backend: shop submissions + message wall.
// Runs on Altare (replaces test-app). Data stored in data.json on disk.
const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data.json');

app.use(express.json({ limit: '16kb' }));
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

function load() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch (e) { return []; }
}
function save(list) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(list, null, 2));
}

const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < 3600 * 1000);
  if (arr.length >= 10) return true;
  arr.push(now);
  hits.set(ip, arr);
  return false;
}

const clean = (s, max) => String(s || '').replace(/<[^>]*>/g, '').trim().slice(0, max);

app.get('/', (req, res) => {
  res.json({ ok: true, service: 'tianchang-food-backend', submissions: load().length });
});

app.get('/api/list', (req, res) => {
  const list = load().slice(-50).reverse();
  res.json({ count: list.length, items: list });
});

app.post('/api/submit', (req, res) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  if (rateLimited(String(ip))) return res.status(429).json({ ok: false, error: '提交太频繁了，稍后再试' });
  const b = req.body || {};
  const type = b.type === 'shop' ? 'shop' : 'message';
  const name = clean(b.name, 40);
  const phone = clean(b.phone, 20);
  const address = clean(b.address, 80);
  const content = clean(b.content, 300);
  if (!name || !content) return res.status(400).json({ ok: false, error: '店名/昵称和内容不能为空' });
  if (/https?:\/\//i.test(content + name)) return res.status(400).json({ ok: false, error: '不能带链接' });
  const item = { type, name, phone, address, content, at: new Date().toISOString() };
  const list = load();
  list.push(item);
  save(list.slice(-500));
  res.json({ ok: true, item });
});

// AI 选店代理: workers.dev 域名在国内直连不通,经本后端转发到 Cloudflare Worker
const aiHits = new Map();
app.post('/api/ai', async (req, res) => {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown');
  const now = Date.now();
  const arr = (aiHits.get(ip) || []).filter(t => now - t < 3600 * 1000);
  if (arr.length >= 20) return res.status(429).json({ error: '问得太频繁了，歇一会儿再问' });
  arr.push(now); aiHits.set(ip, arr);
  const q = clean((req.body || {}).q, 200);
  if (!q) return res.status(400).json({ error: '先说说你想吃什么' });
  try {
    const r = await fetch('https://tianchang-food-ai.suzhe917.workers.dev/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Origin': 'https://suzhelab.com' },
      body: JSON.stringify({ q }),
      signal: AbortSignal.timeout(90000),
    });
    const d = await r.json().catch(() => ({}));
    res.status(r.ok ? 200 : 502).json(d.answer ? d : { error: d.error || 'AI 暂时忙不过来，稍后再试' });
  } catch (e) {
    res.status(502).json({ error: 'AI 暂时忙不过来，稍后再试' });
  }
});

app.listen(PORT, () => console.log('listening on', PORT));
