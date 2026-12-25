// Multi-provider AI layer. Same call shape as the Gemini SDK: ai.models.generateContent({contents, config, section})
//
// Two things live here:
//  1) A registry of free AI providers (Gemini, Groq, Cerebras, Mistral, HuggingFace, OpenRouter,
//     GitHub Models, SambaNova, NVIDIA NIM, GLM/Zhipu, Qwen/DashScope, Pollinations) with the free-tier
//     limits each one allows, tracked per key, so one provider running dry never takes the app down.
//  2) A section -> provider plan: every app section (summary, quiz, flashcards, mindmap, chat, explain,
//     speakers, ocr) starts from its own provider and only falls back to the shared chain when that
//     provider is rate-limited or down. That spreads students' requests across the free tiers instead
//     of hammering Gemini first for everything.
import crypto from 'crypto';

type Msg = { role: 'system' | 'user' | 'assistant'; content: string };

export type AiSection =
  | 'summary' | 'quiz' | 'flashcards' | 'mindmap' | 'chat'
  | 'explain' | 'speakers' | 'ocr' | 'transcribe' | 'default';

export const geminiKeys = (): string[] =>
  [process.env.GEMINI_API_KEY, ...(process.env.GEMINI_API_KEYS || '').split(',')]
    .map((k) => (k || '').trim())
    .filter((k) => k && k !== 'MY_GEMINI_API_KEY');

const cache = new Map<string, { t: number; text: string }>();
const CACHE_MS = 30 * 60 * 1000;

function partsToText(parts: any[]): string {
  return parts.map((p) => (typeof p === 'string' ? p : p?.text || '')).filter(Boolean).join('\n\n');
}

function normalize(contents: any): { msgs: Msg[]; hasAudio: boolean } {
  const msgs: Msg[] = [];
  let hasAudio = false;
  if (typeof contents === 'string') return { msgs: [{ role: 'user', content: contents }], hasAudio };
  const list = Array.isArray(contents) ? contents : contents?.parts ? [{ role: 'user', parts: contents.parts }] : [];
  for (const c of list) {
    const parts = c.parts || [];
    if (parts.some((p: any) => p?.inlineData)) hasAudio = true;
    msgs.push({ role: c.role === 'model' ? 'assistant' : 'user', content: partsToText(parts) });
  }
  return { msgs, hasAudio };
}

async function timed(url: string, init: any, ms: number) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctl.signal });
  } finally {
    clearTimeout(t);
  }
}

// ---------------------------------------------------------------------------
// Provider registry
// ---------------------------------------------------------------------------
type ProviderDef = {
  id: string;
  label: string;
  // Env variables that may hold one or more comma-separated keys.
  envKeys: string[];
  models: string[];
  // Free-tier budget per key. `rpm` is a soft ceiling we enforce ourselves, `rpd` the daily one.
  rpm: number;
  rpd: number;
  keyless?: boolean;
  audio?: boolean; // can take inline audio
  note?: string;
};

const num = (v: string | undefined, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
};

export const PROVIDERS: ProviderDef[] = [
  { id: 'gemini', label: 'Google Gemini', envKeys: ['GEMINI_API_KEY', 'GEMINI_API_KEYS'], models: ['gemini-2.5-flash', 'gemini-2.5-flash-lite'], rpm: num(process.env.GEMINI_RPM, 10), rpd: num(process.env.GEMINI_RPD, 900), audio: true },
  { id: 'groq', label: 'Groq', envKeys: ['GROQ_API_KEY'], models: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'], rpm: num(process.env.GROQ_RPM, 25), rpd: num(process.env.GROQ_RPD, 1000) },
  { id: 'cerebras', label: 'Cerebras', envKeys: ['CEREBRAS_API_KEY'], models: ['llama-3.3-70b', 'llama3.1-8b'], rpm: num(process.env.CEREBRAS_RPM, 25), rpd: num(process.env.CEREBRAS_RPD, 900) },
  { id: 'mistral', label: 'Mistral', envKeys: ['MISTRAL_API_KEY'], models: ['mistral-small-latest', 'open-mistral-nemo'], rpm: num(process.env.MISTRAL_RPM, 30), rpd: num(process.env.MISTRAL_RPD, 500) },
  { id: 'huggingface', label: 'HuggingFace', envKeys: ['HF_API_KEY'], models: ['meta-llama/Llama-3.3-70B-Instruct', 'Qwen/Qwen2.5-72B-Instruct'], rpm: num(process.env.HF_RPM, 10), rpd: num(process.env.HF_RPD, 200) },
  { id: 'openrouter', label: 'OpenRouter', envKeys: ['OPENROUTER_API_KEY'], models: ['meta-llama/llama-3.3-70b-instruct:free', 'google/gemma-3-27b-it:free', 'mistralai/mistral-small-3.2-24b-instruct:free', 'deepseek/deepseek-chat-v3-0324:free'], rpm: num(process.env.OPENROUTER_RPM, 15), rpd: num(process.env.OPENROUTER_RPD, 50) },
  { id: 'github', label: 'GitHub Models', envKeys: ['GITHUB_TOKEN', 'GH_MODELS_TOKEN'], models: ['openai/gpt-4o-mini', 'meta/Llama-3.3-70B-Instruct'], rpm: num(process.env.GITHUB_RPM, 10), rpd: num(process.env.GITHUB_RPD, 150), note: 'free with a GitHub account token' },
  { id: 'sambanova', label: 'SambaNova', envKeys: ['SAMBANOVA_API_KEY'], models: ['Meta-Llama-3.3-70B-Instruct', 'Meta-Llama-3.1-8B-Instruct'], rpm: num(process.env.SAMBANOVA_RPM, 20), rpd: num(process.env.SAMBANOVA_RPD, 200) },
  { id: 'nvidia', label: 'NVIDIA NIM', envKeys: ['NVIDIA_API_KEY'], models: ['meta/llama-3.3-70b-instruct', 'meta/llama-3.1-8b-instruct'], rpm: num(process.env.NVIDIA_RPM, 30), rpd: num(process.env.NVIDIA_RPD, 200) },
  { id: 'glm', label: 'GLM (Zhipu)', envKeys: ['GLM_API_KEY', 'ZHIPU_API_KEY'], models: ['glm-4-flash', 'glm-4.5-flash'], rpm: num(process.env.GLM_RPM, 20), rpd: num(process.env.GLM_RPD, 300) },
  { id: 'qwen', label: 'Qwen (DashScope)', envKeys: ['QWEN_API_KEY', 'DASHSCOPE_API_KEY'], models: ['qwen-turbo', 'qwen-plus'], rpm: num(process.env.QWEN_RPM, 20), rpd: num(process.env.QWEN_RPD, 200) },
  { id: 'pollinations', label: 'Pollinations (keyless)', envKeys: [], models: ['openai'], rpm: num(process.env.POLLINATIONS_RPM, 1), rpd: num(process.env.POLLINATIONS_RPD, 200), keyless: true, note: 'no key, ~1 reply / 45s' },
];

const OPENAI_URLS: Record<string, string> = {
  groq: 'https://api.groq.com/openai/v1/chat/completions',
  cerebras: 'https://api.cerebras.ai/v1/chat/completions',
  mistral: 'https://api.mistral.ai/v1/chat/completions',
  huggingface: 'https://router.huggingface.co/v1/chat/completions',
  openrouter: 'https://openrouter.ai/api/v1/chat/completions',
  github: 'https://models.github.ai/inference/chat/completions',
  sambanova: 'https://api.sambanova.ai/v1/chat/completions',
  nvidia: 'https://integrate.api.nvidia.com/v1/chat/completions',
  glm: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
  qwen: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions',
};

export function providerKeys(p: ProviderDef): string[] {
  const out: string[] = [];
  for (const env of p.envKeys) {
    for (const k of (process.env[env] || '').split(',')) {
      const t = k.trim();
      if (t && t !== 'MY_GEMINI_API_KEY' && !out.includes(t)) out.push(t);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Per-key usage counters (in memory; reset on restart, which is fine for a free tier budget)
// ---------------------------------------------------------------------------
type Counter = { stamps: number[]; day: string; used: number };
const counters = new Map<string, Counter>();
const todayKey = () => new Date().toISOString().slice(0, 10);

function counter(pid: string, idx: number): Counter {
  const k = `${pid}#${idx}`;
  let c = counters.get(k);
  if (!c || c.day !== todayKey()) { c = { stamps: [], day: todayKey(), used: 0 }; counters.set(k, c); }
  return c;
}

/** Reserve one request against this provider key. Returns false when the key is out of budget. */
function take(p: ProviderDef, idx: number): boolean {
  const c = counter(p.id, idx);
  const now = Date.now();
  c.stamps = c.stamps.filter((t) => t > now - 60e3);
  if (c.stamps.length >= p.rpm) return false;
  if (c.used >= p.rpd) return false;
  c.stamps.push(now);
  c.used += 1;
  return true;
}

/** Give the reservation back when the provider failed for reasons other than its own limits. */
function refund(p: ProviderDef, idx: number) {
  const c = counter(p.id, idx);
  if (c.used > 0) c.used -= 1;
  c.stamps.pop();
}

// ---------------------------------------------------------------------------
// Section -> provider plan
// ---------------------------------------------------------------------------
const DEFAULT_PLAN: Record<string, string[]> = {
  summary: ['gemini', 'groq', 'cerebras'],
  quiz: ['groq', 'cerebras', 'gemini'],
  flashcards: ['cerebras', 'mistral', 'groq'],
  mindmap: ['mistral', 'glm', 'groq'],
  chat: ['gemini', 'groq', 'openrouter'],
  explain: ['groq', 'gemini', 'qwen'],
  speakers: ['groq', 'gemini', 'cerebras'],
  ocr: ['gemini', 'groq', 'mistral'],
  transcribe: ['gemini', 'groq'],
  default: ['gemini', 'groq', 'cerebras', 'mistral', 'openrouter'],
};

function envPlan(): Record<string, string[]> {
  const raw = process.env.SECTION_ROUTES;
  if (!raw) return {};
  try {
    const j = JSON.parse(raw);
    const out: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(j)) if (Array.isArray(v)) out[k] = (v as string[]).map(String);
    return out;
  } catch {
    console.warn('SECTION_ROUTES is not valid JSON, ignoring it');
    return {};
  }
}
const planOverrides = envPlan();

export function sectionPlan(section?: string): string[] {
  const sec = (section || 'default') as string;
  return planOverrides[sec] || DEFAULT_PLAN[sec] || DEFAULT_PLAN.default;
}

/** Full attempt order: the section's own providers first, then everything else that has a key. */
function attemptOrder(section?: string): ProviderDef[] {
  const preferred = sectionPlan(section);
  const byId = new Map(PROVIDERS.map((p) => [p.id, p]));
  const first = preferred.map((id) => byId.get(id)).filter((p): p is ProviderDef => !!p);
  const rest = PROVIDERS.filter((p) => !preferred.includes(p.id));
  return [...first, ...rest];
}

// ---------------------------------------------------------------------------
// Provider calls
// ---------------------------------------------------------------------------

// Google retires Gemini model names often: ask Google which flash models this key can use now, newest first.
let gmCache: { t: number; key: string; list: string[] } | null = null;
export async function geminiModels(key: string): Promise<string[]> {
  if (gmCache && gmCache.key === key && Date.now() - gmCache.t < 3600e3) return gmCache.list;
  let list: string[] = [];
  try {
    const r = await timed(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&key=${key}`, {}, 10000);
    if (r.ok) {
      const j: any = await r.json();
      const ver = (n: string) => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || '0');
      list = (j.models || [])
        .filter((m: any) => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map((m: any) => String(m.name || '').replace('models/', ''))
        .filter((n: string) => /^gemini-[\d.]+-flash/.test(n) && !/(image|tts|live|audio|embedding|exp|thinking|robotics|computer)/.test(n))
        .sort((a: string, b: string) => (ver(b) - ver(a)) || (/lite/.test(a) ? 1 : 0) - (/lite/.test(b) ? 1 : 0) || (/preview/.test(a) ? 1 : 0) - (/preview/.test(b) ? 1 : 0));
      list = list.slice(0, 4);
      console.log('gemini models:', list.join(','));
    }
  } catch (e: any) { console.warn('gemini model list failed', e?.message); }
  if (!list.length) list = ['gemini-2.5-flash', 'gemini-2.5-flash-lite'];
  gmCache = { t: Date.now(), key, list };
  return list;
}

async function viaGemini(req: any, key: string, model: string, ms = 40000): Promise<string> {
  const { contents, config = {} } = req;
  const list = typeof contents === 'string'
    ? [{ role: 'user', parts: [{ text: contents }] }]
    : Array.isArray(contents) ? contents : [{ role: 'user', parts: contents.parts }];
  const body: any = { contents: list, generationConfig: {} };
  if (config.systemInstruction) body.systemInstruction = { parts: [{ text: config.systemInstruction }] };
  if (config.responseMimeType) body.generationConfig.responseMimeType = config.responseMimeType;
  const r = await timed(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, ms);
  if (!r.ok) throw new Error(`gemini ${model} ${r.status}`);
  const j: any = await r.json();
  const text = j?.candidates?.[0]?.content?.parts?.map((p: any) => p.text || '').join('') || '';
  if (!text) throw new Error('gemini empty');
  return text;
}

async function viaOpenAI(url: string, key: string | null, model: string, msgs: Msg[], json: boolean, ms = 40000): Promise<string> {
  const body: any = { model, messages: msgs };
  if (json) body.response_format = { type: 'json_object' };
  const headers: any = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;
  let r = await timed(url, { method: 'POST', headers, body: JSON.stringify(body) }, ms);
  if (!r.ok && json && r.status === 400) {
    // json_object mode rejects prompts that ask for a JSON array: retry as plain text, the server extracts the JSON.
    delete body.response_format;
    r = await timed(url, { method: 'POST', headers, body: JSON.stringify(body) }, ms);
  }
  if (!r.ok) throw new Error(`${model} ${r.status}`);
  const j: any = await r.json();
  const text = j?.choices?.[0]?.message?.content || '';
  if (!text) throw new Error('empty');
  return text;
}

// Pollinations allows ~1 free reply / 45s / IP, so calls are queued one by one.
let pollQueue: Promise<any> = Promise.resolve();
function viaPollinations(msgs: Msg[], json: boolean): Promise<string> {
  const run = async () => {
    for (let i = 0; i < 3; i++) {
      try {
        return await viaOpenAI('https://text.pollinations.ai/openai', null, 'openai', msgs, json, 60000);
      } catch (e: any) {
        if (i === 2) throw e;
        await new Promise((r) => setTimeout(r, 46000));
      }
    }
    throw new Error('pollinations failed');
  };
  const p = pollQueue.then(run, run);
  pollQueue = p.catch(() => null);
  return p;
}

// Groq retires models often: ask Groq which chat models exist now and try the best ones first.
let groqCache: { t: number; list: string[] } | null = null;
async function groqModels(key: string): Promise<string[]> {
  if (groqCache && Date.now() - groqCache.t < 3600e3) return groqCache.list;
  const fallback = ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'];
  try {
    const r = await timed('https://api.groq.com/openai/v1/models', { headers: { Authorization: `Bearer ${key}` } }, 10000);
    if (!r.ok) throw new Error('models ' + r.status);
    const j: any = await r.json();
    const ids: string[] = (j.data || []).filter((m: any) => m.active !== false).map((m: any) => m.id as string)
      .filter((id: string) => !/whisper|tts|guard|distil|playai|orpheus|embed|safeguard|compound/i.test(id));
    const rank = (id: string) => {
      const order = [/llama-3\.3-70b/, /gpt-oss-120b/, /llama-4-maverick/, /qwen.*(32b|3)/, /llama-4-scout/, /gpt-oss-20b/, /llama-3\.1-8b/];
      const i = order.findIndex((re) => re.test(id)); return i < 0 ? 99 : i;
    };
    const list = ids.sort((a, b) => rank(a) - rank(b)).slice(0, 4);
    if (!list.length) throw new Error('no models');
    groqCache = { t: Date.now(), list };
    console.log('groq models:', list.join(','));
    return list;
  } catch (e: any) {
    console.warn('groq model list failed', e?.message);
    return fallback;
  }
}

let geminiDownUntil = 0;

// Ring buffer of the last provider errors, for /api/ai-providers and log lines.
const lastErrors: string[] = [];
function noteError(s: string) {
  lastErrors.push(s);
  if (lastErrors.length > 30) lastErrors.shift();
}

/** Try one provider (all its keys, a couple of its models). Returns '' when it produced nothing. */
async function tryProvider(p: ProviderDef, req: any, full: Msg[], json: boolean, hasAudio: boolean): Promise<string> {
  if (hasAudio && !p.audio) return '';
  if (p.id === 'gemini' && Date.now() < geminiDownUntil) return '';

  const keys = p.keyless ? [''] : providerKeys(p);
  if (!keys.length) return '';

  for (let i = 0; i < keys.length; i++) {
    if (!take(p, i)) continue;
    let ok = false;
    try {
      if (p.id === 'gemini') {
        const models = (await geminiModels(keys[i])).slice(0, 2);
        for (const model of models) {
          const text = await viaGemini(req, keys[i], model, 12000);
          if (text) { ok = true; return text; }
        }
        continue;
      }
      if (p.id === 'groq' && !hasAudio) {
        for (const model of await groqModels(keys[i])) {
          const text = await viaOpenAI(OPENAI_URLS.groq, keys[i], model, full, json);
          if (text) { ok = true; return text; }
        }
        continue;
      }
      if (p.id === 'pollinations') {
        const text = await viaPollinations(full, json);
        if (text) { ok = true; return text; }
        continue;
      }
      for (const model of p.models) {
        const text = await viaOpenAI(OPENAI_URLS[p.id], keys[i], model, full, json, 30000);
        if (text) { ok = true; return text; }
      }
    } catch (e: any) {
      noteError(`${p.id}: ${e?.message || e}`);
    } finally {
      if (!ok) refund(p, i);
    }
  }
  return '';
}

async function generate(req: any): Promise<string> {
  const { msgs, hasAudio } = normalize(req.contents);
  const json = req.config?.responseMimeType === 'application/json';
  const sys = req.config?.systemInstruction as string | undefined;
  const full: Msg[] = sys ? [{ role: 'system', content: sys }, ...msgs] : msgs;
  const hash = crypto.createHash('sha1').update(JSON.stringify(full) + json).digest('hex');
  const hit = cache.get(hash);
  if (!hasAudio && hit && Date.now() - hit.t < CACHE_MS) return hit.text;

  const order = attemptOrder(req.section);
  let text = '';
  for (const p of order) {
    try {
      text = await tryProvider(p, req, full, json, hasAudio);
    } catch (e: any) {
      noteError(`${p.id}: ${e?.message || e}`);
      text = '';
    }
    if (text) {
      if (p.id === 'gemini' && geminiDownUntil) geminiDownUntil = 0;
      break;
    }
  }
  // Gemini was in the plan and produced nothing: pause it briefly so the next answer comes fast from elsewhere.
  if (!text && order.some((p) => p.id === 'gemini') && geminiKeys().length) {
    geminiDownUntil = Date.now() + 3 * 60e3;
  }
  if (!text) throw new Error('All AI providers failed: ' + lastErrors.slice(-6).join(' | '));
  if (!hasAudio) cache.set(hash, { t: Date.now(), text });
  return text;
}

export function aiAvailable() {
  return true;
}

export function getAi() {
  return { models: { generateContent: async (req: any) => ({ text: await generate(req) }) } };
}

// ---------------------------------------------------------------------------
// Status for the admin panel: what is configured, what is left today, what broke last.
// Never exposes a key.
// ---------------------------------------------------------------------------
export type ProviderStatus = {
  id: string;
  label: string;
  configured: boolean;
  keys: number;
  usedToday: number;
  dailyBudget: number;
  usedThisMinute: number;
  minuteBudget: number;
  models: string[];
  note?: string;
};

export function providerStatus(): ProviderStatus[] {
  return PROVIDERS.map((p) => {
    const keys = p.keyless ? 1 : providerKeys(p).length;
    let usedToday = 0;
    let usedThisMinute = 0;
    const now = Date.now();
    for (let i = 0; i < Math.max(keys, 1); i++) {
      const c = counter(p.id, i);
      usedToday += c.used;
      usedThisMinute += c.stamps.filter((t) => t > now - 60e3).length;
    }
    return {
      id: p.id,
      label: p.label,
      configured: keys > 0,
      keys,
      usedToday,
      dailyBudget: p.rpd * Math.max(keys, 1),
      usedThisMinute,
      minuteBudget: p.rpm * Math.max(keys, 1),
      models: p.models,
      note: p.note,
    };
  });
}

// Providers that are close to their free daily budget. Logged periodically so the free tiers are watched,
// not discovered the hard way when students start seeing failures.
export function budgetWarnings(threshold = 0.8) {
  const out: { id: string; label: string; used: number; budget: number; pct: number }[] = [];
  for (const p of providerStatus()) {
    if (!p.configured || !p.dailyBudget) continue;
    const pct = p.usedToday / p.dailyBudget;
    if (pct >= threshold) out.push({ id: p.id, label: p.label, used: p.usedToday, budget: p.dailyBudget, pct: Math.round(pct * 100) });
  }
  return out;
}

const warned = new Set<string>();
setInterval(() => {
  for (const w of budgetWarnings()) {
    if (warned.has(w.id + w.pct)) continue;
    warned.add(w.id + w.pct);
    console.warn(`AI budget: ${w.label} used ${w.used}/${w.budget} (${w.pct}%) of its free daily allowance`);
  }
}, 10 * 60e3).unref();

export function recentErrors(): string[] {
  return lastErrors.slice(-10);
}

export function sectionRoutes() {
  const sections: AiSection[] = ['summary', 'quiz', 'flashcards', 'mindmap', 'chat', 'explain', 'speakers', 'ocr', 'transcribe'];
  return sections.map((s) => ({ section: s, plan: sectionPlan(s) }));
}

// Live check of the Gemini key (status code only, never the key). Cached for 5 minutes.
let gh: { t: number; v: string } | null = null;
export async function geminiHealth(): Promise<string> {
  const keys = geminiKeys();
  if (!keys.length) return 'no key';
  if (gh && Date.now() - gh.t < 2 * 60e3) return gh.v;
  const models = await geminiModels(keys[0]);
  const res = await Promise.all(models.map(async (m) => {
    const t0 = Date.now();
    try {
      const r = await timed(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${keys[0]}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }) }, 20000);
      if (r.ok) return `${m}: ok ${Date.now() - t0}ms`;
      const j: any = await r.json().catch(() => ({}));
      return `${m}: http ${r.status} ${String(j?.error?.status || '')}`;
    } catch (e: any) { return `${m}: ${e?.message || 'error'} ${Date.now() - t0}ms`; }
  }));
  const v = res.join(' | ');
  gh = { t: Date.now(), v };
  return v;
}
