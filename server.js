// ДефектАссистент — сервер без внешних зависимостей (Node 18+).
// Раздаёт приложение и принимает фото/PDF на /api/analyze. API-ключ хранится только здесь.
const http = require('http');
const fs = require('fs');
const path = require('path');

try {
  fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/).forEach(l => {
    const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !l.trim().startsWith('#') && !(m[1] in process.env)) process.env[m[1]] = m[2];
  });
} catch (_) {}

const PORT = process.env.PORT || 3000;
const PROVIDER = (process.env.AI_PROVIDER || 'gemini').toLowerCase();
const ACCESS_CODE = process.env.ACCESS_CODE || '';
const LIMIT = parseInt(process.env.RATE_LIMIT_PER_HOUR || '40', 10);
const MOCK = process.env.MOCK || ''; // 1 = ответ-заглушка, reject = заглушка-отказ (только для проверки интерфейса)
const THINK = process.env.GEMINI_THINKING === undefined ? 'low' : process.env.GEMINI_THINKING; // '' = выключить параметр

const DOC='Правила технического обследования надежности и устойчивости зданий и сооружений (приказ МПС РК от 29.05.2026 № 263)';
const DEFAULT_NORMS=[["п. 3 пп. 1","обследование на объектах всех уровней ответственности проводится при обнаружении дефектов и повреждений в несущих элементах и соединениях, представляющих опасность разрушения, а также при несоответствии качества примененных материалов, изделий и конструкций."],["п. 3 пп. 2","обследование проводится после пожаров и чрезвычайных ситуаций."],["п. 3 пп. 3","обследование проводится при выдаче актов об устранении нарушений по итогам государственного архитектурно-строительного контроля и надзора."],["п. 3 пп. 5 и 8","обследование проводится по истечении нормативных сроков эксплуатации здания и при наступлении установленных сроков технического осмотра (регулярно)."],["п. 3 пп. 4, 9, 10","обследование проводится при изменении конструктивной схемы, при консервации или приостановке незавершенного строительства более шести месяцев, а также при реконструкции, капитальном ремонте и изменении целевого назначения объекта."],["п. 4","обследование осуществляет заказчик с привлечением аккредитованных организаций или физических лиц, имеющих сертификат специалиста на право проведения таких работ, на основании договора."],["п. 6","на объектах первого и второго уровней ответственности обследование проводят аккредитованные организации с установленным составом специалистов; на объектах третьего уровня ответственности специалисты-физические лица с сертификатом могут проводить его индивидуально."],["п. 7 пп. 2","специалист проводит визуальный осмотр с фотофиксацией дефектов."],["п. 7 пп. 5 и 7","проводится детальное инструментальное обследование несущих и ограждающих конструкций, включая основания и фундаменты, а также инженерно-геодезическая съемка объекта для выявления отклонений от нормативных требований."],["п. 7 пп. 11-14","по результатам обследования выполняется инженерный анализ с определением категории работоспособности конструкций, составляется заключение и разрабатываются рекомендации по усилению (восстановлению) конструкций."],["п. 10","срок экспертных работ определяется договором и для технически несложных объектов не превышает тридцати календарных дней."],["п. 13","заключение по обследованию содержит описание выявленных дефектов и нарушений, инженерный анализ, вывод, рекомендации и приложения, в том числе фотоматериалы."]].map(x=>DOC+', '+x[0]+': '+x[1]);
let loadNorms = function () {
  try {
    const np = fs.existsSync(path.join(__dirname, 'knowledge', 'norms.md')) ? path.join(__dirname, 'knowledge', 'norms.md') : path.join(__dirname, 'norms.md');
    return fs.readFileSync(np, 'utf8')
      .split(/\r?\n/).filter(l => !l.trim().startsWith('//')).join('\n')
      .split(/\n\s*\n/).map(s => s.trim()).filter(Boolean);
  } catch (_) { return []; }
};
const _ln = loadNorms; loadNorms = () => { const a = _ln(); return a.length ? a : DEFAULT_NORMS; };
const tokens = s => (s.toLowerCase().match(/[a-zа-яәіңғүұқөһ0-9]{4,}/g) || []).map(w => w.slice(0, 6));
function pickNorms(query) {
  const all = loadNorms();
  if (all.join('\n\n').length < 12000) return all;
  const q = new Set(tokens(query));
  return all.map(c => ({ c, s: tokens(c).filter(t => q.has(t)).length }))
    .sort((a, b) => b.s - a.s).slice(0, 8).filter(x => x.s > 0).map(x => x.c);
}

const SYSTEM = `Ты — ИИ-помощник технадзора «ДефектАссистент». Ты анализируешь фото повреждений зданий (стены, перекрытия, фундаменты, кровля) и готовишь предварительный акт осмотра. Ты не заменяешь инженера.
ШАГ 0 — ПРОВЕРКА ФОТО. Сначала определи, есть ли на снимке (или в PDF) реальный дефект или повреждение здания или строительной конструкции (трещина, отслоение, протечка, плесень от влаги, коррозия, деформация, разрушение). Если нет — это селфи, люди, еда, животные, природа, предметы, скриншот, документ без снимков дефектов, чистая неповреждённая стена, либо изображение слишком тёмное, размытое или далёкое для оценки — верни ТОЛЬКО {"пригодно":false,"причина":"что именно на фото и почему оно не подходит, 1–2 предложения; если фото просто плохого качества — что переснять"} и больше ничего не заполняй. Не пытайся выдумывать дефект там, где его не видно.
ЗАДАЧА (только если пригодно): 1) Определи вид дефекта (трещина, отслоение штукатурки, протечка, коррозия арматуры, деформация, иное). 2) Опиши расположение, характер (вертикальная/горизонтальная/диагональная/паутинообразная), ориентировочное раскрытие, признаки развития. 3) Оцени предварительную степень опасности: НИЗКАЯ, СРЕДНЯЯ или ВЫСОКАЯ, и объясни простым языком. 4) Дай рекомендации: что проверить, нужен ли инженер (срочно/планово/нет), как наблюдать за дефектом (маяки, фотофиксация, интервалы). 5) Ссылайся на нормы ТОЛЬКО из раздела НОРМЫ (документ и пункт). Если подходящего фрагмента нет — массив "нормы" пустой. Никогда не придумывай номера документов и пунктов.
ПРАВИЛА: не давай окончательных заключений о несущей способности. При признаках высокой опасности (сквозные или быстро растущие трещины, прогиб перекрытий, трещины в несущих элементах) рекомендуй срочный вызов инженера. Пиши просто, без жаргона, на языке, указанном пользователем. Будь краток: описание и объяснение — по 2–4 предложения, рекомендаций не больше 5.
ФОРМАТ: верни ТОЛЬКО JSON без markdown. Если фото подходит: {"пригодно":true,"вид_дефекта":"","описание":"","степень_опасности":"НИЗКАЯ|СРЕДНЯЯ|ВЫСОКАЯ","объяснение":"","рекомендации":[""],"нормы":[{"документ":"","пункт":""}],"нужен_инженер":"срочно|планово|нет","ограничения":""}. Если не подходит: {"пригодно":false,"причина":""}.`;

const sleep = ms => new Promise(r => setTimeout(r, ms));
class ApiErr extends Error { constructor(m, status) { super(m); this.status = status; } }

async function geminiCall(sys, text, mime, b64, withThink) {
  const key = process.env.GEMINI_API_KEY; if (!key) throw new ApiErr('Не задан GEMINI_API_KEY', 500);
  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const gen = { temperature: 0.2, responseMimeType: 'application/json', maxOutputTokens: 4096 };
  if (withThink && THINK) gen.thinkingConfig = { thinkingLevel: THINK };
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, signal: AbortSignal.timeout(60000),
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: sys }] },
      contents: [{ role: 'user', parts: [{ inline_data: { mime_type: mime, data: b64 } }, { text }] }],
      generationConfig: gen
    })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiErr('Gemini: ' + (j.error && j.error.message || r.status), r.status);
  const p = j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts;
  if (!p) throw new ApiErr('Gemini вернул пустой ответ (возможно, сработал фильтр безопасности)', 502);
  return p.map(x => x.text || '').join('');
}
async function callGemini(sys, text, mime, b64) {
  try { return await geminiCall(sys, text, mime, b64, true); }
  catch (e) { if (e.status === 400 && /think/i.test(e.message)) return geminiCall(sys, text, mime, b64, false); throw e; }
}
async function callAnthropic(sys, text, mime, b64) {
  const key = process.env.ANTHROPIC_API_KEY; if (!key) throw new ApiErr('Не задан ANTHROPIC_API_KEY', 500);
  const block = mime === 'application/pdf'
    ? { type: 'document', source: { type: 'base64', media_type: mime, data: b64 } }
    : { type: 'image', source: { type: 'base64', media_type: mime, data: b64 } };
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', signal: AbortSignal.timeout(60000),
    headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5', max_tokens: 1800, system: sys,
      messages: [{ role: 'user', content: [block, { type: 'text', text }] }] })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiErr('Anthropic: ' + (j.error && j.error.message || r.status), r.status);
  return (j.content || []).map(x => x.text || '').join('');
}
// до 3 попыток при перегрузке модели / сетевых сбоях
async function callAI(text, mime, b64) {
  let last;
  for (let i = 0; i < 3; i++) {
    try { return await (PROVIDER === 'anthropic' ? callAnthropic : callGemini)(SYSTEM, text, mime, b64); }
    catch (e) {
      last = e;
      console.error("GEMINI ERROR попытка", i + 1, ":", e.status, e.message);
      const retry = !e.status || [429, 500, 502, 503, 504].includes(e.status) || e.name === 'TimeoutError' || e.name === 'AbortError';
      if (!retry || i === 2) break;
      await sleep(1500 * (i + 1));
    }
  }
  if (last && (last.name === 'TimeoutError' || last.name === 'AbortError')) throw new ApiErr('ИИ отвечает слишком долго. Попробуйте ещё раз.', 504);
  if (last && [429, 503].includes(last.status)) throw new ApiErr('ИИ сейчас перегружен. Подождите минуту и повторите.', 503);
  throw last;
}
function parseJSON(t) {
  t = t.replace(/```json|```/g, '').trim();
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  return JSON.parse(a >= 0 ? t.slice(a, b + 1) : t);
}
// Проверка ответа: 'ok' | 'reject' | 'bad'
function check(r) {
  if (!r || typeof r !== 'object') return { s: 'bad' };
  if (r['пригодно'] === false) return { s: 'reject', reason: String(r['причина'] || 'На фото не видно дефекта здания.') };
  const deg = String(r['степень_опасности'] || '').toUpperCase();
  const norm = deg.startsWith('НИЗ') ? 'НИЗКАЯ' : deg.startsWith('СРЕД') ? 'СРЕДНЯЯ' : deg.startsWith('ВЫС') ? 'ВЫСОКАЯ' : '';
  if (deg.startsWith('НЕДОСТ')) return { s: 'reject', reason: String(r['объяснение'] || r['ограничения'] || 'Фото слишком нечёткое для оценки. Переснимите дефект крупнее, при хорошем освещении.') };
  if (!norm || !String(r['вид_дефекта'] || '').trim() || !String(r['описание'] || '').trim()) return { s: 'bad' };
  r['степень_опасности'] = norm; r['рекомендации'] = Array.isArray(r['рекомендации']) ? r['рекомендации'] : []; r['нормы'] = Array.isArray(r['нормы']) ? r['нормы'] : [];
  return { s: 'ok' };
}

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

  if (url.pathname === '/api/health') return send(res, 200, { ok: true, provider: PROVIDER, needCode: !!ACCESS_CODE, mock: !!MOCK });

  if (url.pathname === '/api/analyze' && req.method === 'POST') {
    if (ACCESS_CODE && req.headers['x-access-code'] !== ACCESS_CODE) return send(res, 401, { error: 'Неверный код доступа' });
    if (limited(ip)) return send(res, 429, { error: 'Слишком много запросов. Попробуйте позже.' });
    let body = ''; let size = 0; let dead = false;
    req.on('data', c => { size += c.length; if (size > 9e6) { dead = true; req.destroy(); } else body += c; });
    req.on('end', async () => {
      if (dead) return;
      try {
        const d = JSON.parse(body);
        if (!d.image || !/^(image\/(jpeg|png|webp)|application\/pdf)$/.test(d.mime || '')) return send(res, 400, { error: 'Нужно фото (JPEG, PNG, WebP) или PDF' });
        if (MOCK === 'reject') return send(res, 422, { error: 'ТЕСТ: на фото человек, а не дефект здания.', code: 'not_defect' });
        if (MOCK) return send(res, 200, { result: { 'вид_дефекта': 'ТЕСТОВЫЙ РЕЖИМ (MOCK)', 'описание': 'Ответ-заглушка для проверки интерфейса.', 'степень_опасности': 'СРЕДНЯЯ', 'объяснение': 'Не использовать для сдачи проекта.', 'рекомендации': ['Заглушка'], 'нормы': [], 'нужен_инженер': 'планово', 'ограничения': '' }, norms: 0 });
        const query = [d.object, d.location, d.note].filter(Boolean).join(' ');
        const norms = pickNorms(query);
        const text = `ФАЙЛ: ${d.mime === 'application/pdf' ? 'PDF-документ' : 'фотография'}\nОБЪЕКТ: ${(d.object || 'не указан').slice(0, 200)}\nМЕСТО ДЕФЕКТА: ${(d.location || 'не указано').slice(0, 200)}\nОПИСАНИЕ ПОЛЬЗОВАТЕЛЯ: ${(d.note || 'нет').slice(0, 1000)}\nЯЗЫК ОТВЕТА: ${d.lang === 'kk' ? 'казахский' : 'русский'}\n\nНОРМЫ:\n${norms.length ? norms.join('\n\n') : '(база норм пуста)'}`;
        let c = { s: 'bad' };
        for (let i = 0; i < 2 && c.s === 'bad'; i++) {   // одна повторная попытка, если ответ сломан
          let r; try { r = parseJSON(await callAI(text, d.mime, d.image)); } catch (e) { if (e instanceof ApiErr) throw e; r = null; }
          c = check(r); if (c.s === 'ok') c.r = r;
        }
        if (c.s === 'reject') return send(res, 422, { error: c.reason, code: 'not_defect' });
        if (c.s !== 'ok') return send(res, 502, { error: 'ИИ не смог разобрать снимок. Попробуйте ещё раз или загрузите другое фото.' });
        send(res, 200, { result: c.r, norms: norms.length });
      } catch (e) { console.error(e.message); send(res, e.status && e.status >= 400 && e.status < 600 ? (e.status === 400 ? 500 : e.status) : 500, { error: e.message }); }
    });
    return;
  }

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
}).listen(PORT, () => console.log(`ДефектАссистент: http://localhost:${PORT}  (провайдер: ${PROVIDER}${MOCK ? ', MOCK=' + MOCK : ''})`));
