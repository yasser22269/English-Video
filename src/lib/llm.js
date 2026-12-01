import { env } from './config.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function stripFences(text) {
  return String(text).trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
}

function extractJson(text) {
  const cleaned = stripFences(text);
  try {
    return JSON.parse(cleaned);
  } catch {
    // Models occasionally wrap the object in prose — grab the outermost braces.
    const first = cleaned.indexOf('{');
    const last = cleaned.lastIndexOf('}');
    if (first === -1 || last <= first) throw new Error('No JSON object in model output');
    return JSON.parse(cleaned.slice(first, last + 1));
  }
}

async function callGemini(prompt, { temperature, maxTokens, model = env.geminiModel }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.geminiKey}`;
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature,
      maxOutputTokens: maxTokens,
      responseMimeType: 'application/json',
      // Thinking tokens count against maxOutputTokens and can silently truncate
      // a long lesson. This task is structured enough not to need them.
      thinkingConfig: { thinkingBudget: Number(process.env.GEMINI_THINKING_BUDGET || 0) },
    },
  };
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Gemini ${model} ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const json = await res.json();
  const text = json?.candidates?.[0]?.content?.parts?.map(p => p.text).join('') || '';
  if (!text) throw new Error(`Gemini returned no text (finishReason=${json?.candidates?.[0]?.finishReason})`);
  return text;
}

async function callOpenAICompatible({ url, key, model, extraHeaders = {} }, prompt, { temperature, maxTokens }) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}`, ...extraHeaders },
    body: JSON.stringify({
      model,
      temperature,
      max_tokens: maxTokens,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'You are a CEFR-certified English teacher and scriptwriter. You reply with a single valid JSON object and nothing else.' },
        { role: 'user', content: prompt },
      ],
    }),
  });
  if (!res.ok) throw new Error(`${model} ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const json = await res.json();
  const text = json?.choices?.[0]?.message?.content || '';
  if (!text) throw new Error(`${model} returned no text`);
  return text;
}

/**
 * A provider that reports its daily quota is gone will report it again for each
 * of the five lessons in a batch, so once it does it stays out for the rest of
 * the process. A merely busy provider is retried instead.
 */
const exhausted = new Set();
const isQuotaError = (msg) => /exceeded your current quota|free-models-per-day|quota exceeded|per day|\(RPD\)|\(TPD\)/i.test(msg);
// A model that no longer exists (OpenRouter retired `z-ai/glm-5.2:free` in Nov
// 2026 and every run then spent three attempts on a 404) or a key that is not
// accepted will not improve within this run either.
const isDeadError = (msg) => /\b(401|402|403|404)\b|not found|unavailable for free|invalid api key|no endpoints/i.test(msg);
// 502/503/504 and "high demand" are weather, not a wall: wait and retry.
const isTransient = (msg) => /(429|500|502|503|504)|high demand|overloaded|unavailab/i.test(msg);
// Gemini's "high demand" 503 is per model. On 30 Nov gemini-flash-latest
// answered 503 all evening while gemini-2.5-flash and flash-lite answered
// instantly, so a busy model moves on to its sibling after one retry rather
// than burning three attempts and a minute of back-off.
const isBusy = (msg) => /503|high demand|overloaded/i.test(msg);

/** Groq says exactly how long to wait: "Please try again in 7.3s" / "1m2.5s". */
function retryAfterMs(msg) {
  const m = /try again in (?:(\d+)m)?([\d.]+)s/i.exec(msg);
  if (!m) return null;
  return Math.round(((Number(m[1] || 0) * 60) + Number(m[2])) * 1000) + 500;
}

// Groq counts max_tokens against the free tier's tokens-per-minute budget, so
// asking for a 12k completion is rejected outright with a 413.
const MAX_TOKENS_BY_PROVIDER = { groq: 6000, openrouter: 8000, gemini: 12000 };

const list = (value, fallback) => String(value || fallback).split(',').map(s => s.trim()).filter(Boolean);
const uniq = (arr) => [...new Set(arr)];

function providers() {
  const out = [];
  if (env.geminiKey) {
    for (const model of uniq([env.geminiModel, ...list(process.env.GEMINI_FALLBACK_MODELS, 'gemini-2.5-flash,gemini-flash-lite-latest')])) {
      out.push({ name: 'gemini', id: `gemini:${model}`, run: (p, o) => callGemini(p, { ...o, model }) });
    }
  }
  if (env.groqKey) {
    for (const model of uniq([env.groqModel, ...list(process.env.GROQ_FALLBACK_MODELS, 'llama-3.3-70b-versatile')])) {
      out.push({
        name: 'groq', id: `groq:${model}`,
        run: (p, o) => callOpenAICompatible(
          { url: 'https://api.groq.com/openai/v1/chat/completions', key: env.groqKey, model }, p, o),
      });
    }
  }
  if (env.openrouterKey) {
    for (const model of uniq([env.openrouterModel, ...list(process.env.OPENROUTER_FALLBACK_MODELS, 'openrouter/free')])) {
      out.push({
        name: 'openrouter', id: `openrouter:${model}`,
        run: (p, o) => callOpenAICompatible(
          { url: 'https://openrouter.ai/api/v1/chat/completions', key: env.openrouterKey, model,
            extraHeaders: { 'X-Title': 'English Every Day' } }, p, o),
      });
    }
  }
  const order = list(process.env.LLM_ORDER, 'gemini,groq,openrouter');
  // Stable sort: provider order from LLM_ORDER, model order within a provider.
  return out.map((p, i) => ({ p, i }))
    .sort((a, b) => (order.indexOf(a.p.name) - order.indexOf(b.p.name)) || (a.i - b.i))
    .map(x => x.p);
}

/**
 * Ask the first working provider for a JSON object. Each provider gets two
 * attempts before we fall through to the next, so a single 429 does not cost
 * us the whole lesson.
 */
export async function generateJson(prompt, { temperature = 0.85, maxTokens = 8192, validate } = {}) {
  const chain = providers();
  if (!chain.length) throw new Error('No LLM provider configured — set GEMINI_API_KEY, GROQ_API_KEY or OPENROUTER_API_KEY');

  const errors = [];
  for (const provider of chain) {
    if (exhausted.has(provider.id)) continue;
    const cap = Math.min(maxTokens, MAX_TOKENS_BY_PROVIDER[provider.name] || maxTokens);
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const raw = await provider.run(prompt, { temperature, maxTokens: cap });
        const parsed = extractJson(raw);
        if (validate) {
          const problem = validate(parsed);
          if (problem) throw new Error(`Validation failed: ${problem}`);
        }
        console.log(`[llm] ✓ ${provider.id}`);
        return parsed;
      } catch (err) {
        const msg = err.message || String(err);
        errors.push(`${provider.id}#${attempt}: ${msg.slice(0, 200)}`);
        console.warn(`[llm] ${provider.id} attempt ${attempt} failed — ${msg.slice(0, 160)}`);
        if (isQuotaError(msg) || isDeadError(msg)) {
          exhausted.add(provider.id);
          console.warn(`[llm] ${provider.id} is out of quota or unavailable — skipping it for the rest of this run`);
          break;
        }
        if (isBusy(msg) && attempt >= 2) break;            // let the sibling model try
        if (attempt >= 3) break;
        const wait = retryAfterMs(msg);
        if (wait != null && wait > 45_000) break;           // a long TPM wait: next model instead
        await sleep(wait ?? (isTransient(msg) ? 4000 * attempt : 2000));
      }
    }
  }
  throw new Error(`All LLM providers failed:\n  ${errors.join('\n  ')}`);
}
