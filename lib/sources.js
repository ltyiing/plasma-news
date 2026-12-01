'use strict';

/**
 * Data layer for the Plasma & Controlled Fusion Daily digest.
 * Pure Node.js (no external dependencies) so the deployment artifact stays trivial.
 */

const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const zlib = require('node:zlib');

const USER_AGENT =
  'Mozilla/5.0 (compatible; FusionPlasmaDaily/1.0; +https://arxiv.org/help/api) digest-bot';

const REQUEST_TIMEOUT_MS = 20000;

/* ------------------------------------------------------------------ */
/* HTTP helper: node:http/https with optional CONNECT proxy support    */
/* ------------------------------------------------------------------ */

function proxyFor(protocol) {
  if (protocol !== 'https:') return '';
  return process.env.HTTPS_PROXY || process.env.https_proxy || '';
}

function decodeBody(buffer, encoding) {
  const enc = String(encoding || '').toLowerCase();
  try {
    if (enc.includes('gzip')) return zlib.gunzipSync(buffer).toString('utf8');
    if (enc.includes('deflate')) return zlib.inflateSync(buffer).toString('utf8');
    if (enc.includes('br')) return zlib.brotliDecompressSync(buffer).toString('utf8');
  } catch (_) {
    /* fall through to raw */
  }
  return buffer.toString('utf8');
}

function requestDirect(urlObj) {
  return new Promise((resolve, reject) => {
    const mod = urlObj.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        protocol: urlObj.protocol,
        hostname: urlObj.hostname,
        port: urlObj.port || (urlObj.protocol === 'https:' ? 443 : 80),
        path: urlObj.pathname + urlObj.search,
        method: 'GET',
        headers: {
          'User-Agent': USER_AGENT,
          Accept: '*/*',
          'Accept-Encoding': 'gzip, deflate',
          'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8',
        },
        servername: urlObj.hostname,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: decodeBody(Buffer.concat(chunks), res.headers['content-encoding']),
          })
        );
      }
    );
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    req.end();
  });
}

function requestViaProxy(urlObj, proxyStr) {
  return new Promise((resolve, reject) => {
    const proxy = new URL(proxyStr);
    const targetPort = urlObj.port || 443;
    const connectReq = http.request({
      host: proxy.hostname,
      port: proxy.port || 80,
      method: 'CONNECT',
      path: `${urlObj.hostname}:${targetPort}`,
      headers: {
        Host: `${urlObj.hostname}:${targetPort}`,
        'User-Agent': USER_AGENT,
      },
    });
    connectReq.setTimeout(REQUEST_TIMEOUT_MS, () => connectReq.destroy(new Error('proxy timeout')));
    connectReq.on('error', reject);
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`proxy CONNECT failed: ${res.statusCode}`));
        return;
      }
      const req = https.request(
        {
          method: 'GET',
          path: urlObj.pathname + urlObj.search,
          headers: {
            Host: urlObj.hostname,
            'User-Agent': USER_AGENT,
            Accept: '*/*',
            'Accept-Encoding': 'gzip, deflate',
          },
          createConnection: () =>
            tls.connect({ socket, servername: urlObj.hostname }),
        },
        (r) => {
          const chunks = [];
          r.on('data', (c) => chunks.push(c));
          r.on('end', () =>
            resolve({
              status: r.statusCode,
              headers: r.headers,
              body: decodeBody(Buffer.concat(chunks), r.headers['content-encoding']),
            })
          );
        }
      );
      req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error('request timeout')));
      req.on('error', reject);
      req.end();
    });
    connectReq.end();
  });
}

async function httpGet(urlStr, redirects = 3) {
  const urlObj = new URL(urlStr);
  const proxy = proxyFor(urlObj.protocol);
  const res = proxy ? await requestViaProxy(urlObj, proxy) : await requestDirect(urlObj);

  if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location && redirects > 0) {
    const next = new URL(res.headers.location, urlObj).toString();
    return httpGet(next, redirects - 1);
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`HTTP ${res.status} for ${urlObj.hostname}${urlObj.pathname}`);
  }
  return res.body;
}

/* ------------------------------------------------------------------ */
/* Text utilities                                                      */
/* ------------------------------------------------------------------ */

function decodeEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => safeFromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeFromCodePoint(parseInt(d, 10)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function safeFromCodePoint(n) {
  try {
    return Number.isFinite(n) ? String.fromCodePoint(n) : '';
  } catch (_) {
    return '';
  }
}

function stripHtml(str) {
  return decodeEntities(String(str || ''))
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function clampText(str, max) {
  const s = stripHtml(str);
  if (s.length <= max) return s;
  return s.slice(0, max).replace(/[\s,;:.\-]+$/, '') + '…';
}

function tag(xml, name) {
  const re = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i');
  const m = xml.match(re);
  return m ? decodeEntities(m[1]).trim() : '';
}

function tagAll(xml, name) {
  const re = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'gi');
  const out = [];
  let m;
  while ((m = re.exec(xml)) !== null) out.push(decodeEntities(m[1]).trim());
  return out;
}

function toIsoDate(input) {
  if (!input) return '';
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString();
}

function dayKey(iso) {
  return iso ? iso.slice(0, 10) : '';
}

/* ------------------------------------------------------------------ */
/* Topic taxonomy                                                      */
/* ------------------------------------------------------------------ */

const TOPICS = [
  { id: 'magnetic', label: '磁约束聚变', color: '#22d3ee' },
  { id: 'inertial', label: '惯性约束聚变', color: '#f472b6' },
  { id: 'material', label: '材料与部件', color: '#34d399' },
  { id: 'diagnostic', label: '诊断与智能算法', color: '#fbbf24' },
  { id: 'industry', label: '产业与政策', color: '#fb7185' },
  { id: 'plasma', label: '等离子体物理', color: '#a78bfa' },
  { id: 'other', label: '其他相关', color: '#94a3b8' },
];

const TOPIC_PATTERNS = [
  [
    'magnetic',
    /(tokamak|stellarator|magnetic confinement|divertor|h-mode|spherical tokamak|\biter\b|\bjet\b|\beast\b|kstar|wendelstein|\bASDEX\b|DIII-D|SPARC|CFETR|DEMO\b|magnetic island|plasma disruption|tritium breeding|aspect ratio|solenoid|scrape-off layer)/i,
  ],
  [
    'inertial',
    /(inertial confinement|\bICF\b|laser fusion|national ignition facility|\bNIF\b|hohlraum|implosion|\bZ-pinch|laser-plasma|direct drive|indirect drive|ignition|burn wave|fuel capsule)/i,
  ],
  [
    'material',
    /(tungsten|first wall|blanket|breeding blanket|structural material|superconducting magnet|high-temperature superconductor|\bHTS\b|REBCO|neutron irradiation|helium bubble|plasma-facing|erosion|retention|beryllium|liquid metal|PbLi|LiPb|irradiation damage|composite)/i,
  ],
  [
    'diagnostic',
    /(machine learning|deep learning|neural network|surrogate model|foundation model|\bAI\b|tomography|spectroscopy|bolometer|interferometer|Bayesian inference|data-driven|reinforcement learning|digital twin|forecasting|diagnostic)/i,
  ],
  [
    'industry',
    /(investment|funding|startup|venture|commercial fusion|public-private|policy|government|regulation|roadmap|private sector|supply chain|licensing|deployment strategy|market|company)/i,
  ],
  [
    'plasma',
    /(plasma|gyrokinetic|\bMHD\b|magnetohydrodynamic|turbulence|reconnection|sheath|Langmuir|kinetic theory|thermal transport|instability|wave propagation|electromagnetic|ion temperature gradient|zonal flow|warm dense matter)/i,
  ],
];

const RELEVANCE_RE =
  /(fusion|plasma|tokamak|stellarator|thermonuclear|inertial confinement|magnetic confinement|tritium|deuterium|divertor|h-mode|z-pinch|gyrokinetic|magnetohydrodynamic|\bMHD\b|Langmuir|sheath|hohlraum|implosion|ignition|\bITER\b|\bEAST\b|KSTAR|Wendelstein|\bSPARC\b|\bCFETR\b|first wall|breeding blanket)/i;

function classifyTopics(text) {
  const s = String(text || '');
  const found = [];
  for (const [id, re] of TOPIC_PATTERNS) {
    if (re.test(s)) found.push(id);
  }
  if (found.length === 0) found.push('other');
  return found;
}

/* ------------------------------------------------------------------ */
/* News sources (RSS)                                                  */
/* ------------------------------------------------------------------ */

const NEWS_SOURCES = [
  {
    id: 'mit',
    name: 'MIT News · Fusion',
    short: 'MIT News',
    url: 'https://news.mit.edu/rss/topic/fusion',
    filter: true,
  },
  {
    id: 'fia',
    name: 'Fusion Industry Association',
    short: 'FIA',
    url: 'https://www.fusionindustryassociation.org/feed/',
    filter: true,
  },
  {
    id: 'phys',
    name: 'Phys.org · Plasma Physics',
    short: 'Phys.org',
    url: 'https://phys.org/rss-feed/physics-news/plasma-physics/',
    filter: true,
  },
  {
    id: 'sd',
    name: 'ScienceDaily · Matter & Energy',
    short: 'ScienceDaily',
    url: 'https://www.sciencedaily.com/rss/matter_energy.xml',
    filter: true,
  },
  {
    id: 'wnn',
    name: 'World Nuclear News',
    short: 'WNN',
    url: 'https://www.world-nuclear-news.org/rss',
    filter: true,
  },
  {
    id: 'nature',
    name: 'Nature · Plasma Physics',
    short: 'Nature',
    url: 'https://www.nature.com/subjects/plasma-physics.rss',
    filter: true,
  },
];

function parseRss(xml, source) {
  const items = [];
  const blocks = xml.split(/<item[\s>]/i).slice(1);
  for (const block of blocks) {
    const title = clampText(tag(block, 'title'), 300);
    let link = tag(block, 'link') || tag(block, 'guid');
    if (!link) {
      const m = block.match(/<link[^>]+href="([^"]+)"/i);
      if (m) link = decodeEntities(m[1]);
    }
    const desc = tag(block, 'description') || tag(block, 'content:encoded');
    const pub = tag(block, 'pubDate') || tag(block, 'dc:date') || tag(block, 'published');
    if (!title || !link) continue;
    const summary = clampText(desc, 320);
    if (source.filter && !RELEVANCE_RE.test(`${title} ${summary}`)) continue;
    items.push({
      id: `${source.id}-${hash(link)}`,
      title,
      summary: summary || '点击查看原文了解详情。',
      url: link.split('?utm_')[0],
      source: source.short,
      sourceName: source.name,
      sourceId: source.id,
      lang: 'en',
      publishedAt: toIsoDate(pub),
      date: dayKey(toIsoDate(pub)),
      topics: classifyTopics(`${title} ${summary}`),
    });
  }
  return items;
}

function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

async function fetchNews() {
  const jobs = NEWS_SOURCES.map(async (source) => {
    try {
      const xml = await httpGet(source.url);
      return { source, items: parseRss(xml, source) };
    } catch (err) {
      return { source, items: [], error: err.message };
    }
  });
  const results = await Promise.all(jobs);
  const news = [];
  const errors = [];
  for (const r of results) {
    if (r.error) errors.push({ source: r.source.short, error: r.error });
    news.push(...r.items);
  }
  news.sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || ''));
  return {
    news: news.filter((n) => withinDays(n.publishedAt, WINDOW_DAYS_NEWS)).slice(0, 90),
    errors,
  };
}

/* ------------------------------------------------------------------ */
/* arXiv papers                                                        */
/* ------------------------------------------------------------------ */

const ARXIV_QUERIES = [
  { q: 'cat:physics.plasm-ph', n: 200 },
  { q: 'all:tokamak', n: 60 },
  { q: 'all:stellarator', n: 60 },
  { q: 'all:"inertial confinement fusion"', n: 60 },
  { q: 'all:"magnetic confinement"', n: 60 },
  { q: 'all:"fusion reactor"', n: 60 },
];

const MAX_PAPERS = 240;
const WINDOW_DAYS_NEWS = 200;
const WINDOW_DAYS_PAPERS = 150;

function withinDays(iso, days) {
  if (!iso) return false;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return false;
  return Date.now() - t <= days * 86400000;
}

function isRelevantPaper(p) {
  if (p.primaryCategory === 'physics.plasm-ph') return true;
  if ((p.categories || []).includes('physics.plasm-ph')) return true;
  const text = `${p.title} ${p.abstract} ${p.comment || ''} ${(p.categories || []).join(' ')}`;
  return RELEVANCE_RE.test(text);
}

const ARXIV_BASE = 'https://export.arxiv.org/api/query';

function arxivUrl(query, max) {
  const params = new URLSearchParams({
    search_query: query,
    start: '0',
    max_results: String(max),
    sortBy: 'submittedDate',
    sortOrder: 'descending',
  });
  return `${ARXIV_BASE}?${params.toString()}`;
}

function parseArxiv(xml) {
  const papers = [];
  const entries = xml.split(/<entry[\s>]/i).slice(1);
  for (const entry of entries) {
    const idUrl = tag(entry, 'id');
    const m = idUrl.match(/abs\/([0-9.]+v?\d*)/);
    if (!m) continue;
    const arxivId = m[1].replace(/v\d+$/, '');
    const versionMatch = idUrl.match(/abs\/[0-9.]*v(\d+)/);
    const title = clampText(tag(entry, 'title'), 400).replace(/\s+/g, ' ');
    const abstract = clampText(tag(entry, 'summary'), 900);
    const published = toIsoDate(tag(entry, 'published') || tag(entry, 'updated'));
    const authors = tagAll(entry, 'name').map((a) => a.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const primary = (entry.match(/<arxiv:primary_category[^>]*term="([^"]+)"/i) || [])[1] || '';
    const categories = Array.from(
      new Set(
        Array.from(entry.matchAll(/<category[^>]*term="([^"]+)"/gi)).map((x) => x[1])
      )
    );
    const doi = tag(entry, 'arxiv:doi') || tag(entry, 'doi');
    const journalRef = tag(entry, 'arxiv:journal_ref') || tag(entry, 'journal_ref');
    const comment = tag(entry, 'arxiv:comment') || tag(entry, 'comment');
    if (!title) continue;
    const paper = {
      id: `arxiv-${arxivId.replace(/[^0-9.]/g, '')}-${hash(arxivId)}`,
      arxivId,
      version: versionMatch ? Number(versionMatch[1]) : 1,
      title,
      abstract,
      authors,
      authorLine: formatAuthors(authors),
      publishedAt: published,
      date: dayKey(published),
      year: published.slice(0, 4),
      primaryCategory: primary,
      categories,
      doi,
      journalRef,
      comment,
      url: `https://arxiv.org/abs/${arxivId}`,
      pdfUrl: `https://arxiv.org/pdf/${arxivId}`,
      source: 'arXiv',
      sourceName: 'arXiv preprint',
      sourceId: 'arxiv',
      lang: 'en',
      topics: classifyTopics(`${title} ${abstract} ${comment}`),
    };
    paper.bibtex = toBibtex(paper);
    papers.push(paper);
  }
  return papers;
}

function formatAuthors(authors) {
  if (!authors || authors.length === 0) return '未知作者';
  if (authors.length <= 3) return authors.join(', ');
  return `${authors.slice(0, 3).join(', ')} 等 ${authors.length} 位作者`;
}

const BIB_STOP = new Set(['a', 'an', 'the', 'on', 'of', 'for', 'in', 'to', 'and', 'with', 'from']);

function bibKeyFor(paper) {
  const first = (paper.authors && paper.authors[0]) || 'anonymous';
  const surname = first.split(/[\s,]+/).filter(Boolean).pop().toLowerCase().replace(/[^a-z]/g, '') || 'anon';
  const word =
    (paper.title || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w && !BIB_STOP.has(w))[0] || 'paper';
  return `${surname}${paper.year || 'n' }${word}`;
}

function texEscape(str) {
  return String(str || '').replace(/([&%#_])/g, '\\$1');
}

function toBibtex(paper) {
  const key = bibKeyFor(paper);
  const authors = (paper.authors || []).join(' and ') || 'Unknown';
  const lines = [];
  const isArticle = Boolean(paper.journalRef);
  lines.push(`@${isArticle ? 'article' : 'misc'}{${key},`);
  lines.push(`  title        = {{${texEscape(paper.title)}}},`);
  lines.push(`  author       = {${texEscape(authors)}},`);
  lines.push(`  year         = {${paper.year || ''}},`);
  if (isArticle) {
    lines.push(`  journal      = {${texEscape(paper.journalRef)}},`);
  } else {
    lines.push(`  howpublished = {arXiv preprint},`);
  }
  lines.push(`  eprint       = {${paper.arxivId}},`);
  lines.push(`  archivePrefix= {arXiv},`);
  if (paper.primaryCategory) lines.push(`  primaryClass = {${paper.primaryCategory}},`);
  if (paper.doi) lines.push(`  doi          = {${texEscape(paper.doi)}},`);
  lines.push(`  url          = {${paper.url}},`);
  if (paper.abstract) lines.push(`  abstract     = {{${texEscape(paper.abstract)}}},`);
  lines.push(
    `  note         = {arXiv:${paper.arxivId} [${paper.primaryCategory || 'physics.plasm-ph'}]}`
  );
  lines.push('}');
  return lines.join('\n');
}

async function fetchPapers() {
  const errors = [];
  const batches = await Promise.all(
    ARXIV_QUERIES.map(async ({ q, n }) => {
      try {
        return parseArxiv(await httpGet(arxivUrl(q, n)));
      } catch (err) {
        errors.push({ source: 'arXiv', error: err.message });
        return [];
      }
    })
  );
  const seen = new Set();
  const papers = [];
  for (const p of batches.flat()) {
    if (seen.has(p.arxivId)) continue;
    seen.add(p.arxivId);
    if (!withinDays(p.publishedAt, WINDOW_DAYS_PAPERS)) continue;
    if (!isRelevantPaper(p)) continue;
    papers.push(p);
  }
  papers.sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || ''));

  // ensure unique bib keys
  const keyCount = new Map();
  for (const p of papers) {
    const base = bibKeyFor(p);
    const n = (keyCount.get(base) || 0) + 1;
    keyCount.set(base, n);
    if (n > 1) {
      p.bibtex = p.bibtex.replace(new RegExp(`\\{${base},`), `{${base}${n},`);
    }
  }
  return { papers: papers.slice(0, MAX_PAPERS), errors };
}

/* ------------------------------------------------------------------ */
/* Aggregate dataset                                                   */
/* ------------------------------------------------------------------ */

function buildStats(news, papers) {
  const byTopic = {};
  for (const t of TOPICS) byTopic[t.id] = { news: 0, papers: 0, total: 0 };
  for (const n of news) for (const t of n.topics) if (byTopic[t]) byTopic[t].news++;
  for (const p of papers) for (const t of p.topics) if (byTopic[t]) byTopic[t].papers++;
  for (const t of TOPICS) byTopic[t.id].total = byTopic[t.id].news + byTopic[t.id].papers;

  const bySource = {};
  for (const n of news) bySource[n.sourceId] = (bySource[n.sourceId] || 0) + 1;
  bySource.arxiv = papers.length;

  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  const weekAgo = new Date(Date.now() + 8 * 3600000 - 7 * 86400000).toISOString().slice(0, 10);
  const countSince = (arr, from) => arr.filter((x) => x.date >= from).length;

  const dates = [...news, ...papers].map((x) => x.date).filter(Boolean).sort();

  return {
    newsCount: news.length,
    paperCount: papers.length,
    total: news.length + papers.length,
    todayNews: news.filter((x) => x.date === today).length,
    todayPapers: papers.filter((x) => x.date === today).length,
    weekNews: countSince(news, weekAgo),
    weekPapers: countSince(papers, weekAgo),
    earliest: dates[0] || '',
    latest: dates[dates.length - 1] || '',
    byTopic,
    bySource,
  };
}

async function buildDataset() {
  const startedAt = new Date().toISOString();
  const [newsRes, paperRes] = await Promise.all([fetchNews(), fetchPapers()]);
  const stats = buildStats(newsRes.news, paperRes.papers);
  return {
    schemaVersion: 1,
    generatedAt: startedAt,
    timezone: 'Asia/Shanghai',
    topics: TOPICS,
    sources: NEWS_SOURCES.map((s) => ({ id: s.id, name: s.name, short: s.short, url: s.url })),
    stats,
    news: newsRes.news,
    papers: paperRes.papers,
    errors: [...newsRes.errors, ...paperRes.errors],
  };
}

module.exports = {
  buildDataset,
  httpGet,
  TOPICS,
  NEWS_SOURCES,
  classifyTopics,
  toBibtex,
  parseRss,
  parseArxiv,
};
