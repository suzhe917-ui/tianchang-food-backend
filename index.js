// Tianchang food plaza backend: shop submissions + message wall + AI proxy.
// Runs on Altare. Data stored in data.json on disk.
// AI: DeepSeek V4.1 Flash via Runcomputer (env RUNCOMPUTER_KEY) races / backs up
// Cloudflare Workers AI. Without the env key everything falls back to Workers AI.
const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data.json');
const WORKER = 'https://tianchang-food-ai.suzhe917.workers.dev';
const DATA_URL = 'https://tianchang-food.go.altare.global/';
const DS_KEY = process.env.RUNCOMPUTER_KEY || '';
const ZAI_KEY = process.env.ZAI_KEY || '';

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

const clean = (s, max) => String(s || '').replace(/<[^>]*>/g, '').replace(/\*\*/g, '').replace(/^#+\s*/gm, '').trim().slice(0, max);

// ---- DeepSeek via Runcomputer (free gateway, slow: race or background only) ----
async function deepseek(system, user, timeoutMs = 60000) {
  if (!DS_KEY) throw new Error('no key');
  const r = await fetch('https://api.runcomputer.id/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + DS_KEY },
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash-1017',
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      max_tokens: 1500,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error('deepseek ' + r.status);
  const d = await r.json();
  const text = ((d.choices || [])[0] || {}).message?.content || '';
  if (!text.trim()) throw new Error('deepseek empty');
  return text.trim();
}

// ---- GLM via Z.AI (free Flash models, env ZAI_KEY) ----
async function glm(system, user, timeoutMs = 60000, retried = false) {
  if (!ZAI_KEY) throw new Error('no zai key');
  const r = await fetch('https://api.z.ai/api/paas/v4/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + ZAI_KEY },
    body: JSON.stringify({
      model: 'glm-4.5-flash',
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      max_tokens: 1500,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (r.status === 429) { await new Promise(x => setTimeout(x, 4000)); if (!retried) return glm(system, user, timeoutMs, true); throw new Error('glm 429'); }
  if (!r.ok) throw new Error('glm ' + r.status);
  const d = await r.json();
  const text = ((d.choices || [])[0] || {}).message?.content || '';
  if (!text.trim()) throw new Error('glm empty');
  return text.trim();
}

// ---- Kilo AI Gateway anonymous free tier (no key, 200 req/hr/IP) ----
async function kilo(system, user, timeoutMs = 60000) {
  const r = await fetch('https://ai-gateway.kilo.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'kilo-auto/free',
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      max_tokens: 1500,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error('kilo ' + r.status);
  const d = await r.json();
  const text = ((d.choices || [])[0] || {}).message?.content || '';
  if (!text.trim()) throw new Error('kilo empty');
  return text.trim();
}

// ---- generic OpenAI-compatible free providers ----
async function oai(url, key, model, system, user, timeoutMs = 60000) {
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = 'Bearer ' + key;
  const r = await fetch(url, {
    method: 'POST', headers,
    body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], max_tokens: 1200 }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(model + ' ' + r.status);
  const d = await r.json().catch(() => ({}));
  const text = ((d.choices || [])[0] || {}).message?.content || '';
  if (!text.trim()) throw new Error(model + ' empty');
  return text.trim();
}
const PROVIDERS = {
  ovh:        { url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions', key: () => process.env.OVH_KEY || '', model: 'DeepSeek-V4.1-Flash' },
  pollinations:{ url: 'https://text.pollinations.ai/openai', key: () => process.env.POLLINATIONS_KEY || '', model: 'openai' },
  sambanova:  { url: 'https://api.sambanova.ai/v1/chat/completions', key: () => process.env.SAMBANOVA_KEY || '', model: 'gpt-oss-120b' },
  openrouter: { url: 'https://openrouter.ai/api/v1/chat/completions', key: () => process.env.OPENROUTER_KEY || '', model: 'google/gemma-4-31b-it:free', models: ['google/gemma-4-31b-it:free','nvidia/nemotron-3.5-lightning:free','meta/muse-ember-1.1:free','google/gemma-4-26b-a4b-it:free'] },
  cohere:     { url: 'https://api.cohere.com/compatibility/v1/chat/completions', key: () => process.env.COHERE_KEY || '', model: 'command-a-03-2025' },
  groq:       { url: 'https://api.groq.com/openai/v1/chat/completions', key: () => process.env.GROQ_KEY || '', model: 'openai/gpt-oss-120b' },
  nvidia:     { url: 'https://integrate.api.nvidia.com/v1/chat/completions', key: () => process.env.NVIDIA_KEY || '', model: 'z-ai/glm-5.3-flash', models: ['z-ai/glm-5.3-flash','moonshotai/kimi-k3.1-pro','minimaxai/minimax-m3.1-flash','nvidia/nemotron-3.5-lightning-30b-a3b'] },
  mistral:    { url: 'https://api.mistral.ai/v1/chat/completions', key: () => process.env.MISTRAL_KEY || '', model: 'mistral-small-latest' },
  vercel:     { url: 'https://ai-gateway.vercel.sh/v1/chat/completions', key: () => process.env.VERCEL_KEY || '', model: 'nvidia/nemotron-3.5-lightning-free', models: ['nvidia/nemotron-3.5-lightning-free','recursive/flint-v1.1','reflection/beam-contributor','google/gemini-2.5-flash'] },
  gemini:     { url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', key: () => process.env.GEMINI_KEY || '', model: 'gemini-3.5-flash-lite' },
};

async function workerPost(pathname, body, timeoutMs = 60000) {
  const r = await fetch(WORKER + pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://suzhelab.com' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('worker ' + r.status);
  return d;
}

// ---- shop list (same source the Worker uses), cached 1h ----
let shopCache = { at: 0, shops: [] };
async function shops() {
  if (Date.now() - shopCache.at < 3600 * 1000 && shopCache.shops.length) return shopCache.shops;
  const d = await (await fetch(DATA_URL, { signal: AbortSignal.timeout(20000) })).json();
  shopCache = { at: Date.now(), shops: d.shops || [] };
  return shopCache.shops;
}

app.get('/', (req, res) => {
  res.json({ ok: true, service: 'tianchang-food-backend', submissions: load().length, deepseek: !!DS_KEY });
});

app.get('/api/list', (req, res) => {
  const list = load().slice(-50).reverse();
  res.json({ count: list.length, items: list });
});

app.post('/api/submit', async (req, res) => {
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
  try {
    const verdict = await Promise.any([
      deepseek(
        '你是美食网站留言审核员。判断投稿是否包含广告推广、联系方式（微信/QQ/手机号）、辱骂攻击、色情、赌博、刷单兼职等违规内容，或明显胡乱填写（店名/地址/内容语无伦次、像乱打的字符、明显不是餐馆）。正常的美食推荐、吐槽、商家自荐介绍都算通过。只回复JSON：{"ok":true} 或 {"ok":false,"reason":"简短原因"}，不要其他文字。',
        name + ' ' + content, 45000
      ).then(out => {
        const m = out.match(/\{[^}]*\}/);
        const v = m ? JSON.parse(m[0]) : { ok: true };
        return { ok: v.ok !== false, reason: v.reason || '' };
      }),
      workerPost('/moderate', { text: name + ' ' + content }, 20000),
    ]);
    if (verdict.ok === false) return res.status(400).json({ ok: false, error: '内容未通过审核：' + (verdict.reason || '疑似广告') });
  } catch (e) { /* AI 审核不可用时放行,不阻塞投稿 */ }
  const item = { type, name, phone, address, content, approved: type === 'message', at: new Date().toISOString() };
  const list = load();
  list.push(item);
  save(list.slice(-500));
  res.json({ ok: true, item });
});

// 投稿审核: 新店默认待审核,站长批准后才进店铺列表
app.post('/api/approve', (req, res) => {
  const token = process.env.ADMIN_TOKEN || '';
  if (!token || (req.body || {}).token !== token) return res.status(403).json({ ok: false, error: '无权限' });
  const name = clean((req.body || {}).name, 40);
  const list = load();
  let changed = 0;
  for (const it of list) if (it.type === 'shop' && it.name === name && !it.approved) { it.approved = true; changed++; }
  if (changed) save(list);
  res.json({ ok: true, changed });
});

// AI 选店: DeepSeek 与 Workers AI 竞速,谁先回用谁;相同问题缓存1小时
const aiHits = new Map();
const aiCache = new Map();
app.post('/api/ai', async (req, res) => {
  console.log('api/ai hit', JSON.stringify(req.body || {}).slice(0, 120));
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown');
  const now = Date.now();
  const arr = (aiHits.get(ip) || []).filter(t => now - t < 3600 * 1000);
  if (arr.length >= 300) return res.status(429).json({ error: '问得太频繁了，歇一会儿再问' });
  arr.push(now); aiHits.set(ip, arr);
  const q = clean((req.body || {}).q, 200);
  if (!q) return res.status(400).json({ error: '先说说你想吃什么' });
  const model = ['deepseek', 'workers', 'glm', 'kilo', ...Object.keys(PROVIDERS)].includes((req.body || {}).model) ? req.body.model : 'auto';
  const cacheKey = model + '|' + q;
  const hit = aiCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 3600 * 1000) return res.json({ answer: hit.answer, model: hit.model });
  const sys = '你被接入安徽天长市美食广场网站帮用户挑店聊天，性格亲切幽默。不要自称小助手，不要给自己编身份；用户问你是什么模型，就如实说你自己的真实模型名称。用户聊什么都可以正常聊、认真回答，不要强行把话题拉回美食。如果用户想吃东西或问去哪吃，就从给定的店铺列表里推荐2-3家（只能推荐列表里的店，不要编造），写清店名、人均和推荐理由。语气自然简洁，用中文回答，总长不超过220字。不要使用Markdown格式，不要加粗。';
  const withShops = async (fn) => {
    const list = (await shops()).slice()
      .sort((a, b) => (b.reviews || 0) - (a.reviews || 0)).slice(0, 36)
      .map(s => `${s.name}|人均${s.avgPrice ?? '?'}元|评分${s.rating ?? '?'}|招牌:${(s.signature || []).slice(0, 2).join('、')}`)
      .join('\n');
    return fn(sys, `店铺列表（店名|人均|评分|招牌菜）：\n${list}\n\n用户说：${q}`, 75000);
  };
  const viaWorkers = () => workerPost('/', { q }, 90000).then(d => {
    if (!d.answer || d.answer.includes('暂时没想好')) throw new Error('worker empty');
    return d.answer;
  });
  const routes = {
    deepseek: () => withShops(deepseek),
    workers: viaWorkers,
    glm: () => withShops(glm),
    kilo: () => withShops(kilo),
    ...Object.fromEntries(Object.entries(PROVIDERS).map(([k, v]) => [k, () => withShops(async (sys, usr, t) => { let err; for (const m of (v.models || [v.model])) { try { return await oai(v.url, v.key(), m, sys, usr, t); } catch (e) { err = e; } } throw err; })])),
  };
  try {
    let answer, used = model;
    if (model === 'auto') {
      const racers = [routes.deepseek(), routes.workers(), routes.kilo(), routes.ovh(), routes.pollinations()];
      for (const k of Object.keys(PROVIDERS)) if (PROVIDERS[k].key()) racers.push(routes[k]());
      if (ZAI_KEY) racers.push(routes.glm());
      answer = await Promise.any(racers);
      used = 'auto';
    } else {
      answer = await routes[model]();
    }
    answer = clean(answer, 4000);
    aiCache.set(cacheKey, { at: Date.now(), answer, model: used });
    res.json({ answer, model: used });
  } catch (e) {
    console.log('api/ai error', model, e && e.message, e && e.cause && e.cause.message);
    if (model === 'glm' && !ZAI_KEY) return res.json({ error: 'GLM 还没接通，换个模型试试' });
    if (PROVIDERS[model] && !PROVIDERS[model].key() && !['ovh', 'pollinations'].includes(model)) return res.json({ error: '这个模型还没接通（没填 key），换个模型试试' });
    res.json({ error: '这个模型暂时忙不过来，换个模型或稍后再试' });
  }
});

// 今日推荐: 每天只生成一次,落盘缓存;DeepSeek 优先,失败回退 Worker
const DAILY_FILE = path.join(__dirname, 'daily.json');
app.get('/api/daily', async (req, res) => {
  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  try {
    const saved = JSON.parse(fs.readFileSync(DAILY_FILE, 'utf8'));
    if (saved.date === today && saved.text) return res.json({ date: saved.date, text: clean(saved.text, 1000) });
  } catch (e) {}
  try {
    const list = await shops();
    const seed = [...today].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
    const picks = [0, 1, 2].map(i => list[(seed * (i * 2654435761 % 100000 + 97)) % list.length]).filter(Boolean);
    const text = await deepseek(
      '你是安徽天长市美食广场的编辑。写一段80字以内的「今日推荐」文案，介绍给定的3家店，语气热情亲切，不要Markdown，不要编造给定信息之外的菜品。',
      `日期：${today}\n今日主推：\n` + picks.map(s => `${s.name}|人均${s.avgPrice ?? '?'}元|招牌:${(s.signature || []).slice(0, 3).join('、')}`).join('\n'),
      90000
    );
    const out = { date: today, text: clean(text, 1000) };
    fs.writeFileSync(DAILY_FILE, JSON.stringify(out));
    return res.json(out);
  } catch (e) { /* fall through to worker */ }
  try {
    const r = await fetch(WORKER + '/daily', { signal: AbortSignal.timeout(60000) });
    const d = await r.json();
    if (d.text) { d.text = clean(d.text, 1000); fs.writeFileSync(DAILY_FILE, JSON.stringify(d)); return res.json(d); }
    res.status(502).json({ error: '今日推荐生成失败' });
  } catch (e) { res.status(502).json({ error: '今日推荐生成失败' }); }
});

// AI 语义搜索代理;Worker 不可用(如免费额度耗尽)时回退关键词匹配
app.post('/api/search', async (req, res) => {
  const q = clean((req.body || {}).q, 100);
  if (!q) return res.status(400).json({ error: '先输入想找的' });
  try {
    const d = await workerPost('/search', { q }, 30000);
    if (d.names) return res.json(d);
    throw new Error('no names');
  } catch (e) {
    try {
      const list = await shops();
      const names = list
        .filter(s => (s.name + ' ' + (s.signature || []).join(' ') + ' ' + (s.category || '')).includes(q))
        .slice(0, 12).map(s => s.name);
      return res.json({ names, fallback: true });
    } catch (e2) {
      return res.status(502).json({ error: '搜索失败，稍后再试' });
    }
  }
});

// 高德自动刷新: 每周扫一遍天长餐饮 POI,落盘缓存;无 AMAP_KEY 时返回空
const AMAP_KEY = process.env.AMAP_KEY || '';
const AMAP_FILE = path.join(__dirname, 'amap-cache-v6.json');
const AMAP_KEYWORDS = ['火锅', '烧烤', '龙虾', '面馆', '奶茶', '饭店', '农家菜', '快餐', '小吃', '蛋糕', '咖啡', '羊肉', '鱼馆', '饺子', '烧饼', '卤鹅', '麻辣烫', '西餐', '重庆小面', '小面', '拉面', '米线', '粉丝', '砂锅', '牛肉汤', '羊肉面', '汤包', '馄饨', '卤菜', '酸菜鱼', '地锅鸡', '烤鱼', '冒菜', '串串', '奶茶店', '蛋糕店', '早餐', '夜宵'];
const CAT_RULES = [
  [/火锅|涮|串串|麻辣烫|冒菜/, '火锅'],
  [/烧烤|烤肉|烤串/, '烧烤'],
  [/龙虾|海鲜|鱼馆|蟹|水产/, '龙虾海鲜'],
  [/面馆|面条|米线|粉丝|拉面|凉皮|螺蛳粉/, '面馆米线'],
  [/奶茶|咖啡|蛋糕|甜品|冰淇淋|茶饮|烘焙|面包|冷饮/, '甜点饮品'],
  [/西餐|牛排|披萨|寿司|日料|料理|韩|泰国|越南|汉堡王|肯德基|麦当劳/, '西餐日韩'],
  [/农家|土菜|私房菜|农庄/, '农家菜'],
  [/快餐|小吃|炒饭|盖浇|汤包|饺子|馄饨|卤|烧饼|粥/, '小吃快餐'],
];
function guessCat(name, typ) {
  for (const [re, c] of CAT_RULES) if (re.test(name + (typ || ''))) return c;
  return '本地菜';
}
let amapRefreshing = null;
function refreshAmap() {
  if (!AMAP_KEY) return Promise.resolve();
  if (amapRefreshing) return amapRefreshing;
  amapRefreshing = (async () => {
    try {
    const byId = new Map();
    // Union sweep: every keyword deep + every catering type subdivision.
    const jobs = [
      ...AMAP_KEYWORDS.map(kw => ({ keywords: kw, pages: 8 })),
      ...['050100','050200','050300','050400','050500','050600','050700','050800','050900'].map(types => ({ types, pages: 60 })),
    ];
    for (const job of jobs) {
      for (let page = 1; page <= job.pages; page++) {
        // Altare (SG) cannot reach restapi.amap.com directly; proxy via Worker.
        const d = await workerPost('/amap', { key: AMAP_KEY, keywords: job.keywords, types: job.types, page }, 45000).catch(() => ({}));
        const pois = d.pois || [];
        for (const p of pois) {
          if (!p.id || byId.has(p.id)) continue;
          const b = p.business || {};
          byId.set(p.id, {
            name: (p.name || '').trim(),
            category: guessCat(p.name || '', p.type),
            avgPrice: b.cost ? Math.round(parseFloat(b.cost)) : null,
            rating: b.rating ? parseFloat(b.rating) : null,
            reviews: null,
            address: p.address || '',
            phone: (b.tel || '').split(';')[0].trim() || null,
            signature: b.keytag ? [b.keytag] : [],
            source: '高德地图',
            sourceUrl: 'https://www.amap.com/place/' + p.id,
            photo: (p.photos || [])[0]?.url || null,
            hours: b.opentime_week || b.opentime_today || null,
            amapId: p.id,
            lng: p.location ? parseFloat(p.location.split(',')[0]) : null,
            lat: p.location ? parseFloat(p.location.split(',')[1]) : null,
          });
        }
        if (pois.length < 25) break;
      }
    }
    if (byId.size >= 20) {
      fs.writeFileSync(AMAP_FILE, JSON.stringify({ at: Date.now(), shops: [...byId.values()] }));
    }
    } catch (e) { /* keep stale cache */ }
  })().finally(() => { amapRefreshing = null; });
  return amapRefreshing;
}
app.get('/api/amap-debug', async (req, res) => {
  if (!AMAP_KEY) return res.json({ keySet: false });
  try {
    const d = await workerPost('/amap', { key: AMAP_KEY, keywords: '火锅', page: 1 }, 45000);
    res.json({ keySet: true, keyLen: AMAP_KEY.length, status: d.status, info: d.info, infocode: d.infocode, count: d.count, pois: (d.pois || []).length });
  } catch (e) { res.json({ keySet: true, error: String(e).slice(0, 200) }); }
});
app.get('/api/amap-shops', async (req, res) => {
  let cache = null;
  try { cache = JSON.parse(fs.readFileSync(AMAP_FILE, 'utf8')); } catch (e) {}
  const fresh = cache && Date.now() - cache.at < 7 * 24 * 3600 * 1000;
  if (!fresh) refreshAmap(); // background; serve stale meanwhile
  if (cache && cache.shops) return res.json({ shops: cache.shops, updatedAt: new Date(cache.at).toISOString() });
  // first run: wait for the sweep so the page gets data
  await refreshAmap();
  try {
    cache = JSON.parse(fs.readFileSync(AMAP_FILE, 'utf8'));
    return res.json({ shops: cache.shops, updatedAt: new Date(cache.at).toISOString() });
  } catch (e) { return res.json({ shops: [] }); }
});

app.listen(PORT, () => console.log('listening on', PORT));
