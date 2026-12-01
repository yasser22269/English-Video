/**
 * The companion website: one indexable page per published lesson.
 *
 * Why it exists. In November 2026 Google web search was already the channel's
 * largest outside source (184 of 3,638 monthly views arrived as EXT_URL ·
 * Google Search) without a single page of our own to land on. A video is a
 * black box to a text index and to answer engines (Google AI Overviews,
 * ChatGPT, Perplexity): they cite pages, not MP4s. Every lesson already has the
 * text — vocabulary, transcript, quiz — so each one gets a page with that text
 * and structured data pointing back at the video.
 *
 * Page paths are derived from history fields known BEFORE upload, so the
 * video description can link to its own page at insert time.
 */
import fs from 'fs';
import path from 'path';
import { channel, paths } from './config.js';
import { slugify } from './schedule.js';

export const siteConfig = () => channel.site || {};
export const siteEnabled = () => Boolean(siteConfig().enabled && siteConfig().baseUrl);

/** /a2/describing-your-room-and-home-short-20261130.html */
export function lessonPagePath({ level, skill, topic, date }) {
  const day = String(date || '').slice(0, 10).replace(/-/g, '');
  return `/${level}/${slugify(topic)}-${skill}-${day}.html`;
}

export function siteUrl(p = '/') {
  const base = String(siteConfig().baseUrl || '').replace(/\/+$/, '');
  return `${base}${p.startsWith('/') ? p : `/${p}`}`;
}

export const LESSONS_DIR = path.join(paths.state, 'lessons');

/**
 * Keep the parts of a lesson a reader can use. lesson.json used to be written
 * into output/ and thrown away, which is why the back catalogue's pages can
 * only be built from video descriptions.
 */
export function saveLessonForSite(videoId, lesson, extra = {}) {
  if (!videoId || !lesson) return null;
  const keep = ['title', 'topic', 'level', 'skill', 'focus', 'hook', 'summary', 'words', 'passage', 'dialogue',
    'drills', 'questions', 'recap', 'quiz', 'glossary', 'key_phrases', 'shortFormat', 'searchTopic'];
  const out = { videoId, ...extra };
  for (const k of keep) if (lesson[k] != null) out[k] = lesson[k];
  fs.mkdirSync(LESSONS_DIR, { recursive: true });
  const file = path.join(LESSONS_DIR, `${videoId}.json`);
  fs.writeFileSync(file, JSON.stringify(out));
  return file;
}
