#!/usr/bin/env node
/**
 * Tell IndexNow engines (Bing, Yandex, Seznam, Naver, Yep) about new site pages.
 *
 *   node scripts/indexnow.js            # pages whose lastmod is within 3 days
 *   node scripts/indexnow.js --days 10
 *   node scripts/indexnow.js --all      # every URL in the sitemap (first run)
 *   node scripts/indexnow.js --dry
 *
 * Reads the LIVE sitemap, so it runs after the Pages deploy, never before:
 * engines fetch the key file and the URLs straight away and a 404 there wastes
 * the ping. Google does not take part in IndexNow (its sitemap ping was retired
 * in 2023); Search Console is the route for Google. Bing matters beyond Bing:
 * ChatGPT Search, Copilot and DuckDuckGo answer from its index.
 */
import fs from 'fs';

// Standalone on purpose (no npm deps): it runs in the Pages deploy job.
const SITE = JSON.parse(fs.readFileSync(new URL('../config/channel.json', import.meta.url), 'utf8')).site || {};
const siteConfig = () => SITE;
const siteUrl = (p = '/') => `${String(SITE.baseUrl || '').replace(/\/+$/, '')}${p.startsWith('/') ? p : `/${p}`}`;

const argv = process.argv.slice(2);
const ALL = argv.includes('--all');
const DRY = argv.includes('--dry');
const di = argv.indexOf('--days');
const DAYS = di !== -1 ? Number(argv[di + 1]) || 3 : 3;

const key = siteConfig().indexNowKey;
if (!key) { console.log('indexnow: no site.indexNowKey in config/channel.json — skipped'); process.exit(0); }

const base = siteUrl('/');
const host = new URL(base).host;
const keyLocation = siteUrl(`/${key}.txt`);

async function get(url) {
  const res = await fetch(url, { headers: { 'cache-control': 'no-cache' } });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.text();
}

const live = await get(keyLocation).then(t => t.trim()).catch(err => {
  console.log(`indexnow: cannot read ${keyLocation} (${err.cause?.code || err.message}) — skipped`);
  process.exit(0);
});
if (live !== key) { console.log(`indexnow: key file at ${keyLocation} is not live yet — skipped`); process.exit(0); }

const xml = await get(siteUrl('/sitemap.xml'));
const cutoff = Date.now() - DAYS * 86400e3;
const urls = [];
for (const m of xml.matchAll(/<url><loc>([^<]+)<\/loc>(?:<lastmod>([^<]+)<\/lastmod>)?/g)) {
  const loc = m[1].replace(/&amp;/g, '&');
  const t = m[2] ? Date.parse(m[2]) : NaN;
  if (ALL || isNaN(t) || t >= cutoff) urls.push(loc);
}
// Hub pages change with every new lesson.
for (const p of ['/', '/words/', '/feed.xml']) if (!urls.includes(siteUrl(p))) urls.push(siteUrl(p));

console.log(`indexnow: ${urls.length} URL(s)${ALL ? ' (all)' : ` changed in the last ${DAYS} day(s)`}`);
if (DRY) { urls.slice(0, 20).forEach(u => console.log(`  ${u}`)); process.exit(0); }

// One POST reaches every participating engine (they share submissions).
// 10,000 URLs per request is the protocol limit.
for (let i = 0; i < urls.length; i += 10000) {
  const res = await fetch('https://api.indexnow.org/indexnow', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ host, key, keyLocation, urlList: urls.slice(i, i + 10000) }),
  });
  const body = await res.text().catch(() => '');
  // 200 = accepted, 202 = accepted, key validation pending.
  console.log(`indexnow: HTTP ${res.status}${body ? ` ${body.slice(0, 200)}` : ''}`);
  if (res.status >= 400 && res.status !== 429) process.exitCode = 1;
}
