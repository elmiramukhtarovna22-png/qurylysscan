// ДефектАссистент — сервер без внешних зависимостей (Node 18+).
// Раздаёт приложение (public/) и принимает фото на /api/analyze. API-ключ хранится только здесь.
const http = require('http');
const fs = require('fs');
const path = require('path');

// --- .env (локальный запуск)
try {
  fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/).forEach(l => {
    const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !l.trim().startsWith('#') && !(m[1] in process.env)) process.env[m[1]] = m[2];
  });
} catch (_) {}

const PORT = process.env.PORT || 3000;
const PROVIDER = (process.env.AI_PROVIDER || 'gemini').toLowerCase();
const ACCESS_CODE = process.env.ACCESS_CODE || '';
const LIMIT = parseInt(process.env.RATE_LIMIT_PER_HOUR || '30', 10);
const MOCK = process.env.MOCK === '1'; // только для проверки интерфейса без ключа

// --- База норм РК: knowledge/norms.md, записи разделены пустой строкой, строки с // — комментарии
function loadNorms() {
  try {
    const np = fs.existsSync(path.join(__dirname, 'knowledge', 'norms.md')) ? path.join(__dirname, 'knowledge', 'norms.md') : path.join(__dirname, 'norms.md');
    return fs.readFileSync(np, 'utf8')
      .split(/\r?\n/).filter(l => !l.trim().startsWith('//')).join('\n')
      .split(/\n\s*\n/).map(s => s.trim()).filter(Boolean);
  } catch (_) { return []; }
}
const tokens = s => (s.toLowerCase().match(/[a-zа-яәіңғүұқөһ0-9]{4,}/g) || []).map(w => w.slice(0, 6));
function pickNorms(query) {
  const all = loadNorms();
  if (all.join('\n\n').length < 12000) return all; // небольшая база — отдаём целиком
  const q = new Set(tokens(query));
  return all.map(c => ({ c, s: tokens(c).filter(t => q.has(t)).length }))
    .sort((a, b) => b.s - a.s).slice(0, 8).filter(x => x.s > 0).map(x => x.c);
}

const SYSTEM = `Ты — ИИ-помощник технадзора «ДефектАссистент». Ты анализируешь фото повреждений зданий (стены, перекрытия, фундаменты, кровля) и готовишь предварительный акт осмотра. Ты не заменяешь инженера.
ЗАДАЧА: 1) Определи вид дефекта (трещина, отслоение штукатурки, протечка, коррозия арматуры, деформация, иное). 2) Опиши расположение, характер (вертикальная/горизонтальная/диагональная/паутинообразная), ориентировочное раскрытие, признаки развития. 3) Оцени предварительную степень опасности: НИЗКАЯ, СРЕДНЯЯ или ВЫСОКАЯ, и объясни простым языком. 4) Дай рекомендации: что проверить, нужен ли инженер (срочно/планово/нет), как наблюдать за дефектом (маяки, фотофиксация, интервалы). 5) Ссылайся на нормы ТОЛЬКО из раздела НОРМЫ (документ и пункт). Если подходящего фрагмента нет — массив "нормы" пустой. Никогда не придумывай номера документов и пунктов.
ПРАВИЛА: если фото нечёткое, слишком далёкое или не про здание — степень "НЕДОСТАТОЧНО ДАННЫХ" и укажи, что переснять (общий план, крупный план, линейка для масштаба). Не давай окончательных заключений о несущей способности. При признаках высокой опасности (сквозные или быстро растущие трещины, прогиб перекрытий, трещины в несущих элементах) рекомендуй срочный вызов инженера. Пиши просто, без жаргона, на языке, указанном пользователем.
ФОРМАТ: верни ТОЛЬКО JSON без markdown: {"вид_дефекта":"","описание":"","степень_опасности":"НИЗКАЯ|СРЕДНЯЯ|ВЫСОКАЯ|НЕДОСТАТОЧНО ДАННЫХ","объяснение":"","рекомендации":[""],"нормы":[{"документ":"","пункт":""}],"нужен_инженер":"срочно|планово|нет","ограничения":""}`;

async function callGemini(sys, text, mime, b64) {
  const key = process.env.GEMINI_API_KEY; if (!key) throw new Error('Не задан GEMINI_API_KEY');
  const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: sys }] },
      contents: [{ role: 'user', parts: [{ inline_data: { mime_type: mime, data: b64 } }, { text }] }],
      generationConfig: { temperature: 0.2, responseMimeType: 'application/json' }
    })
  });
  const j = await r.json();
  if (!r.ok) throw new Error('Gemini: ' + (j.error && j.error.message || r.status));
  const p = j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts;
  if (!p) throw new Error('Gemini вернул пустой ответ (возможно, сработал фильтр безопасности)');
  return p.map(x => x.text || '').join('');
}
async function callAnthropic(sys, text, mime, b64) {
  const key = process.env.ANTHROPIC_API_KEY; if (!key) throw new Error('Не задан ANTHROPIC_API_KEY');
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5', max_tokens: 1800, system: sys,
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: mime, data: b64 } }, { type: 'text', text }] }]
    })
  });
  const j = await r.json();
  if (!r.ok) throw new Error('Anthropic: ' + (j.error && j.error.message || r.status));
  return (j.content || []).map(x => x.text || '').join('');
}
function parseJSON(t) {
  t = t.replace(/```json|```/g, '').trim();
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  return JSON.parse(a >= 0 ? t.slice(a, b + 1) : t);
}

// --- простой лимит запросов
const hits = new Map();
function limited(ip) {
  const now = Date.now(), arr = (hits.get(ip) || []).filter(t => now - t < 3600e3);
  arr.push(now); hits.set(ip, arr); return arr.length > LIMIT;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.ico': 'image/x-icon' };
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

  if (url.pathname === '/api/health') return send(res, 200, { ok: true, provider: PROVIDER, needCode: !!ACCESS_CODE, mock: MOCK });

  if (url.pathname === '/api/analyze' && req.method === 'POST') {
    if (ACCESS_CODE && req.headers['x-access-code'] !== ACCESS_CODE) return send(res, 401, { error: 'Неверный код доступа' });
    if (limited(ip)) return send(res, 429, { error: 'Слишком много запросов. Попробуйте позже.' });
    let body = ''; let size = 0;
    req.on('data', c => { size += c.length; if (size > 9e6) { req.destroy(); } else body += c; });
    req.on('end', async () => {
      try {
        const d = JSON.parse(body);
        if (!d.image || !/^image\/(jpeg|png|webp)$/.test(d.mime || '')) return send(res, 400, { error: 'Нужно фото (JPEG/PNG/WebP)' });
        if (MOCK) return send(res, 200, { result: { 'вид_дефекта': 'ТЕСТОВЫЙ РЕЖИМ (MOCK)', 'описание': 'Ответ-заглушка для проверки интерфейса.', 'степень_опасности': 'СРЕДНЯЯ', 'объяснение': 'Не использовать для сдачи проекта.', 'рекомендации': ['Заглушка'], 'нормы': [], 'нужен_инженер': 'планово', 'ограничения': '' }, norms: 0 });
        const query = [d.object, d.location, d.note].filter(Boolean).join(' ');
        const norms = pickNorms(query);
        const text = `ОБЪЕКТ: ${(d.object || 'не указан').slice(0, 200)}\nМЕСТО ДЕФЕКТА: ${(d.location || 'не указано').slice(0, 200)}\nОПИСАНИЕ ПОЛЬЗОВАТЕЛЯ: ${(d.note || 'нет').slice(0, 1000)}\nЯЗЫК ОТВЕТА: ${d.lang === 'kk' ? 'казахский' : 'русский'}\n\nНОРМЫ:\n${norms.length ? norms.join('\n\n') : '(база норм пуста)'}`;
        const raw = PROVIDER === 'anthropic' ? await callAnthropic(SYSTEM, text, d.mime, d.image) : await callGemini(SYSTEM, text, d.mime, d.image);
        send(res, 200, { result: parseJSON(raw), norms: norms.length });
      } catch (e) { console.error(e.message); send(res, 500, { error: e.message }); }
    });
    return;
  }

  // статические файлы: из папки public/, а если её нет (файлы лежат в корне) — только из разрешённого списка
  const PUB = path.join(__dirname, 'public');
  const hasPub = fs.existsSync(PUB);
  const ROOT_OK = ['index.html', 'sw.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'norms.md'];
  let p = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
  const rel = path.normalize(p).replace(/^(\.\.[\/\\])+/, '').replace(/^[\/\\]+/, '');
  const base = hasPub ? PUB : __dirname;
  const file = path.join(base, rel);
  if (!file.startsWith(base) || (!hasPub && !ROOT_OK.includes(rel))) { res.writeHead(404); return res.end('Not found'); }
  fs.readFile(file, (e, buf) => {
    if (e) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': p === '/sw.js' ? 'no-cache' : 'public, max-age=300' });
    res.end(buf);
  });
}).listen(PORT, () => console.log(`ДефектАссистент: http://localhost:${PORT}  (провайдер: ${PROVIDER}${MOCK ? ', MOCK' : ''})`));
