import fs from 'fs';
import path from 'path';
import { env } from './config.js';
import { run } from './ffmpeg.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function download(url, dest, { headers = {}, timeoutMs = 90_000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1024) throw new Error(`response too small (${buf.length} bytes)`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
    return dest;
  } finally {
    clearTimeout(timer);
  }
}

/** Deterministic seed so the same word always gets the same illustration. */
function seedFrom(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) >>> 0;
  return h % 1_000_000;
}

const STYLE_SUFFIX =
  'editorial photography, natural light, shallow depth of field, realistic, high detail, no text, no watermark, no letters';

async function pollinations(prompt, dest, { width = 1280, height = 720 } = {}) {
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(`${prompt}, ${STYLE_SUFFIX}`)}`
    + `?width=${width}&height=${height}&nologo=true&model=flux&seed=${seedFrom(prompt)}`;
  // Since Nov 2026 anonymous requests from datacenter IPs (GitHub runners)
  // answer 402. A free registered token lifts that; without one the circuit
  // breaker below gives up after the first 402 instead of the third.
  const headers = process.env.POLLINATIONS_TOKEN ? { Authorization: `Bearer ${process.env.POLLINATIONS_TOKEN}` } : {};
  return download(url, dest, { timeoutMs: 120_000, headers });
}

async function huggingface(prompt, dest) {
  // api-inference.huggingface.co was retired (DNS no longer resolves: every
  // attempt was "fetch failed"); serverless inference moved behind the router.
  const res = await fetch('https://router.huggingface.co/hf-inference/models/black-forest-labs/FLUX.1-schnell', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.huggingfaceKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ inputs: `${prompt}, ${STYLE_SUFFIX}` }),
  });
  if (!res.ok) throw new Error(`HuggingFace ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1024) throw new Error(`HuggingFace response too small (${buf.length} bytes)`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buf);
  return dest;
}

async function pexelsPhoto(query, dest, variant = '') {
  if (!env.pexelsKey) throw new Error('no PEXELS_API_KEY');
  const res = await fetch(
    `https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&per_page=10&orientation=landscape`,
    { headers: { Authorization: env.pexelsKey } });
  if (!res.ok) throw new Error(`Pexels photos ${res.status}`);
  const json = await res.json();
  // Vary by destination as well as query: several words in one lesson share a
  // fallback query, and picking on query alone gave every card the same photo.
  const photo = json.photos?.[seedFrom(query + variant) % Math.max(json.photos.length, 1)];
  if (!photo) throw new Error('Pexels returned no photos');
  return download(photo.src.large2x || photo.src.large, dest);
}

/**
 * Per-process circuit breaker. On 15 Sep every Pollinations request answered
 * 429 and every Hugging Face request failed outright, so each of ~30 daily
 * images burned four failed attempts and their back-off before Pexels supplied
 * it anyway — 29 wasted attempts in one production run. After three straight
 * failures a provider is skipped for the rest of the run.
 */
const TRIP_AFTER = 3;
const failures = new Map();
const tripped = (name) => (failures.get(name) || 0) >= TRIP_AFTER;
function record(name, ok, message = '') {
  if (ok) { failures.set(name, 0); return; }
  // Payment required / unauthorised / gone will not recover mid-run.
  const permanent = /\b(401|402|403|404|410)\b|fetch failed|ENOTFOUND/.test(message);
  const n = permanent ? TRIP_AFTER : (failures.get(name) || 0) + 1;
  failures.set(name, n);
  if (n === TRIP_AFTER) console.warn(`[media] ${name} failed ${n} times in a row — skipping it for the rest of this run`);
}

/**
 * One illustration per vocabulary word / scene. Providers are tried in order
 * and a failure is never fatal — the templates look fine without an image, so
 * a flaky image host must not take down the whole night's batch.
 */
export async function generateImage(prompt, dest, { fallbackQuery } = {}) {
  if (fs.existsSync(dest)) return dest;
  if (env.imageProvider === 'off') return null;

  const attempts = [];
  if (env.imageProvider === 'pollinations') attempts.push(['pollinations', () => pollinations(prompt, dest)]);
  if (env.huggingfaceKey) attempts.push(['huggingface', () => huggingface(prompt, dest)]);
  if (env.pexelsKey) attempts.push(['pexels', () => pexelsPhoto(fallbackQuery || prompt, dest, dest)]);

  for (const [name, attempt] of attempts) {
    if (tripped(name)) continue;
    for (let tries = 0; tries < 2 && !tripped(name); tries++) {
      try {
        const out = await attempt();
        record(name, true);
        return out;
      } catch (err) {
        record(name, false, err.message);
        console.warn(`[media] ${name} image attempt failed — ${err.message}`);
        await sleep(1500);
      }
    }
  }
  console.warn(`[media] no image for "${prompt.slice(0, 60)}" — the template will render without one`);
  return null;
}

export async function generateImages(items, { outDir, concurrency = 2 }) {
  fs.mkdirSync(outDir, { recursive: true });
  const results = new Array(items.length).fill(null);
  let cursor = 0;

  const worker = async () => {
    while (cursor < items.length) {
      const i = cursor++;
      const item = items[i];
      results[i] = await generateImage(item.prompt, path.join(outDir, `${item.id}.jpg`), {
        fallbackQuery: item.fallbackQuery,
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

async function pexelsVideo(query, dest) {
  if (!env.pexelsKey) throw new Error('no PEXELS_API_KEY');
  const res = await fetch(
    `https://api.pexels.com/videos/search?query=${encodeURIComponent(query)}&per_page=15&orientation=landscape&size=medium`,
    { headers: { Authorization: env.pexelsKey } });
  if (!res.ok) throw new Error(`Pexels videos ${res.status}`);
  const json = await res.json();
  const clips = (json.videos || []).filter(v => v.duration >= 8);
  if (!clips.length) throw new Error('Pexels returned no usable clips');

  const clip = clips[seedFrom(query) % clips.length];
  const file = clip.video_files
    .filter(f => f.file_type === 'video/mp4' && f.width >= 1280)
    .sort((a, b) => Math.abs(a.width - 1920) - Math.abs(b.width - 1920))[0];
  if (!file) throw new Error('no suitable mp4 rendition');
  return download(file.link, dest, { timeoutMs: 180_000 });
}

async function pixabayVideo(query, dest) {
  if (!env.pixabayKey) throw new Error('no PIXABAY_API_KEY');
  const res = await fetch(
    `https://pixabay.com/api/videos/?key=${env.pixabayKey}&q=${encodeURIComponent(query)}&per_page=20&safesearch=true`);
  if (!res.ok) throw new Error(`Pixabay ${res.status}`);
  const json = await res.json();
  const hits = (json.hits || []).filter(h => h.duration >= 8);
  if (!hits.length) throw new Error('Pixabay returned no usable clips');
  const hit = hits[seedFrom(query) % hits.length];
  const v = hit.videos.large || hit.videos.medium;
  return download(v.url, dest, { timeoutMs: 180_000 });
}

/**
 * Background footage for the listening and speaking formats. We deliberately
 * fetch one clip and loop it slowed-down and darkened rather than cutting
 * between many: the learner is reading subtitles, and busy video behind text
 * costs comprehension.
 */
export async function fetchFootage(query, dest) {
  if (fs.existsSync(dest)) return dest;
  const raw = dest.replace(/\.mp4$/, '-raw.mp4');

  for (const attempt of [() => pexelsVideo(query, raw), () => pixabayVideo(query, raw)]) {
    try {
      await attempt();
      return raw;
    } catch (err) {
      console.warn(`[media] footage attempt failed — ${err.message}`);
    }
  }
  console.warn(`[media] no footage for "${query}" — falling back to a generated background`);
  return null;
}

/**
 * Turn a stock clip into a calm, readable backplate: slowed, cropped to frame,
 * desaturated, darkened and softened so white subtitles stay legible over it.
 *
 * Deliberately grades the short source clip only and does NOT stretch it to the
 * lesson length. Looping happens later inside the compose filtergraph, so the
 * full-length 1080p encode happens exactly once instead of twice. (Looping here
 * was also wrong: `-stream_loop` restarts input timestamps, and `setpts` on top
 * of that produced non-monotonic PTS and dropped frames.)
 */
export async function gradeFootage(src, dest, { width, height, fps = 30 }) {
  const filters = [
    'setpts=1.35*PTS',
    `scale=${width}:${height}:force_original_aspect_ratio=increase`,
    `crop=${width}:${height}`,
    'eq=saturation=0.62:brightness=-0.26:contrast=0.96',
    'gblur=sigma=1.6',
    'format=yuv420p',
  ].join(',');

  await run('ffmpeg', ['-y', '-i', src,
    '-vf', filters,
    '-an', '-r', String(fps), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21',
    '-pix_fmt', 'yuv420p', dest]);
  return dest;
}

/**
 * Pull a still out of a clip. Listening and speaking lessons generate no word
 * illustrations, which left their thumbnails with an empty right half; a frame
 * from the very footage the lesson runs on is free and exactly on topic.
 */
export async function extractFrame(videoFile, dest, atSec = 2) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  await run('ffmpeg', ['-y', '-ss', String(atSec), '-i', videoFile,
    '-frames:v', '1', '-q:v', '3', dest]);
  return dest;
}

export { download };
