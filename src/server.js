// PASIYA YT SERVER: a small standalone Node server for Render that runs yt-dlp.
// The Vercel site (pasiya-ofc) forwards ONLY the YouTube APIs here. Everything else stays on Vercel.
//
//   POST /v1/youtube/download   { url, type: video|audio, quality? }   -> { platform, download:{ url ... }, qualities, audio }
//   POST /v1/youtube/quality    { url }                                -> every quality 144p ... 1080p (all WITH sound)
//   POST /v1/youtube/hd         { url }                                -> best quality + the full list
//   POST /v1/youtube/details    { url }                                -> title, channel, views ...
//   POST /v1/youtube/search     { query, limit }                       -> search results
//   GET  /dl?t=<signed token>                                          -> the actual file (made by yt-dlp + ffmpeg, streamed from here)
//   GET  /health
//
// Auth: header  x-api-key: <SHARED_SECRET>  on every /v1/* call (same header the Vercel site already sends).
// /dl links are signed (HMAC) and expire after 1 hour, so only links this server created can be opened.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';

const env = process.env;
const PORT = Number(env.PORT) || 10000;
const SECRET = String(env.SHARED_SECRET || '').trim();
const YTDLP = env.YTDLP_BIN || 'yt-dlp';
const MAX_CONCURRENT = Math.max(1, Number(env.MAX_CONCURRENT) || 2);
const MAX_MB = Math.max(10, Number(env.MAX_MB) || 300);
const MAX_HEIGHT = Math.max(144, Number(env.MAX_HEIGHT) || 1080);
const TOKEN_TTL_SEC = 3600;
const TMP_ROOT = path.join(os.tmpdir(), 'ytdl');
const publicUrl = () => String(env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');

if (!SECRET || SECRET.length < 12) {
  console.error('SHARED_SECRET is missing or too short (use 12+ random characters). Set it in Render > Environment.');
  if (!env.ALLOW_NO_SECRET) process.exit(1);
}

export class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

// ------------------------------------------------------------------ helpers
const send = (res, status, obj, headers = {}) => {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body), ...headers });
  res.end(body);
};
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const readBody = (req, limit = 20_000) => new Promise((resolve, reject) => {
  let n = 0; const chunks = [];
  req.on('data', (c) => { n += c.length; if (n > limit) { reject(new HttpError(413, 'Request too large.')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});
async function params(req, url) {
  const p = Object.fromEntries(url.searchParams);
  if (req.method === 'POST') {
    const raw = await readBody(req);
    if (raw.trim()) { try { Object.assign(p, JSON.parse(raw)); } catch { throw new HttpError(400, 'Body must be JSON.'); } }
  }
  return p;
}

export function ytId(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { throw new HttpError(400, 'url must be a full YouTube link (https://...).'); }
  const h = u.hostname.replace(/^(www|m|music)\./, '');
  if (!['youtube.com', 'youtu.be'].includes(h)) throw new HttpError(400, 'Only YouTube links are supported here.');
  const id = h === 'youtu.be' ? u.pathname.slice(1).split('/')[0] : u.searchParams.get('v') || u.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{11})/)?.[1];
  if (!/^[\w-]{11}$/.test(id || '')) throw new HttpError(400, 'Could not find a video id in this YouTube link.');
  return id;
}
const safeName = (s) => String(s || 'media').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80) || 'media';
const secs = (n) => Number(n) || 0;

// ------------------------------------------------------------------ signed download tokens
const KEY = crypto.createHash('sha256').update('dl-token:' + SECRET).digest();
export function makeToken(payload) {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SEC })).toString('base64url');
  return body + '.' + crypto.createHmac('sha256', KEY).update(body).digest('base64url');
}
export function readToken(t) {
  const [body, sig] = String(t || '').split('.');
  if (!body || !sig) throw new HttpError(403, 'Invalid download link.');
  const good = crypto.createHmac('sha256', KEY).update(body).digest('base64url');
  if (!safeEq(sig, good)) throw new HttpError(403, 'Invalid download link.');
  let p; try { p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { throw new HttpError(403, 'Invalid download link.'); }
  if (!p.exp || p.exp < Date.now() / 1000) throw new HttpError(410, 'This download link expired. Ask the API for a new one.');
  return p;
}
const dlUrl = (req, payload) => {
  const base = publicUrl() || `https://${req.headers.host}`;
  return `${base}/dl?t=${makeToken(payload)}`;
};

// ------------------------------------------------------------------ yt-dlp runner
let cookieMaster = null;
function loadCookies() {
  let txt = String(env.YOUTUBE_COOKIES || '').trim();
  if (!txt && env.YOUTUBE_COOKIES_B64) { try { txt = Buffer.from(String(env.YOUTUBE_COOKIES_B64).trim(), 'base64').toString('utf8'); } catch { txt = ''; } }
  if (!txt) return;
  txt = txt.replace(/\\n/g, '\n').replace(/\r\n?/g, '\n');
  if (!/\.youtube\.com|\.google\.com/.test(txt) || !/\t/.test(txt)) { console.error('YOUTUBE_COOKIES is not a valid Netscape cookies.txt. Ignoring it.'); return; }
  if (!/^# (Netscape )?HTTP Cookie File/.test(txt)) txt = '# Netscape HTTP Cookie File\n' + txt;
  fs.mkdirSync(TMP_ROOT, { recursive: true, mode: 0o700 });
  cookieMaster = path.join(TMP_ROOT, 'cookies.master');
  fs.writeFileSync(cookieMaster, txt + '\n', { mode: 0o600 });
  console.log('YouTube cookies loaded.');
}
// yt-dlp rewrites its cookie file, so each run gets its own fresh copy
const cookieCopy = () => {
  if (!cookieMaster) return null;
  const f = path.join(TMP_ROOT, 'ck-' + crypto.randomBytes(6).toString('hex'));
  fs.copyFileSync(cookieMaster, f); fs.chmodSync(f, 0o600);
  return f;
};
const baseArgs = (cookieFile) => [
  '--no-playlist', '--no-warnings', '--socket-timeout', '15', '--retries', '3',
  '--cache-dir', path.join(TMP_ROOT, 'cache'),
  '--js-runtimes', 'node:' + process.execPath, '--remote-components', 'ejs:github',
  ...(cookieFile ? ['--cookies', cookieFile] : []),
  ...String(env.YTDLP_ARGS || '').split(/\s+/).filter(Boolean)
];

function explain(stderr, usedCookies) {
  const msg = String(stderr || '');
  const lines = msg.split('\n').map((x) => x.trim()).filter(Boolean);
  const last = (lines.filter((x) => /^ERROR/i.test(x)).pop() || lines.pop() || '').replace(/^ERROR:\s*/i, '').replace(/^\[youtube\]\s*[\w-]{11}:\s*/i, '').slice(0, 220);
  if (/not a bot|Sign in to confirm (you|your)/i.test(msg) && !/age/i.test(last))
    return new HttpError(503, (usedCookies ? 'YouTube still asks for sign-in even with your cookies: they may be expired, export fresh ones.' : 'YouTube blocks this server IP ("confirm you are not a bot"). Add YOUTUBE_COOKIES_B64 in Render > Environment.') + ` [yt-dlp: ${last}]`);
  if (/Private video|removed by the uploader|has been terminated|does not exist|violating YouTube|Video unavailable/i.test(msg)) return new HttpError(404, `Video not found or not public. [yt-dlp: ${last}]`);
  if (/File is larger than max-filesize/i.test(msg)) return new HttpError(413, `This video is bigger than the ${MAX_MB} MB limit of this server. Pick a lower quality.`);
  if (/Requested format is not available/i.test(msg)) return new HttpError(404, 'That quality is not available for this video.');
  return new HttpError(503, `yt-dlp could not get this video: ${last || 'unknown error'}`);
}

function runJson(args, timeout = 40_000) {
  const ck = cookieCopy();
  return new Promise((resolve, reject) => {
    execFile(YTDLP, [...baseArgs(ck), ...args], { timeout, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (ck) fs.unlink(ck, () => {});
      if (err) {
        if (err.code === 'ENOENT') return reject(new HttpError(500, 'yt-dlp is not installed on this server.'));
        if (err.killed) return reject(new HttpError(504, 'yt-dlp took too long.'));
        return reject(explain(stderr, !!ck));
      }
      try { resolve(JSON.parse(stdout)); } catch { reject(new HttpError(503, 'yt-dlp returned unreadable data.')); }
    });
  });
}

// ------------------------------------------------------------------ video info (cached ~8 min, same-time calls share one run)
const infoCache = new Map(), infoJobs = new Map();
async function videoInfo(id) {
  const hit = infoCache.get(id);
  if (hit && hit.exp > Date.now()) return hit.v;
  if (infoJobs.has(id)) return infoJobs.get(id);
  const job = runJson(['-J', '--ignore-no-formats-error', 'https://www.youtube.com/watch?v=' + id])
    .then((v) => { if (infoCache.size > 200) infoCache.clear(); infoCache.set(id, { v, exp: Date.now() + 8 * 60_000 }); return v; })
    .finally(() => infoJobs.delete(id));
  infoJobs.set(id, job);
  return job;
}

// every height that really exists (with a video track), highest last, capped by MAX_HEIGHT
const WANTED = [144, 240, 360, 480, 720, 1080, 1440, 2160];
function listQualities(info) {
  const fm = (info.formats || []).filter((f) => f.vcodec && f.vcodec !== 'none' && f.height);
  const audioBest = (info.formats || []).filter((f) => (!f.vcodec || f.vcodec === 'none') && f.acodec && f.acodec !== 'none').sort((a, b) => (b.abr || 0) - (a.abr || 0))[0];
  const aSize = Number(audioBest?.filesize || audioBest?.filesize_approx) || 0;
  const out = [];
  for (const h of WANTED) {
    if (h > MAX_HEIGHT) continue;
    // YouTube also has odd heights (e.g. 360 = 358 for some wide videos): a format counts for the nearest wanted height below it
    const cands = fm.filter((f) => f.height >= h && f.height < (WANTED[WANTED.indexOf(h) + 1] || 99999)).sort((a, b) => (b.fps || 0) - (a.fps || 0) || (b.tbr || 0) - (a.tbr || 0));
    const f = cands[0]; if (!f) continue;
    const vs = Number(f.filesize || f.filesize_approx) || 0;
    out.push({ quality: h + 'p', height: h, fps: f.fps || null, mime: 'video/mp4', hasAudio: true, needsAudioMerge: false, filesize: vs ? vs + aSize : null });
  }
  return { qualities: out, audio: { quality: 'audio', mime: 'audio/mpeg', bitrate: Math.round((audioBest?.abr || 128) * 1000), filesize: aSize || null } };
}

// ------------------------------------------------------------------ API handlers (return plain objects, the router adds success:true)
const trim = (info) => ({ id: info.id, title: info.title || null });

async function download(req, p) {
  const id = ytId(p.url), type = p.type === 'audio' ? 'audio' : 'video';
  const want = parseInt(String(p.quality || '').replace(/\D/g, ''), 10) || 0;
  const info = await videoInfo(id);
  const { qualities, audio } = listQualities(info);
  let height = 0;
  if (type === 'video') {
    if (!qualities.length) throw new HttpError(404, 'No downloadable video qualities were found for this video.');
    if (want) {
      const q = qualities.find((x) => x.height === want);
      if (!q) throw new HttpError(404, `${want}p is not available for this video. Available: ${qualities.map((x) => x.quality).join(', ')}.`);
      height = q.height;
    } else height = Math.min(720, qualities[qualities.length - 1].height); // "best" default = up to 720p, keeps the free server fast. Ask quality=1080 for more.
  }
  const ext = type === 'audio' ? 'mp3' : 'mp4';
  const title = info.title || null;
  const sel = qualities.find((x) => x.height === height);
  const o = {
    platform: 'youtube',
    download: { title, filename: `${safeName(title)}.${ext}`, type, ext, filesize: type === 'audio' ? audio.filesize : sel?.filesize || null, url: dlUrl(req, { id, type, h: height, name: safeName(title) }), expiresInSec: TOKEN_TTL_SEC, ...(type === 'video' ? { quality: height + 'p', hasAudio: true, needsAudioMerge: false } : {}) },
    via: 'yt-dlp server'
  };
  if (type === 'video') { o.qualities = qualities.map((q) => ({ ...q, url: dlUrl(req, { id, type: 'video', h: q.height, name: safeName(title) }) })); o.audio = { ...audio, url: dlUrl(req, { id, type: 'audio', h: 0, name: safeName(title) }) }; }
  return o;
}

async function quality(req, p) {
  const id = ytId(p.url), info = await videoInfo(id), { qualities, audio } = listQualities(info), name = safeName(info.title);
  if (!qualities.length) throw new HttpError(404, 'No downloadable MP4 qualities were found for this video.');
  const missing = WANTED.filter((h) => h <= 1080 && !qualities.some((q) => q.height === h)).map((h) => h + 'p');
  return {
    platform: 'youtube', id, title: info.title || null, thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, via: 'yt-dlp server',
    qualities: qualities.map((q) => ({ ...q, url: dlUrl(req, { id, type: 'video', h: q.height, name }) })),
    audio: { ...audio, url: dlUrl(req, { id, type: 'audio', h: 0, name }) },
    ...(missing.length ? { unavailable: missing } : {}),
    note: 'Every file is merged on the server (video + sound), so all qualities play with sound. The first request of a link takes a few seconds while the server prepares the file.'
  };
}

async function hd(req, p) {
  const q = await quality(req, p), list = [...q.qualities].sort((a, b) => b.height - a.height);
  return { platform: 'youtube', title: q.title, best: list[0], qualities: list, bestAudio: q.audio, via: q.via,
    whatsappTip: 'WhatsApp recompresses every video sent as "Video" or posted as a Status. To keep the full quality, send the downloaded file as a DOCUMENT (paper-clip > Document) or share the link instead.' };
}

async function details(req, p) {
  const id = ytId(p.url), i = await videoInfo(id);
  return { platform: 'youtube', info: { id: i.id, title: i.title || null, description: i.description || null, uploader: i.uploader || i.channel || null, uploaderUrl: i.uploader_url || i.channel_url || null, duration: secs(i.duration), views: secs(i.view_count), likes: secs(i.like_count), webpageUrl: i.webpage_url || `https://www.youtube.com/watch?v=${id}`, thumbnail: i.thumbnail || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, platform: 'Youtube' } };
}

async function search(req, p) {
  const query = String(p.query || p.q || '').trim();
  if (!query || query.length > 200) throw new HttpError(400, 'query is required (max 200 characters).');
  const limit = Math.min(10, Math.max(1, parseInt(p.limit, 10) || 5));
  const j = await runJson(['-J', '--flat-playlist', `ytsearch${limit}:${query}`], 30_000);
  const rows = (j.entries || []).filter((e) => e?.id).slice(0, limit);
  if (!rows.length) throw new HttpError(502, 'YouTube did not return results right now. Try again shortly.');
  return { platform: 'youtube', query, results: rows.map((v, i) => ({ number: i + 1, id: v.id, title: v.title || 'Unknown title', url: 'https://www.youtube.com/watch?v=' + v.id, duration: secs(v.duration), uploader: v.uploader || v.channel || null, views: secs(v.view_count), published: null, thumbnail: v.thumbnails?.at(-1)?.url || `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg` })) };
}

const ROUTES = {
  '/v1/youtube/download': download, '/v1/youtube/quality': quality, '/v1/youtube/hd': hd,
  '/v1/youtube/details': details, '/v1/youtube/search': search
};

// ------------------------------------------------------------------ the actual file: /dl?t=...
let active = 0;
function formatSelector(type, h) {
  if (type === 'audio') return 'bestaudio[ext=m4a]/bestaudio/best';
  const c = `[height<=${h}]`;
  return `bv*${c}[ext=mp4]+ba[ext=m4a]/b${c}[ext=mp4]/bv*${c}+ba/b${c}/b`;
}
const rmrf = (d) => fs.rm(d, { recursive: true, force: true }, () => {});

async function serveFile(req, res, url) {
  const t = readToken(url.searchParams.get('t'));
  if (!/^[\w-]{11}$/.test(t.id || '')) throw new HttpError(403, 'Invalid download link.');
  const type = t.type === 'audio' ? 'audio' : 'video', h = Math.min(MAX_HEIGHT, Math.max(0, Number(t.h) || 0)) || 720;
  if (active >= MAX_CONCURRENT) { res.setHeader('Retry-After', '20'); throw new HttpError(503, 'Server is busy preparing other downloads. Try again in about 20 seconds.'); }
  active++;
  const dir = path.join(TMP_ROOT, 'job-' + crypto.randomBytes(8).toString('hex'));
  fs.mkdirSync(dir, { recursive: true });
  const ck = cookieCopy();
  let child, done = false;
  const finish = () => { if (done) return; done = true; active--; if (ck) fs.unlink(ck, () => {}); rmrf(dir); };
  res.on('close', () => { if (child && child.exitCode === null) child.kill('SIGKILL'); finish(); });
  try {
    const args = [...baseArgs(ck), '-f', formatSelector(type, h), '--max-filesize', MAX_MB + 'm', '--no-part', '--no-mtime', '-o', path.join(dir, 'out.%(ext)s'),
      ...(type === 'audio' ? ['-x', '--audio-format', 'mp3', '--audio-quality', '0'] : ['--merge-output-format', 'mp4']),
      'https://www.youtube.com/watch?v=' + t.id];
    let stderr = '';
    const code = await new Promise((resolve, reject) => {
      child = spawn(YTDLP, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new HttpError(504, 'Preparing the file took too long (limit 6 minutes). Try a lower quality.')); }, 6 * 60_000);
      child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
      child.on('error', (e) => { clearTimeout(timer); reject(e.code === 'ENOENT' ? new HttpError(500, 'yt-dlp is not installed on this server.') : e); });
      child.on('close', (c) => { clearTimeout(timer); resolve(c); });
    });
    const file = fs.readdirSync(dir).map((f) => path.join(dir, f)).find((f) => /\.(mp4|mp3|m4a|webm|mkv)$/i.test(f));
    if (code !== 0 || !file) throw explain(stderr, !!ck);
    const size = fs.statSync(file).size, ext = path.extname(file).slice(1).toLowerCase();
    const mime = { mp4: 'video/mp4', mp3: 'audio/mpeg', m4a: 'audio/mp4', webm: 'video/webm', mkv: 'video/x-matroska' }[ext] || 'application/octet-stream';
    const fname = `${safeName(t.name)}.${ext}`;
    res.writeHead(200, { 'Content-Type': mime, 'Content-Length': size, 'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="${fname.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(fname)}`, 'Access-Control-Allow-Origin': '*' });
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  } catch (e) { finish(); throw e; }
}

// ------------------------------------------------------------------ server
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  try {
    if (p === '/health' || p === '/ping') return send(res, 200, { ok: true, service: 'pasiya-yt-server', active, time: new Date().toISOString() });
    if (p === '/') return send(res, 200, { ok: true, service: 'pasiya-yt-server', endpoints: Object.keys(ROUTES) });
    if (p === '/dl' && (req.method === 'GET')) return await serveFile(req, res, url);
    const fn = ROUTES[p];
    if (fn) {
      if (req.method !== 'POST' && req.method !== 'GET') throw new HttpError(405, 'Use POST.');
      if (!safeEq(req.headers['x-api-key'] || '', SECRET)) throw new HttpError(401, 'Wrong or missing x-api-key.');
      const out = await fn(req, await params(req, url));
      return send(res, 200, { success: true, ...out });
    }
    throw new HttpError(404, 'Not found.');
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (!(e instanceof HttpError)) console.error(e?.stack || e);
    if (res.headersSent) return res.destroy();
    send(res, status, { success: false, error: e instanceof HttpError ? e.message : 'Unexpected error.' });
  }
});
server.requestTimeout = 0; server.headersTimeout = 30_000; server.keepAliveTimeout = 65_000;

// remove leftovers of crashed jobs
function sweep(all = false) {
  try {
    for (const f of fs.readdirSync(TMP_ROOT)) {
      if (!/^(job-|ck-)/.test(f)) continue;
      const fp = path.join(TMP_ROOT, f);
      if (all || Date.now() - fs.statSync(fp).mtimeMs > 30 * 60_000) rmrf(fp);
    }
  } catch { /* nothing to clean */ }
}

export function start() {
  fs.mkdirSync(TMP_ROOT, { recursive: true, mode: 0o700 });
  sweep(true); loadCookies();
  setInterval(sweep, 10 * 60_000).unref();
  server.listen(PORT, '0.0.0.0', () => console.log(`pasiya-yt-server on :${PORT}  (max ${MAX_CONCURRENT} parallel, ${MAX_MB} MB, up to ${MAX_HEIGHT}p)`));
  return server;
}
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) start();
