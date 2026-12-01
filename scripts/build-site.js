#!/usr/bin/env node
/**
 * Build the companion website into _site/ (deployed to GitHub Pages by
 * .github/workflows/site.yml).
 *
 *   node scripts/build-site.js            # live titles/stats from the Data API (~9 units)
 *   node scripts/build-site.js --offline  # history.json only, no network
 *
 * Every published video gets a page: the lesson text (vocabulary, transcript,
 * quiz) for lessons saved in state/lessons/, or the description's summary,
 * chapters and word list for the back catalogue. Each page carries VideoObject
 * + LearningResource + DefinedTermSet + BreadcrumbList JSON-LD, and the site
 * ships sitemap.xml (with video entries), robots.txt and llms.txt.
 */
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { channel, paths, levelConfig } from '../src/lib/config.js';
import { lessonPagePath, siteUrl, siteConfig, LESSONS_DIR } from '../src/lib/site.js';

const argv = process.argv.slice(2);
const OFFLINE = argv.includes('--offline');
const OUT = path.join(paths.root, '_site');
const SITE = siteConfig();
const CHANNEL_URL = `https://www.youtube.com/${channel.handle}`;
const SITE_NAME = SITE.name || `${channel.channelName} — Free English Lessons A1 to C1`;

const LEVEL_NAMES = { a1: 'Beginner', a2: 'Elementary', b1: 'Intermediate', b2: 'Upper-Intermediate', c1: 'Advanced' };
const SKILL_NAMES = {
  vocabulary: 'Vocabulary', reading: 'Reading & Story', listening: 'Listening & Conversation',
  speaking: 'Speaking & Shadowing', short: 'Quick Words (Shorts)',
};
const LEVELS = ['a1', 'a2', 'b1', 'b2', 'c1'];

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const jsonLd = (obj) => `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, '\\u003c')}</script>`;
const cleanTitle = (t) => String(t || '').replace(/\s*#shorts\s*$/i, '').trim();
const isoDuration = (sec) => { sec = Math.max(1, Math.round(sec || 0)); const m = Math.floor(sec / 60), s = sec % 60; return `PT${m ? `${m}M` : ''}${s}S`; };
const parseIsoDuration = (d) => { const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(d || ''); return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0; };
const toSec = (ts) => ts.split(':').map(Number).reduce((a, b) => a * 60 + b, 0);
const ar = (s) => s ? `<span class="ar" lang="ar" dir="rtl">${esc(s)}</span>` : '';

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

/* ── data ─────────────────────────────────────────────────────────────── */

async function liveVideos(ids) {
  if (OFFLINE || !process.env.YOUTUBE_REFRESH_TOKEN) return {};
  const { google } = await import('googleapis');
  const auth = new google.auth.OAuth2(process.env.YOUTUBE_CLIENT_ID, process.env.YOUTUBE_CLIENT_SECRET);
  auth.setCredentials({ refresh_token: process.env.YOUTUBE_REFRESH_TOKEN });
  const yt = google.youtube({ version: 'v3', auth });
  const out = {};
  for (let i = 0; i < ids.length; i += 50) {
    const res = await yt.videos.list({ part: ['snippet', 'contentDetails', 'statistics', 'status'], id: ids.slice(i, i + 50) });
    for (const v of res.data.items || []) out[v.id] = v;
  }
  // ~9 units a day (videos.list is 1 unit per 50 ids); not written to
  // state/quota.json because this workflow never commits state.
  return out;
}

/** Summary, chapters and "IN THIS LESSON" list out of a description we wrote. */
function parseDescription(desc = '') {
  const lines = desc.split('\n').map(l => l.trim());
  const chapters = [];
  const words = [];
  let inList = false;
  for (const l of lines) {
    const ch = /^(\d{1,2}:\d{2}(?::\d{2})?)\s+(.+)$/.exec(l);
    if (ch) { chapters.push({ t: ch[1], sec: toSec(ch[1]), label: ch[2] }); continue; }
    if (/^IN THIS (LESSON|SHORT)$/i.test(l)) { inList = true; continue; }
    if (inList) {
      // Speaking lessons list bare phrases with no " — meaning".
      const w = /^\d+\.\s+(.+?)(?:\s+[—–]\s+(.+))?$/.exec(l);
      if (w) { words.push({ word: w[1], meaning: w[2] || '' }); continue; }
      if (l === '' && words.length) inList = false;
      else if (l && !w) inList = false;
    }
  }
  const summary = lines.filter(l => l && !/^(\d{1,2}:\d{2})|^#|^https?:|^[▶⚡🎧📖🗣️🔤]/u.test(l)).slice(0, 2);
  return { summary, chapters, words };
}

function buildEntries() {
  const history = readJson(path.join(paths.state, 'history.json'), []);
  const seen = new Set();
  const entries = [];
  for (const h of history) {
    if (!h.videoId || seen.has(h.videoId) || !h.level || !h.topic) continue;
    seen.add(h.videoId);
    entries.push({ ...h, page: lessonPagePath(h), lesson: readJson(path.join(LESSONS_DIR, `${h.videoId}.json`), null) });
  }
  return entries.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
}

/* ── layout ───────────────────────────────────────────────────────────── */

const CSS = `
:root{--bg:#0b1220;--card:#121a2b;--ink:#e8edf5;--mut:#9aa7bd;--acc:#38bdf8;--line:#22304a}
@media (prefers-color-scheme:light){:root{--bg:#f6f8fb;--card:#fff;--ink:#0f172a;--mut:#475569;--acc:#0369a1;--line:#e2e8f0}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:17px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--acc)}header,main,footer{max-width:880px;margin:0 auto;padding:0 18px}
header{display:flex;gap:14px;align-items:center;justify-content:space-between;padding-top:14px;padding-bottom:6px;flex-wrap:wrap}
header .brand{font-weight:800;text-decoration:none;color:var(--ink)}nav a{margin-left:12px;font-weight:600;text-decoration:none}
h1{font-size:1.75rem;line-height:1.25;margin:.6em 0 .3em}h2{font-size:1.25rem;margin:1.6em 0 .5em}
.crumbs{font-size:.85rem;color:var(--mut)}.crumbs a{color:var(--mut)}
.tag{display:inline-block;font-size:.78rem;font-weight:700;padding:2px 9px;border-radius:99px;border:1px solid var(--line);margin-right:6px;color:var(--mut)}
.yt{position:relative;aspect-ratio:16/9;background:#000;border-radius:12px;overflow:hidden;margin:12px 0}
.yt.vertical{aspect-ratio:9/16;max-width:340px}
.yt img{width:100%;height:100%;object-fit:cover;opacity:.85}.yt button{position:absolute;inset:0;border:0;background:transparent;cursor:pointer}
.yt button::after{content:"▶";position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);font-size:28px;color:#fff;background:#e11d48;border-radius:14px;padding:10px 22px}
.yt iframe{position:absolute;inset:0;width:100%;height:100%;border:0}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin:10px 0}
dl.words{display:grid;grid-template-columns:minmax(120px,max-content) 1fr;gap:8px 16px;margin:0}dl.words dt{font-weight:800}dl.words dd{margin:0}
@media (max-width:560px){dl.words{grid-template-columns:1fr;gap:2px}dl.words dd{margin-bottom:10px}}
.ipa{color:var(--mut);font-weight:400;margin-left:6px}.ex{color:var(--mut);font-style:italic}
.ar{display:block;color:var(--mut);font-family:Tahoma,"Noto Sans Arabic",sans-serif}
ol.chapters{padding-left:0;list-style:none}ol.chapters li{margin:4px 0}ol.chapters a{font-variant-numeric:tabular-nums;margin-right:8px}
.turn{margin:6px 0}.turn b{color:var(--acc)}details{margin:6px 0}summary{cursor:pointer;font-weight:600}
ul.list{list-style:none;padding:0}ul.list li{padding:8px 0;border-bottom:1px solid var(--line)}ul.list small{color:var(--mut)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}.grid a{display:block;text-decoration:none;color:var(--ink)}
.cta{display:inline-block;background:#e11d48;color:#fff;font-weight:700;text-decoration:none;padding:10px 16px;border-radius:10px;margin:6px 8px 6px 0}
footer{color:var(--mut);font-size:.85rem;padding-top:30px;padding-bottom:40px}
`;

const LITE_YT = `<script>document.addEventListener('click',e=>{const b=e.target.closest('.yt button');if(!b)return;const w=b.parentElement;w.innerHTML='<iframe src="https://www.youtube-nocookie.com/embed/'+w.dataset.id+'?autoplay=1&rel=0" allow="autoplay;encrypted-media;picture-in-picture" allowfullscreen title="'+w.dataset.title+'"></iframe>'})</script>`;

function page({ title, description, canonical, body, ld = [], ogImage }) {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${esc(canonical)}">
<meta property="og:type" content="website"><meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}"><meta property="og:url" content="${esc(canonical)}">
${ogImage ? `<meta property="og:image" content="${esc(ogImage)}"><meta name="twitter:card" content="summary_large_image">` : ''}
<meta name="theme-color" content="#0b1220">
${SITE.googleSiteVerification ? `<meta name="google-site-verification" content="${esc(SITE.googleSiteVerification)}">` : ''}
${SITE.bingSiteVerification ? `<meta name="msvalidate.01" content="${esc(SITE.bingSiteVerification)}">` : ''}
<link rel="alternate" type="application/atom+xml" title="New English lessons" href="${siteUrl('/feed.xml')}">
<style>${CSS}</style>
${ld.map(jsonLd).join('\n')}
</head><body>
<header><a class="brand" href="${siteUrl('/')}">${esc(channel.channelName)}</a>
<nav>${LEVELS.map(l => `<a href="${siteUrl(`/${l}/`)}">${l.toUpperCase()}</a>`).join('')}<a href="${siteUrl('/words/')}">Words</a></nav></header>
<main>${body}</main>
<footer>Free English lessons for every CEFR level, A1 to C1 — a new one every day on
<a href="${CHANNEL_URL}?sub_confirmation=1">YouTube</a>.</footer>
${LITE_YT}
</body></html>`;
}

const orgLd = () => ({
  '@type': 'Organization', '@id': `${siteUrl('/')}#org`, name: channel.channelName, url: siteUrl('/'),
  sameAs: [CHANNEL_URL, `https://www.youtube.com/channel/${channel.channelId}`],
});

/* ── lesson page ──────────────────────────────────────────────────────── */

function lessonBody(e, live, related) {
  const L = e.lesson || {};
  const sn = live?.snippet || {};
  const parsed = parseDescription(sn.description || '');
  const title = cleanTitle(sn.title || e.title);
  const vertical = e.skill === 'short';
  const lvl = e.level.toUpperCase();
  const nonEmpty = (a) => Array.isArray(a) && a.length ? a : null;
  const words = nonEmpty(L.words)
    || nonEmpty(L.drills)?.map(d => ({ word: d.phrase, meaning: d.when || d.focus, meaning_ar: d.phrase_ar }))
    || nonEmpty(L.key_phrases)?.map(p => ({ word: p.phrase, meaning: p.meaning, meaning_ar: p.meaning_ar }))
    || nonEmpty(L.glossary)
    || parsed.words;
  const thumb = sn.thumbnails?.maxres?.url || sn.thumbnails?.high?.url || `https://i.ytimg.com/vi/${e.videoId}/hqdefault.jpg`;
  const watch = `https://www.youtube.com/watch?v=${e.videoId}`;
  const parts = [];

  parts.push(`<div class="crumbs"><a href="${siteUrl('/')}">Home</a> › <a href="${siteUrl(`/${e.level}/`)}">${lvl} ${LEVEL_NAMES[e.level]}</a> › ${esc(SKILL_NAMES[e.skill] || e.skill)}</div>`);
  parts.push(`<h1>${esc(title)}</h1>`);
  parts.push(`<p><span class="tag">CEFR ${lvl}</span><span class="tag">${esc(SKILL_NAMES[e.skill] || e.skill)}</span><span class="tag">${Math.max(1, Math.round((e.durationSec || parseIsoDuration(live?.contentDetails?.duration)) / 60))} min</span></p>`);
  parts.push(`<div class="yt${vertical ? ' vertical' : ''}" data-id="${esc(e.videoId)}" data-title="${esc(title)}"><img src="${esc(thumb)}" alt="${esc(title)}" loading="lazy"><button aria-label="Play video"></button></div>`);

  const lead = L.hook || L.summary || parsed.summary.join(' ');
  if (lead) parts.push(`<p>${esc(lead)}</p>`);
  if (L.focus || e.focus) parts.push(`<p><b>Language focus:</b> ${esc(L.focus || e.focus)}</p>`);

  if (words.length) {
    parts.push(`<h2>${e.skill === 'speaking' ? 'Phrases' : 'Words'} in this lesson</h2><div class="card"><dl class="words">${words.map(w => `
<dt id="w-${esc(String(w.word).toLowerCase().replace(/[^a-z0-9]+/g, '-'))}">${esc(w.word)}${w.ipa ? `<span class="ipa">${esc(w.ipa)}</span>` : ''}</dt>
<dd>${esc(w.meaning || '')}${ar(w.meaning_ar)}${(w.examples || (w.example ? [w.example] : [])).slice(0, 2).map(x => `<div class="ex">“${esc(typeof x === 'string' ? x : x.en || '')}”</div>`).join('')}</dd>`).join('')}
</dl></div>`);
  }

  if (parsed.chapters.length) {
    parts.push(`<h2>Chapters</h2><ol class="chapters">${parsed.chapters.map(c => `<li><a href="${watch}&t=${c.sec}s">${esc(c.t)}</a>${esc(c.label)}</li>`).join('')}</ol>`);
  }

  if (Array.isArray(L.passage) && L.passage.length) {
    parts.push(`<h2>The story (full text)</h2><div class="card">${L.passage.map(s => `<p>${esc(s.en)}${ar(s.ar)}</p>`).join('')}</div>`);
  }
  if (Array.isArray(L.dialogue) && L.dialogue.length) {
    parts.push(`<h2>The conversation (transcript)</h2><div class="card">${L.dialogue.map(d => `<div class="turn"><b>${esc(d.speaker)}:</b> ${esc(d.en)}${ar(d.ar)}</div>`).join('')}</div>`);
  }
  if (Array.isArray(L.questions) && L.questions.length) {
    parts.push(`<h2>Check your understanding</h2>${L.questions.map((q, i) => {
      const opts = Array.isArray(q.options) ? q.options : [];
      const answer = opts[q.answer] ?? q.answer;
      return `<div class="card"><b>${i + 1}. ${esc(q.q || q.question || q.prompt || '')}</b>${opts.length ? `<ol type="A">${opts.map(o => `<li>${esc(o)}</li>`).join('')}</ol>` : ''}<details><summary>Show answer</summary>${esc(answer ?? '')}</details></div>`;
    }).join('')}`);
  }

  if (Array.isArray(L.quiz) && L.quiz.length) {
    parts.push(`<h2>Fill the gap</h2>${L.quiz.map((q, i) => `<div class="card"><b>${i + 1}. ${esc(q.prompt)}</b>${ar(q.prompt_ar)}<details><summary>Show answer</summary>${esc(q.answer)}</details></div>`).join('')}`);
  }
  parts.push(`<p><a class="cta" href="${watch}">Watch on YouTube</a><a class="cta" href="${CHANNEL_URL}?sub_confirmation=1">Subscribe — a lesson every day</a></p>`);
  if (related.length) {
    parts.push(`<h2>More ${lvl} lessons</h2><ul class="list">${related.map(r => `<li><a href="${siteUrl(r.page)}">${esc(cleanTitle(r.liveTitle || r.title))}</a> <small>${esc(SKILL_NAMES[r.skill] || r.skill)}</small></li>`).join('')}</ul>`);
  }

  const desc = `${title}. Free ${lvl} (${LEVEL_NAMES[e.level]}) English ${SKILL_NAMES[e.skill]?.toLowerCase() || e.skill} lesson${words.length ? ` with ${words.slice(0, 4).map(w => w.word).join(', ')}` : ''} — video, ${words.length ? 'vocabulary, ' : ''}${L.dialogue || L.passage ? 'transcript, ' : ''}and practice.`.slice(0, 300);
  const url = siteUrl(e.page);
  const upload = (sn.publishedAt || e.publishAt || `${e.date}T12:00:00Z`);
  const durationSec = e.durationSec || parseIsoDuration(live?.contentDetails?.duration);
  const transcript = [
    ...(L.passage || []).map(s => s.en),
    ...(L.dialogue || []).map(d => `${d.speaker}: ${d.en}`),
  ].join('\n');
  const views = Number(live?.statistics?.viewCount || 0);

  const ld = [{
    '@context': 'https://schema.org',
    '@graph': [
      orgLd(),
      {
        '@type': 'VideoObject', '@id': `${url}#video`, name: title, description: lead || desc,
        thumbnailUrl: [thumb], uploadDate: upload, duration: isoDuration(durationSec),
        embedUrl: `https://www.youtube.com/embed/${e.videoId}`, contentUrl: watch, inLanguage: 'en',
        publisher: { '@id': `${siteUrl('/')}#org` },
        ...(views ? { interactionStatistic: { '@type': 'InteractionCounter', interactionType: { '@type': 'WatchAction' }, userInteractionCount: views } } : {}),
        ...(transcript ? { transcript } : {}),
        ...(parsed.chapters.length >= 3 ? {
          hasPart: parsed.chapters.map((c, i) => ({
            '@type': 'Clip', name: c.label, startOffset: c.sec,
            endOffset: parsed.chapters[i + 1]?.sec ?? durationSec, url: `${watch}&t=${c.sec}s`,
          })),
        } : {}),
      },
      {
        '@type': 'LearningResource', '@id': `${url}#lesson`, name: title, url,
        learningResourceType: e.skill === 'short' ? 'Short video lesson' : 'Video lesson',
        educationalLevel: `CEFR ${lvl}`, inLanguage: 'en', isAccessibleForFree: true,
        teaches: words.slice(0, 12).map(w => w.word).concat(L.focus ? [L.focus] : []),
        audience: { '@type': 'EducationalAudience', educationalRole: 'student', audienceType: `English learners, ${LEVEL_NAMES[e.level]} (${lvl})` },
        associatedMedia: { '@id': `${url}#video` }, provider: { '@id': `${siteUrl('/')}#org` },
      },
      ...(words.length ? [{
        '@type': 'DefinedTermSet', '@id': `${url}#words`, name: `${title} — vocabulary`,
        hasDefinedTerm: words.map(w => ({ '@type': 'DefinedTerm', name: w.word, description: w.meaning || '', inDefinedTermSet: `${url}#words` })),
      }] : []),
      {
        '@type': 'BreadcrumbList', itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'Home', item: siteUrl('/') },
          { '@type': 'ListItem', position: 2, name: `${lvl} ${LEVEL_NAMES[e.level]}`, item: siteUrl(`/${e.level}/`) },
          { '@type': 'ListItem', position: 3, name: title, item: url },
        ],
      },
    ],
  }];

  return { html: page({ title: `${title} | ${lvl} English Lesson`, description: desc, canonical: url, body: parts.join('\n'), ld, ogImage: thumb }), words, title, desc, thumb, upload, durationSec };
}

/* ── build ────────────────────────────────────────────────────────────── */

async function main() {
  const entries = buildEntries();
  const live = await liveVideos(entries.map(e => e.videoId));
  // Drop anything deleted or private on YouTube: a page for a dead video is a soft 404.
  const visible = entries.filter(e => OFFLINE || !Object.keys(live).length || live[e.videoId]?.status?.privacyStatus === 'public');
  for (const e of visible) e.liveTitle = live[e.videoId]?.snippet?.title;

  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });

  const sitemap = [];
  const glossary = new Map();
  const byLevel = Object.fromEntries(LEVELS.map(l => [l, []]));
  for (const e of visible) byLevel[e.level]?.push(e);

  for (const e of visible) {
    const sameLevel = byLevel[e.level].filter(r => r.videoId !== e.videoId);
    const idx = byLevel[e.level].indexOf(e);
    const related = [...sameLevel.slice(Math.max(0, idx - 3), idx + 3)].filter(r => r.skill !== 'short' || e.skill === 'short').slice(0, 6);
    const r = lessonBody(e, live[e.videoId], related);
    const file = path.join(OUT, e.page);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, r.html);
    sitemap.push({ loc: siteUrl(e.page), lastmod: (e.date || '').slice(0, 10), video: { ...r, videoId: e.videoId } });
    for (const w of r.words) {
      const key = String(w.word || '').trim().toLowerCase();
      if (!key || key.length > 60) continue;
      if (!glossary.has(key)) glossary.set(key, { word: w.word, meaning: w.meaning, level: e.level, page: e.page });
    }
  }

  // Level pages.
  for (const l of LEVELS) {
    const list = byLevel[l];
    if (!list.length) continue;
    const name = `${l.toUpperCase()} ${LEVEL_NAMES[l]}`;
    const groups = Object.keys(SKILL_NAMES).map(s => [s, list.filter(e => e.skill === s)]).filter(([, v]) => v.length);
    const body = `<div class="crumbs"><a href="${siteUrl('/')}">Home</a> › ${name}</div>
<h1>Free ${name} English Lessons (CEFR ${l.toUpperCase()})</h1>
<p>${list.length} free video lessons for ${LEVEL_NAMES[l].toLowerCase()} learners — conversation, stories, vocabulary and speaking practice, each with the words, transcript and a quiz. ${esc(levelConfig(l).cefrGuide || '').slice(0, 220)}</p>
${groups.map(([s, v]) => `<h2>${esc(SKILL_NAMES[s])} <small>(${v.length})</small></h2><ul class="list">${v.slice(0, 200).map(e => `<li><a href="${siteUrl(e.page)}">${esc(cleanTitle(e.liveTitle || e.title))}</a> <small>${esc(e.date)}</small></li>`).join('')}</ul>`).join('')}`;
    const url = siteUrl(`/${l}/`);
    fs.mkdirSync(path.join(OUT, l), { recursive: true });
    fs.writeFileSync(path.join(OUT, l, 'index.html'), page({
      title: `Free ${name} English Lessons — Video, Vocabulary & Quiz`, description: `Free CEFR ${l.toUpperCase()} English lessons for ${LEVEL_NAMES[l].toLowerCase()} learners: ${list.length} videos with vocabulary lists, transcripts and quizzes.`,
      canonical: url, body,
      ld: [{ '@context': 'https://schema.org', '@type': 'CollectionPage', name: `${name} English Lessons`, url, about: `CEFR ${l.toUpperCase()} English`,
        mainEntity: { '@type': 'ItemList', numberOfItems: list.length, itemListElement: list.slice(0, 100).map((e, i) => ({ '@type': 'ListItem', position: i + 1, url: siteUrl(e.page), name: cleanTitle(e.liveTitle || e.title) })) } }],
    }));
    sitemap.push({ loc: url, lastmod: list[0]?.date });
  }

  // Glossary A–Z: long-tail "X meaning" queries land here.
  const words = [...glossary.values()].sort((a, b) => a.word.localeCompare(b.word, 'en', { sensitivity: 'base' }));
  fs.mkdirSync(path.join(OUT, 'words'), { recursive: true });
  fs.writeFileSync(path.join(OUT, 'words', 'index.html'), page({
    title: `English Vocabulary List A1–C1 with Meanings (${words.length} words)`,
    description: `${words.length} English words and phrases with simple meanings, grouped by CEFR level, each linked to a free video lesson.`,
    canonical: siteUrl('/words/'),
    body: `<h1>English Words with Meanings, A1 to C1</h1><p>Every word and phrase taught on the channel, with a simple English meaning and a link to the lesson that teaches it.</p>
<div class="card"><dl class="words">${words.map(w => `<dt><a href="${siteUrl(w.page)}">${esc(w.word)}</a> <span class="tag">${w.level.toUpperCase()}</span></dt><dd>${esc(w.meaning || '')}</dd>`).join('')}</dl></div>`,
    ld: [{ '@context': 'https://schema.org', '@type': 'DefinedTermSet', name: 'English vocabulary A1–C1', url: siteUrl('/words/'),
      hasDefinedTerm: words.slice(0, 1500).map(w => ({ '@type': 'DefinedTerm', name: w.word, description: w.meaning || '', url: siteUrl(w.page) })) }],
  }));
  sitemap.push({ loc: siteUrl('/words/'), lastmod: visible[0]?.date });

  // Home.
  const latest = visible.filter(e => e.skill !== 'short').slice(0, 12);
  fs.writeFileSync(path.join(OUT, 'index.html'), page({
    title: SITE_NAME,
    description: `Free daily English lessons for every CEFR level, A1 to C1: conversations, stories, vocabulary and shadowing practice — ${visible.length} videos with transcripts, word lists and quizzes.`,
    canonical: siteUrl('/'),
    body: `<h1>Learn English Free — A1 to C1, One Lesson Every Day</h1>
<p>${visible.length} free video lessons graded by CEFR level. Each lesson page has the video, the key words with simple meanings, the full transcript and a short quiz.</p>
<div class="grid">${LEVELS.filter(l => byLevel[l].length).map(l => `<a class="card" href="${siteUrl(`/${l}/`)}"><b>${l.toUpperCase()}</b><br>${LEVEL_NAMES[l]}<br><small>${byLevel[l].length} lessons</small></a>`).join('')}</div>
<p><a class="cta" href="${CHANNEL_URL}?sub_confirmation=1">Subscribe on YouTube</a></p>
<h2>Latest lessons</h2><ul class="list">${latest.map(e => `<li><a href="${siteUrl(e.page)}">${esc(cleanTitle(e.liveTitle || e.title))}</a> <small>${e.level.toUpperCase()} · ${esc(SKILL_NAMES[e.skill])}</small></li>`).join('')}</ul>`,
    ld: [{ '@context': 'https://schema.org', '@graph': [orgLd(), { '@type': 'WebSite', name: SITE_NAME, url: siteUrl('/'), inLanguage: 'en', publisher: { '@id': `${siteUrl('/')}#org` } }] }],
  }));
  sitemap.unshift({ loc: siteUrl('/'), lastmod: visible[0]?.date });

  // sitemap.xml with video extensions.
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:video="http://www.google.com/schemas/sitemap-video/1.1">
${sitemap.map(s => `<url><loc>${esc(s.loc)}</loc>${s.lastmod ? `<lastmod>${esc(s.lastmod)}</lastmod>` : ''}${s.video ? `
<video:video><video:thumbnail_loc>${esc(s.video.thumb)}</video:thumbnail_loc><video:title>${esc(s.video.title.slice(0, 100))}</video:title><video:description>${esc(s.video.desc.slice(0, 2000))}</video:description><video:player_loc>${esc(`https://www.youtube.com/embed/${s.video.videoId}`)}</video:player_loc>${s.video.durationSec ? `<video:duration>${Math.round(s.video.durationSec)}</video:duration>` : ''}<video:publication_date>${esc(s.video.upload)}</video:publication_date><video:family_friendly>yes</video:family_friendly></video:video>` : ''}</url>`).join('\n')}
</urlset>`;
  fs.writeFileSync(path.join(OUT, 'sitemap.xml'), xml);
  fs.writeFileSync(path.join(OUT, 'robots.txt'), `User-agent: *\nAllow: /\n\nSitemap: ${siteUrl('/sitemap.xml')}\n`);

  // llms.txt: a plain map of the site for answer engines.
  fs.writeFileSync(path.join(OUT, 'llms.txt'), `# ${channel.channelName}

> Free English lessons for learners at every CEFR level (A1 Beginner to C1 Advanced). A new video lesson every day on YouTube (${CHANNEL_URL}); every lesson has a page here with the vocabulary and simple meanings, the full transcript of the story or conversation, and a short quiz with answers.

## Levels
${LEVELS.filter(l => byLevel[l].length).map(l => `- [${l.toUpperCase()} ${LEVEL_NAMES[l]} lessons](${siteUrl(`/${l}/`)}): ${byLevel[l].length} lessons`).join('\n')}

## Reference
- [English vocabulary A1-C1 with meanings](${siteUrl('/words/')}): ${words.length} words and phrases, each linked to the lesson that teaches it

## Latest lessons
${visible.slice(0, 40).map(e => `- [${cleanTitle(e.liveTitle || e.title)}](${siteUrl(e.page)}): CEFR ${e.level.toUpperCase()} ${SKILL_NAMES[e.skill]}`).join('\n')}
`);
  fs.writeFileSync(path.join(OUT, '404.html'), page({ title: 'Page not found', description: 'Page not found', canonical: siteUrl('/404.html'), body: `<h1>Page not found</h1><p><a href="${siteUrl('/')}">Go to all lessons</a></p>` }));
  fs.writeFileSync(path.join(OUT, '.nojekyll'), '');

  // IndexNow: Bing, Yandex, Seznam, Naver and Yep fetch this file to confirm the
  // key scripts/indexnow.js submits with. Bing's index is what ChatGPT Search
  // and Copilot answer from, so this is the fastest route into answer engines.
  if (SITE.indexNowKey) fs.writeFileSync(path.join(OUT, `${SITE.indexNowKey}.txt`), SITE.indexNowKey);

  // Atom feed of the newest lessons, for feed readers and aggregators.
  const iso = (d) => { const t = new Date(d || Date.now()); return isNaN(t) ? new Date().toISOString() : t.toISOString(); };
  fs.writeFileSync(path.join(OUT, 'feed.xml'), `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
<title>${esc(SITE_NAME)}</title>
<link href="${esc(siteUrl('/'))}"/>
<link rel="self" href="${esc(siteUrl('/feed.xml'))}"/>
<id>${esc(siteUrl('/'))}</id>
<updated>${iso(visible[0]?.date)}</updated>
${visible.slice(0, 50).map(e => `<entry><title>${esc(cleanTitle(e.liveTitle || e.title))}</title><link href="${esc(siteUrl(e.page))}"/><id>${esc(siteUrl(e.page))}</id><updated>${iso(e.date)}</updated><summary>${esc(`CEFR ${e.level.toUpperCase()} ${SKILL_NAMES[e.skill] || ''} lesson with video, word list, transcript and quiz.`)}</summary></entry>`).join('\n')}
</feed>
`);

  console.log(`site: ${visible.length} lesson pages (${visible.filter(e => e.lesson).length} with full lesson text), ${words.length} glossary words, ${sitemap.length} sitemap URLs -> _site/`);
}

main().catch(err => { console.error(err); process.exit(1); });
