import fs from 'fs';
import path from 'path';
import { google } from 'googleapis';
import { env, paths, channel, translation } from './config.js';

const QUOTA_FILE = path.join(paths.state, 'quota.json');

const PLAYLIST_FILE = path.join(paths.state, 'playlists.json');

// YouTube Data API v3 costs, in quota units.
const COST = {
  videosInsert: 1600,
  thumbnailsSet: 50,
  playlistItemsInsert: 50,
  playlistsInsert: 50,
  playlistsList: 1,
  commentThreadsInsert: 50,
  captionsInsert: 400,
};
const DAILY_QUOTA = Number(process.env.YOUTUBE_DAILY_QUOTA || 10000);
// Quota resets at midnight Pacific Time. A fixed UTC-8 offset was an hour off
// for the whole of daylight saving (March to November), so ask for the zone.
const quotaDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());

function readQuota() {
  try {
    const data = JSON.parse(fs.readFileSync(QUOTA_FILE, 'utf8'));
    return data.day === quotaDay() ? data : { day: quotaDay(), used: 0 };
  } catch {
    return { day: quotaDay(), used: 0 };
  }
}

function spend(units, label) {
  const q = readQuota();
  q.used += units;
  q.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(QUOTA_FILE), { recursive: true });
  fs.writeFileSync(QUOTA_FILE, JSON.stringify(q, null, 2));
  console.log(`[youtube] quota ${q.used}/${DAILY_QUOTA} after ${label}`);
}

/** For one-off maintenance scripts that spend against the same daily budget. */
export function spendQuota(units, label) {
  spend(units, label);
}

export function quotaAvailable(units = COST.videosInsert + COST.thumbnailsSet) {
  const q = readQuota();
  return q.used + units <= DAILY_QUOTA;
}

export function quotaStatus() {
  const q = readQuota();
  return { ...q, limit: DAILY_QUOTA, remaining: DAILY_QUOTA - q.used };
}

function oauthClient() {
  const clean = (v) => (v || '').trim().replace(/^["']|["']$/g, '');
  const clientId = clean(env.ytClientId);
  const clientSecret = clean(env.ytClientSecret);
  const refreshToken = clean(env.ytRefreshToken);

  if (!clientId || !clientSecret) throw new Error('YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET are not set');
  if (!refreshToken) throw new Error('YOUTUBE_REFRESH_TOKEN is not set — run `npm run auth:youtube`');

  const client = new google.auth.OAuth2(clientId, clientSecret, 'http://localhost:8765/callback');
  client.setCredentials({ refresh_token: refreshToken });
  return client;
}

/** Fails fast, before any expensive generation, if the refresh token is dead. */
export async function verifyCredentials() {
  const auth = oauthClient();
  const { token } = await auth.getAccessToken();
  if (!token) throw new Error('Could not exchange the refresh token for an access token');
  return true;
}

export async function uploadVideo({ videoPath, thumbPath, title, description, tags, publishAt, localizations = {} }) {
  if (!quotaAvailable()) {
    const q = quotaStatus();
    throw new Error(`YouTube quota exhausted for ${q.day}: ${q.used}/${q.limit} units used. Try again after the Pacific-midnight reset.`);
  }

  const youtube = google.youtube({ version: 'v3', auth: oauthClient() });
  const privacy = publishAt ? 'private' : env.ytPrivacy;

  // Localised titles and descriptions ride along with the insert: a viewer
  // whose YouTube interface is in Portuguese or Hindi sees them, at no extra
  // quota cost.
  const hasLocalizations = Object.keys(localizations).length > 0;
  const res = await youtube.videos.insert({
    part: hasLocalizations ? ['snippet', 'status', 'localizations'] : ['snippet', 'status'],
    notifySubscribers: process.env.YOUTUBE_NOTIFY === '1',
    requestBody: {
      snippet: {
        title,
        description,
        tags,
        categoryId: channel.youtube.categoryId,
        defaultLanguage: channel.youtube.defaultLanguage,
        defaultAudioLanguage: 'en',
      },
      status: {
        privacyStatus: privacy,
        selfDeclaredMadeForKids: false,
        ...(publishAt ? { publishAt: new Date(publishAt).toISOString() } : {}),
      },
      ...(hasLocalizations ? { localizations } : {}),
    },
    media: { body: fs.createReadStream(videoPath) },
  });

  spend(COST.videosInsert, `upload "${title.slice(0, 40)}"`);
  const videoId = res.data.id;

  if (thumbPath && fs.existsSync(thumbPath)) {
    try {
      await youtube.thumbnails.set({ videoId, media: { body: fs.createReadStream(thumbPath) } });
      spend(COST.thumbnailsSet, 'thumbnail');
    } catch (err) {
      // Custom thumbnails need a verified channel; never fail a whole run over it.
      console.warn(`[youtube] thumbnail rejected — ${err.message}`);
    }
  }

  return { videoId, url: `https://www.youtube.com/watch?v=${videoId}` };
}

/**
 * Posting a question is best effort: old OAuth tokens may lack force-ssl.
 * Without that scope every call is a guaranteed 403 that still costs 50 units,
 * so the first permission error turns commenting off for the rest of the run.
 */
let commentsDisabled = false;
export async function postComment(videoId, text) {
  if (!videoId || !text || env.dryRun || commentsDisabled) return null;
  if (!quotaAvailable(COST.commentThreadsInsert)) {
    console.warn('[youtube] question comment skipped — quota exhausted');
    return null;
  }
  try {
    const youtube = google.youtube({ version: 'v3', auth: oauthClient() });
    // Reserve the request cost even when YouTube rejects permissions/comments.
    spend(COST.commentThreadsInsert, 'question comment');
    const res = await youtube.commentThreads.insert({
      part: ['snippet'], requestBody: { snippet: { videoId,
        topLevelComment: { snippet: { textOriginal: text } } } },
    });
    return res.data;
  } catch (err) {
    console.warn('[youtube] question comment skipped — ' + err.message);
    if (/insufficient|permission|forbidden|scope|disabled comments/i.test(err.message) || err.code === 403) {
      commentsDisabled = true;
      console.warn('[youtube] comments turned off for this run — re-run `npm run auth:youtube` to grant youtube.force-ssl');
    }
    return null;
  }
}

/**
 * Upload a hand-made caption track. YouTube indexes caption text for search,
 * an Arabic track lets Arabic-interface viewers find and follow the lesson, and
 * the uploaded English track replaces ASR guesses with the exact script. At
 * 400 units a track this is the most expensive call per byte, so callers spend
 * it only from what is left once the day's uploads are done. Needs force-ssl,
 * like comments: the first permission error turns it off for the run.
 */
let captionsDisabled = false;
const LANGUAGE_NAMES = { en: 'English', ar: 'العربية' };
export async function uploadCaption(videoId, file, language) {
  if (!videoId || env.dryRun || captionsDisabled || !fs.existsSync(file) || fs.statSync(file).size < 20) return null;
  if (!quotaAvailable(COST.captionsInsert)) return null;
  try {
    const youtube = google.youtube({ version: 'v3', auth: oauthClient() });
    spend(COST.captionsInsert, `captions ${language}`);
    const res = await youtube.captions.insert({
      part: ['snippet'],
      requestBody: { snippet: { videoId, language, name: LANGUAGE_NAMES[language] || language, isDraft: false } },
      media: { mimeType: 'application/octet-stream', body: fs.createReadStream(file) },
    });
    return res.data;
  } catch (err) {
    console.warn(`[youtube] ${language} captions skipped — ${err.message}`);
    if (/insufficient|permission|forbidden|scope/i.test(err.message) || err.code === 403) {
      captionsDisabled = true;
      console.warn('[youtube] caption uploads turned off for this run — re-run `npm run auth:youtube` to grant youtube.force-ssl');
    }
    return null;
  }
}

export const CAPTION_COST = COST.captionsInsert;

/* ── playlists ─────────────────────────────────────────────────────────────
 * A viewer who finishes a lesson either leaves or watches the next one, and a
 * playlist is what makes the second outcome the default. Two axes are worth
 * having: by level, because that is the course a learner is actually following,
 * and by skill, because "english listening practice" is what people search for.
 *
 * Ids are cached in state/playlists.json and committed, so the 50-unit create
 * happens once per playlist in the channel's lifetime, not once per day.
 */

function readPlaylistCache() {
  try {
    return JSON.parse(fs.readFileSync(PLAYLIST_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writePlaylistCache(cache) {
  fs.mkdirSync(path.dirname(PLAYLIST_FILE), { recursive: true });
  fs.writeFileSync(PLAYLIST_FILE, JSON.stringify(cache, null, 2));
}

/**
 * The playlists a given lesson belongs to, as { key, title, description }.
 * Keys are stable strings — renaming a playlist on YouTube must not orphan it.
 */
export function playlistsFor(lesson, { levelConfig, skillConfig }) {
  const cfg = channel.youtube.playlists || {};
  const out = [];

  if (lesson.skill === 'short') {
    return cfg.shorts ? [{ key: 'shorts', title: '3 Words a Day (Shorts)',
      description: 'English words with pictures, pronunciation and examples. Two Shorts a day.' }] : [];
  }
  if (cfg.byLevel !== false) {
    const lvl = levelConfig(lesson.level);
    const name = lvl.label.split('·')[1]?.trim() || lvl.label;
    out.push({
      key: `level:${lesson.level}`,
      title: (lvl.playlistTitle || `${name} English (${lesson.level.toUpperCase()}) — One Lesson Every Day`).slice(0, 150),
      description:
        `Every ${lvl.label} lesson from ${channel.channelName}, in the order it was published.\n\n` +
        `Four skills on a rotating cycle: speaking, vocabulary, reading and listening. ` +
        `One new lesson every day, with English captions and ${translation.name} translation on screen.\n\n` +
        `Start at the beginning and work forward — the vocabulary builds on itself.`,
    });
  }

  // A Short joins its level's playlist only: there is no "Shorts" skill course,
  // and one playlist add is 50 units a Short does not need to spend twice.
  if (cfg.bySkill !== false && lesson.skill !== 'short') {
    const skl = skillConfig(lesson.skill);
    out.push({
      key: `skill:${lesson.skill}`,
      title: (skl.playlistTitle || `English ${skl.label} — Every Level, Every Day`).slice(0, 150),
      description:
        `Every ${skl.label.toLowerCase()} lesson from ${channel.channelName}, across all five CEFR levels ` +
        `from A1 beginner to C1 advanced.\n\n` +
        `Pick the level that matches you — the level is in every title.`,
    });
  }

  return out;
}

/**
 * Resolve a playlist id, creating the playlist the first time.
 * Before creating, the channel's existing playlists are checked by title, so a
 * lost state file re-adopts the real playlists instead of making duplicates.
 */
async function ensurePlaylist(youtube, { key, title, description }) {
  const cache = readPlaylistCache();
  if (cache[key]?.id) return cache[key].id;

  let existingId = null;
  try {
    const res = await youtube.playlists.list({ part: ['id', 'snippet'], mine: true, maxResults: 50 });
    spend(COST.playlistsList, 'playlists.list');
    existingId = res.data.items?.find(p => p.snippet?.title === title)?.id || null;
  } catch (err) {
    console.warn(`[youtube] could not list playlists — ${err.message}`);
  }

  let id = existingId;
  if (!id) {
    if (!quotaAvailable(COST.playlistsInsert)) throw new Error('not enough quota to create a playlist');
    const res = await youtube.playlists.insert({
      part: ['snippet', 'status'],
      requestBody: {
        snippet: { title, description, defaultLanguage: channel.youtube.defaultLanguage },
        status: { privacyStatus: 'public' },
      },
    });
    spend(COST.playlistsInsert, `create playlist "${title.slice(0, 40)}"`);
    id = res.data.id;
  }

  const next = readPlaylistCache();
  next[key] = { id, title, createdAt: new Date().toISOString() };
  writePlaylistCache(next);
  return id;
}

/** Public playlist URL, for cross-linking from a video description. */
export function playlistUrl(id) {
  return `https://www.youtube.com/playlist?list=${id}`;
}

/**
 * Resolve every playlist this lesson belongs to, before the upload, so their
 * URLs can go into the description. Returns [] rather than throwing: a playlist
 * problem must never cost us the video itself.
 */
export async function resolvePlaylists(specs) {
  if (!specs.length || env.dryRun) return [];
  const youtube = google.youtube({ version: 'v3', auth: oauthClient() });
  const out = [];
  for (const spec of specs) {
    try {
      out.push({ ...spec, id: await ensurePlaylist(youtube, spec) });
    } catch (err) {
      console.warn(`[youtube] playlist "${spec.title}" unavailable — ${err.message}`);
    }
  }
  return out;
}

export async function addToPlaylists(videoId, playlists) {
  const added = [];
  if (!videoId || !playlists?.length) return added;

  const youtube = google.youtube({ version: 'v3', auth: oauthClient() });
  for (const pl of playlists) {
    if (!quotaAvailable(COST.playlistItemsInsert)) {
      console.warn(`[youtube] skipping playlist "${pl.title}" — quota exhausted`);
      continue;
    }
    try {
      await youtube.playlistItems.insert({
        part: ['snippet'],
        requestBody: { snippet: { playlistId: pl.id, resourceId: { kind: 'youtube#video', videoId } } },
      });
      spend(COST.playlistItemsInsert, `playlist "${pl.title.slice(0, 30)}"`);
      added.push(pl);
    } catch (err) {
      console.warn(`[youtube] could not add to "${pl.title}" — ${err.message}`);
    }
  }
  return added;
}

export { COST };
