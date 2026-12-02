'use strict';

/**
 * Plasma & Controlled Fusion Daily — single-process Node.js 20 server.
 * Serves a static dashboard plus a JSON API backed by arXiv + RSS aggregation
 * with a 6-hour refresh cycle and a bundled offline snapshot fallback.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const { buildDataset } = require('./lib/sources');

const PORT = Number(process.env.PORT || 8000);
const HOST = '0.0.0.0';
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const SEED_FILE = path.join(ROOT, 'data', 'seed.json');
const TMP_DIR = path.join(process.env.TMPDIR || '/tmp', 'fusion-plasma-daily');
const CACHE_FILE = path.join(TMP_DIR, 'cache.json');

const TTL_MS = 6 * 60 * 60 * 1000; // refresh at most every 6 hours
const CACHE_TRUST_MS = 24 * 60 * 60 * 1000;

const state = {
  data: null,
  mode: 'seed',
  liveAt: 0,
  refreshing: false,
  lastError: null,
  lastAttemptAt: 0,
  retryTimer: null,
};

/* ----------------------------- bootstrap ----------------------------- */

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

function loadSeed() {
  const seed = readJson(SEED_FILE);
  if (seed && Array.isArray(seed.papers)) return seed;
  return null;
}

function loadCache() {
  const cache = readJson(CACHE_FILE);
  if (!cache || !cache.data || !Array.isArray(cache.data.papers)) return null;
  if (cache.data.schemaVersion !== 2) return null;
  if (Date.now() - (cache.savedAt || 0) > CACHE_TRUST_MS) return null;
  return cache;
}

function persist(data) {
  try {
    fs.mkdirSync(TMP_DIR, { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ savedAt: Date.now(), data }));
  } catch (err) {
    console.warn('[cache] write skipped:', err.message);
  }
}

/* ------------------------------ refresh ------------------------------ */

async function refresh(reason) {
  if (state.refreshing) return state;
  state.refreshing = true;
  state.lastAttemptAt = Date.now();
  try {
    const data = await buildDataset(state.data);
    const empty = data.news.length === 0 && data.papers.length === 0;
    if (empty) {
      state.lastError = '上游数据源暂时不可达，正在展示最近一次成功抓取的快照。';
    } else {
      state.data = data;
      state.mode = 'live';
      state.liveAt = Date.now();
      state.lastError = data.errors && data.errors.length
        ? `${data.errors.length} 个来源本次抓取失败${data.fallback && data.fallback.arxiv ? '，已保留上一次成功的 arXiv 论文' : ''}，稍后自动重试。`
        : null;
      persist(data);
      console.log(
        `[refresh:${reason}] ok news=${data.news.length} papers=${data.papers.length} errors=${(data.errors || []).length}`
      );
      if (data.errors && data.errors.length && !state.retryTimer) {
        state.retryTimer = setTimeout(() => {
          state.retryTimer = null;
          refresh('retry');
        }, 20 * 60 * 1000);
      }
    }
  } catch (err) {
    state.lastError = `刷新失败：${err.message}`;
    console.warn('[refresh] failed:', err.message);
  } finally {
    state.refreshing = false;
  }
  return state;
}

function isStale() {
  return Date.now() - state.liveAt > TTL_MS;
}

function boot() {
  const cache = loadCache();
  if (cache) {
    state.data = cache.data;
    state.mode = 'cache';
    state.liveAt = cache.savedAt || 0;
  } else {
    state.data = loadSeed() || {
      generatedAt: new Date().toISOString(),
      topics: [],
      sources: [],
      stats: { newsCount: 0, paperCount: 0 },
      news: [],
      papers: [],
      errors: [{ source: 'bootstrap', error: '暂无数据' }],
    };
    state.mode = 'seed';
  }
  // background refresh on startup
  setTimeout(() => refresh('startup'), 1500);
  setInterval(() => {
    if (isStale()) refresh('interval');
  }, 15 * 60 * 1000);
}

/* ------------------------------ http --------------------------------- */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function sendJson(req, res, payload, status = 200) {
  const body = Buffer.from(JSON.stringify(payload));
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  };
  if (String(req.headers['accept-encoding'] || '').includes('gzip') && body.length > 1024) {
    const gz = zlib.gzipSync(body);
    headers['Content-Encoding'] = 'gzip';
    headers['Content-Length'] = gz.length;
    res.writeHead(status, headers);
    res.end(req.method === 'HEAD' ? undefined : gz);
    return;
  }
  headers['Content-Length'] = body.length;
  res.writeHead(status, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

function apiPayload() {
  return {
    data: state.data,
    meta: {
      mode: state.mode,
      refreshing: state.refreshing,
      lastError: state.lastError,
      liveAt: state.liveAt ? new Date(state.liveAt).toISOString() : null,
      lastAttemptAt: state.lastAttemptAt ? new Date(state.lastAttemptAt).toISOString() : null,
      nextRefreshAt: state.liveAt
        ? new Date(state.liveAt + TTL_MS).toISOString()
        : null,
      now: new Date().toISOString(),
      ttlHours: TTL_MS / 3600000,
    },
  };
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  rel = decodeURIComponent(rel);
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      // SPA-ish fallback for unknown paths without extension
      if (!path.extname(rel)) return serveStatic(req, res, '/index.html');
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    };
    if (req.method === 'HEAD') {
      res.writeHead(200, headers).end();
      return;
    }
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (pathname === '/api/data') {
    sendJson(req, res, apiPayload());
    return;
  }

  if (pathname === '/api/refresh') {
    if (req.method !== 'POST' && req.method !== 'GET') {
      sendJson(req, res, { error: 'method not allowed' }, 405);
      return;
    }
    if (!state.refreshing) refresh('manual');
    sendJson(req, res, { ok: true, refreshing: true, meta: apiPayload().meta });
    return;
  }

  if (pathname === '/api/health') {
    sendJson(req, res, {
      ok: true,
      mode: state.mode,
      items: state.data ? (state.data.papers.length + state.data.news.length) : 0,
      uptime: Math.round(process.uptime()),
    });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end('Method Not Allowed');
    return;
  }

  serveStatic(req, res, pathname);
});

boot();

server.listen(PORT, HOST, () => {
  console.log(`Plasma & Fusion Daily listening on http://${HOST}:${PORT}`);
});

function shutdown(signal) {
  console.log(`[shutdown] ${signal}`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
