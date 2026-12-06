// Idea Council backend. Needs Node 18+. No npm install required.
// Works with whichever free-tier LLM API key is set — see SETUP.md.
// Run:  GROQ_API_KEY=your_key node server.js   (no key = mock mode)
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const estTok = ms => Math.ceil(ms.reduce((a, m) => a + (m.content || '').length, 0) / 4);
const parseModelIds = j => (Array.isArray(j) ? j : (j.data || [])).map(m => typeof m === 'string' ? m : m.id).filter(Boolean);

// ---------- Provider table (priority order: first key set wins) ----------
function prov(o) {
  return Object.assign({
    streamUsage: false, extraHeaders: {}, price: [0, 0],
    quirks: { maxConcurrency: 5, minIntervalMs: 0, maxInputTokens: null },
    modelsUrl: o.base + '/models',
    key() { for (const v of this.envVars) if (process.env[v]) return process.env[v]; return ''; },
    headers() { return { 'Content-Type': 'application/json', Authorization: 'Bearer ' + this.key(), ...this.extraHeaders }; },
    parseModels: parseModelIds,
    defaultModel: list => list[0] || ''
  }, o);
}
const PROVIDERS = [
  prov({ id: 'groq', label: 'Groq', base: 'https://api.groq.com/openai/v1', envVars: ['GROQ_API_KEY'],
    streamUsage: true, price: [0.15, 0.60],
    defaultModel: list => list.find(m => m === 'openai/gpt-oss-120b') || list[0] || 'openai/gpt-oss-120b',
    quirks: { maxConcurrency: 5, minIntervalMs: 0, maxInputTokens: null } }),
  prov({ id: 'gemini', label: 'Gemini', base: 'https://generativelanguage.googleapis.com/v1beta/openai/', envVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    streamUsage: true, price: [0.30, 2.50],
    defaultModel: list => list.find(m => m.includes('flash')) || list[0] || 'gemini-2.5-flash',
    quirks: { maxConcurrency: 5, minIntervalMs: 0, maxInputTokens: null } }),
  prov({ id: 'openrouter', label: 'OpenRouter', base: 'https://openrouter.ai/api/v1', envVars: ['OPENROUTER_API_KEY'],
    streamUsage: true, price: [0, 0],
    extraHeaders: { 'HTTP-Referer': 'http://localhost:3000', 'X-Title': 'Idea Council' },
    parseModels: j => { const ids = parseModelIds(j).filter(id => id.endsWith(':free')); if (!ids.includes('openrouter/free')) ids.unshift('openrouter/free'); return ids; },
    defaultModel: () => 'openrouter/free',
    quirks: { maxConcurrency: 3, minIntervalMs: 0, maxInputTokens: null } }),
  prov({ id: 'mistral', label: 'Mistral', base: 'https://api.mistral.ai/v1', envVars: ['MISTRAL_API_KEY'],
    price: [0.10, 0.30],
    defaultModel: list => list.find(m => m === 'mistral-small-latest') || list[0] || 'mistral-small-latest',
    quirks: { maxConcurrency: 1, minIntervalMs: 1100, maxInputTokens: null } }),
  prov({ id: 'github', label: 'GitHub Models', base: 'https://models.github.ai/inference', envVars: ['GITHUB_TOKEN'],
    modelsUrl: 'https://models.github.ai/catalog/models', price: [0, 0],
    defaultModel: list => list.find(m => m === 'openai/gpt-4o-mini') || list[0] || 'openai/gpt-4o-mini',
    quirks: { maxConcurrency: 2, minIntervalMs: 0, maxInputTokens: 8000 } }),
  prov({ id: 'cerebras', label: 'Cerebras', base: 'https://api.cerebras.ai/v1', envVars: ['CEREBRAS_API_KEY'],
    streamUsage: true, price: [0.35, 0.75],
    defaultModel: list => list.find(m => m === 'gpt-oss-120b') || list[0] || 'gpt-oss-120b',
    quirks: { maxConcurrency: 5, minIntervalMs: 0, maxInputTokens: 60000 } })
];

// ---------- Provider selection ----------
let ACTIVE = null, MOCK = process.env.MOCK === '1';
if (!MOCK) {
  const forced = (process.env.PROVIDER || '').toLowerCase();
  if (forced) {
    const p = PROVIDERS.find(p => p.id === forced);
    if (p && p.key()) ACTIVE = p;
    else console.warn(`[warn] PROVIDER=${forced} forced but ${p ? 'no key is set for it' : 'it is not a known provider'} — falling back to MOCK mode (not silently using another provider).`);
  } else {
    ACTIVE = PROVIDERS.find(p => p.key()) || null;
  }
  if (!ACTIVE) MOCK = true;
}
let MODEL = ACTIVE ? (process.env[ACTIVE.id.toUpperCase() + '_MODEL'] || '') : '';

// ---------- Request gate: per-provider concurrency + min interval ----------
class Gate {
  constructor(max, minMs) { this.max = max; this.min = minMs; this.active = 0; this.last = 0; this.q = []; this.timer = null; }
  run(fn) { return new Promise((resolve, reject) => { this.q.push({ fn, resolve, reject }); this.pump(); }); }
  pump() {
    while (this.q.length && this.active < this.max) {
      const wait = this.last + this.min - Date.now();
      if (wait > 0) { if (!this.timer) this.timer = setTimeout(() => { this.timer = null; this.pump(); }, wait); return; }
      const job = this.q.shift(); this.active++; this.last = Date.now();
      job.fn().then(job.resolve, job.reject).finally(() => { this.active--; this.pump(); });
    }
  }
}
const gate = new Gate(ACTIVE ? ACTIVE.quirks.maxConcurrency : Infinity, ACTIVE ? ACTIVE.quirks.minIntervalMs : 0);

// ---------- Response cache (re-running the same idea is free) ----------
const cache = new Map();

// ---------- Personas / tones (unchanged) ----------
const P = {
  investor: 'a skeptical seed investor who cares about market size, moat and money',
  hater: 'a brutal hater who hunts for every reason this fails',
  customer: 'a busy target customer deciding if they would really pay',
  engineer: 'a senior engineer judging feasibility, hidden complexity and build time',
  marketer: 'a growth marketer judging positioning, distribution and shareability'
};
const TONE = ['gentle but honest', 'honest and direct', 'savage, zero mercy'];

async function models() {
  const r = await fetch(ACTIVE.modelsUrl, { headers: ACTIVE.headers() });
  if (!r.ok) throw new Error('Models request failed: ' + r.status);
  return ACTIVE.parseModels(await r.json());
}

async function mock(m, onDelta) {
  const s = m[0].content, n = () => 3 + Math.floor(Math.random() * 6);
  const t = s.includes('JUDGE')
    ? `VERDICT: Fix first\nSCORE: ${n() * 10}\nPITCH: The subscription box that keeps your houseplants alive without you thinking about it.\nRISKS:\n- Mock risk: unclear who pays first\n- Mock risk: easy for incumbents to copy\n- Mock risk: slow distribution\nSTRENGTHS:\n- Mock strength: sharp pain point\n- Mock strength: cheap to prototype\n- Mock strength: clear demo\nTOP FIXES:\n- Mock fix: narrow the box to one plant type, e.g. succulents, so shipping and care guides stay simple\n- Mock fix: add a 30-day plant-health guarantee — replace any plant that dies in the first month\n- Mock fix: pre-sell a founding-member box to prove people will pay before stocking inventory\nPREMORTEM: It is 12 months later and this failed because subscribers churned once the novelty wore off, and shipping live plants cost more than the box price.\n7-DAY PLAN:\nDay 1: Interview 5 plant owners about their last dead plant and what they paid for it.\nDay 2: Sketch the box contents and price three supplier options for plants and packaging.\nDay 3: Build a one-page landing page with the pitch and a pre-order button.\nDay 4: Post the landing page in two plant communities and one local marketplace group.\nDay 5: Hand-assemble 5 prototype boxes and deliver them to the first pre-orders yourself.\nDay 6: Collect unboxing feedback and photograph the boxes for social proof.\nDay 7: Review conversion and feedback; decide whether to narrow to one plant type and open a second batch.`
    : s.includes('REBUTTAL')
    ? `SCORE: ${n() + 1}\nREBUTTAL: Mock rebuttal. The others are partly right, but the core pain is real if you narrow the audience.`
    : `SCORE: ${n()}\nROAST: Mock roast. This is canned text so you can test the UI without an API key. Real critiques appear once a provider API key is set (see SETUP.md).\nFIX: Narrow it to one painful use case first.`;
  for (const w of t.split(/(?<=\s)/)) { onDelta(w); await sleep(18); }
  return { text: t, tokens: Math.ceil(t.length / 4), promptTokens: estTok(m) };
}

// Trim the longest message from the middle until the prompt fits the provider's input cap.
function guard(messages, cap) {
  if (!cap) return messages;
  const msgs = messages.map(m => ({ ...m }));
  while (estTok(msgs) > cap) {
    let li = -1, ll = 0;
    msgs.forEach((m, i) => { if (m.content.length > ll) { ll = m.content.length; li = i; } });
    if (li < 0 || ll < 400) break;
    const cut = Math.min((estTok(msgs) - cap) * 4 + 100, ll - 200);
    if (cut <= 0) break;
    const c = msgs[li].content, mid = Math.floor(c.length / 2), half = Math.floor(cut / 2);
    msgs[li].content = c.slice(0, mid - half) + '\n[…trimmed to fit context…]\n' + c.slice(mid + half);
  }
  return msgs;
}

async function live(messages, onDelta, max) {
  const msgs = guard(messages, ACTIVE.quirks.maxInputTokens);
  const promptTokens = estTok(msgs);
  let useSU = ACTIVE.streamUsage;
  for (let i = 0; ; i++) {
    const attempt = await gate.run(async () => {
      const r = await fetch(ACTIVE.base + '/chat/completions', {
        method: 'POST', headers: ACTIVE.headers(),
        body: JSON.stringify({ model: MODEL, messages: msgs, stream: true, max_tokens: max, temperature: 0.8, ...(useSU ? { stream_options: { include_usage: true } } : {}) })
      });
      if (r.status === 429) return { retry: true, wait: (+r.headers.get('retry-after') * 1000) || 600 * 2 ** i };
      if (r.status === 400 && useSU) { const b = await r.text(); if (b.includes('stream_options')) return { noSU: true }; throw new Error(ACTIVE.label + ' 400: ' + b.slice(0, 200)); }
      if (!r.ok) throw new Error(ACTIVE.label + ' ' + r.status + ': ' + (await r.text()).slice(0, 200));
      let text = '', tokens = 0, buf = '';
      const dec = new TextDecoder();
      for await (const ch of r.body) {
        buf += dec.decode(ch, { stream: true });
        const lines = buf.split('\n'); buf = lines.pop();
        for (const l of lines) {
          if (!l.startsWith('data: ') || l.includes('[DONE]')) continue;
          try {
            const j = JSON.parse(l.slice(6)), d = j.choices?.[0]?.delta?.content;
            if (d) { text += d; onDelta(d); }
            if (j.usage) tokens = j.usage.completion_tokens || j.usage.total_tokens || tokens;
          } catch {}
        }
      }
      return { text, tokens: tokens || Math.ceil(text.length / 4) };
    });
    if (attempt.retry) { if (i < 4) { await sleep(attempt.wait); continue; } throw new Error(ACTIVE.label + ' 429: rate limited (retries exhausted)'); }
    if (attempt.noSU) { useSU = false; continue; }
    return { ...attempt, promptTokens };
  }
}

async function llm(messages, onDelta, max, tag) {
  const ck = ACTIVE && tag ? crypto.createHash('sha256').update(JSON.stringify([ACTIVE.id, MODEL, tag.stage, tag.id, tag.idea, tag.tone])).digest('hex') : null;
  if (ck && cache.has(ck)) {
    const c = cache.get(ck);
    for (const w of c.text.split(/(?<=\s)/)) { onDelta(w); await sleep(10); }
    return { text: c.text, tokens: c.tokens, promptTokens: c.promptTokens, cached: true };
  }
  const result = MOCK ? await mock(messages, onDelta) : await live(messages, onDelta, max);
  if (ck) cache.set(ck, { text: result.text, tokens: result.tokens, promptTokens: result.promptTokens });
  return result;
}

async function council(res, { idea, tone = 1, mode = 'parallel', model }) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const send = (e, d) => res.write(`event: ${e}\ndata: ${JSON.stringify(d)}\n\n`);
  const ids = Object.keys(P), out = {}, tn = TONE[tone] || TONE[1];
  let totPrompt = 0, totComp = 0;
  try {
    if (!MOCK) {
      if (model && model !== 'mock' && model !== 'default') MODEL = model;
      if (!MODEL) { let list = []; try { list = await models(); } catch {} MODEL = ACTIVE.defaultModel(list); }
    }
    const stage = async (name, mk, max) => {
      send('stage', { stage: name, state: 'start' });
      const one = async id => {
        const t = Date.now();
        const r = await llm(mk(id), d => send('delta', { stage: name, id, d }), max, { stage: name, id, idea, tone });
        out[name + id] = r.text;
        totPrompt += r.promptTokens || 0; totComp += r.tokens || 0;
        send('done', { stage: name, id, ms: Date.now() - t, tokens: r.tokens, ...(r.cached ? { cached: true } : {}) });
      };
      if (mode === 'parallel') await Promise.all(ids.map(one)); else for (const id of ids) await one(id);
      send('stage', { stage: name, state: 'end' });
    };
    await stage('r1', id => [
      { role: 'system', content: `You are ${P[id]}. Tone: ${tn}. Review the startup idea. Reply in EXACTLY this format, nothing else:\nSCORE: <0-10>\nROAST: <max 60 words>\nFIX: <one sentence>` },
      { role: 'user', content: idea }], 220);
    await stage('r2', id => [
      { role: 'system', content: `You are ${P[id]}. Tone: ${tn}. This is the REBUTTAL round: you read the other critics. Reply in EXACTLY this format, nothing else:\nSCORE: <0-10, revised>\nREBUTTAL: <max 40 words, argue with or build on the others>` },
      { role: 'user', content: `Idea: ${idea}\n\nOther critics:\n` + ids.filter(x => x !== id).map(x => `${x}: ${out['r1' + x]}`).join('\n') }], 160);
    send('stage', { stage: 'judge', state: 'start' });
    const t = Date.now();
    const all = ids.map(x => `${x}:\n${out['r1' + x]}\n${out['r2' + x]}`).join('\n\n');
    const r = await llm([
      { role: 'system', content: `You are the JUDGE of an idea council. Be direct. Reply in EXACTLY this format, nothing else:\nVERDICT: <Build it|Fix first|Drop it>\nSCORE: <0-100>\nPITCH: <one sharpened one-line pitch for the idea>\nRISKS:\n- <3 bullets>\nSTRENGTHS:\n- <3 bullets>\nTOP FIXES:\n- <fix 1>\n- <fix 2>\n- <fix 3>\nPREMORTEM: <one or two sentences: "It is 12 months later and this failed because…">\n7-DAY PLAN:\nDay 1: <action>\nDay 2: <action>\nDay 3: <action>\nDay 4: <action>\nDay 5: <action>\nDay 6: <action>\nDay 7: <action>` },
      { role: 'user', content: `Idea: ${idea}\n\n${all}` }], d => send('delta', { stage: 'judge', id: 'j', d }), 800, { stage: 'judge', id: 'j', idea, tone });
    totPrompt += r.promptTokens || 0; totComp += r.tokens || 0;
    send('done', { stage: 'judge', id: 'j', ms: Date.now() - t, tokens: r.tokens, ...(r.cached ? { cached: true } : {}) });
    send('stage', { stage: 'judge', state: 'end' });
    const totalTokens = totPrompt + totComp;
    const [pin, pout] = ACTIVE ? ACTIVE.price : [0, 0];
    const paidRateUSD = +(((totPrompt / 1e6) * pin + (totComp / 1e6) * pout)).toFixed(6);
    send('end', { provider: ACTIVE ? ACTIVE.id : 'mock', model: MOCK ? 'mock' : MODEL, totalTokens, estCostUSD: 0, paidRateUSD });
  } catch (e) { send('error', { message: e.message }); }
  res.end();
}

http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/api/info') {
    let list = [];
    if (!MOCK) try { list = await models(); } catch {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      mock: MOCK,
      provider: ACTIVE ? ACTIVE.id : 'mock',
      providerLabel: ACTIVE ? ACTIVE.label : 'Mock',
      models: list,
      model: MODEL || (list.length ? ACTIVE.defaultModel(list) : ''),
      providers: PROVIDERS.map(p => ({ id: p.id, label: p.label, hasKey: !!p.key() }))
    }));
  }
  if (req.method === 'POST' && req.url === '/api/council') {
    let b = ''; for await (const c of req) b += c;
    return council(res, JSON.parse(b || '{}'));
  }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
}).listen(PORT, () => console.log(`Idea Council on http://localhost:${PORT} — ${MOCK ? 'MOCK mode (no API key set, see SETUP.md)' : 'provider: ' + ACTIVE.label + (MODEL ? ', model: ' + MODEL : '')}`));
