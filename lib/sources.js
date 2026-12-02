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
  if (protocol === 'https:') {
    return process.env.HTTPS_PROXY || process.env.https_proxy || '';
  }
  if (protocol === 'http:') {
    return process.env.HTTP_PROXY || process.env.http_proxy || '';
  }
  return '';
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

function collectResponse(res) {
  return new Promise((resolve) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () =>
      resolve({
        status: res.statusCode,
        headers: res.headers,
        body: decodeBody(Buffer.concat(chunks), res.headers['content-encoding']),
      })
    );
  });
}

function requestViaProxy(urlObj, proxyStr) {
  const proxy = new URL(proxyStr);

  // plain HTTP through an HTTP proxy: use absolute-URI request form
  if (urlObj.protocol === 'http:') {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: proxy.hostname,
        port: proxy.port || 80,
        method: 'GET',
        path: urlObj.toString(),
        headers: {
          Host: urlObj.host,
          'User-Agent': USER_AGENT,
          Accept: '*/*',
          'Accept-Encoding': 'gzip, deflate',
        },
      });
      req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error('request timeout')));
      req.on('error', reject);
      req.on('response', (res) => collectResponse(res).then(resolve, reject));
      req.end();
    });
  }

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
    /(tokamak|stellarator|magnetic confinement|divertor|h-mode|spherical tokamak|\biter\b|\bjet\b|\beast\b|kstar|wendelstein|\bASDEX\b|DIII-D|SPARC|CFETR|DEMO\b|magnetic island|plasma disruption|tritium breeding|aspect ratio|solenoid|scrape-off layer|托卡马克|仿星器|磁约束|偏滤器|东方超环|HL-2A|HL-3|全超导)/i,
  ],
  [
    'inertial',
    /(inertial confinement|\bICF\b|laser fusion|national ignition facility|\bNIF\b|hohlraum|implosion|\bZ-pinch|laser-plasma|direct drive|indirect drive|ignition|burn wave|fuel capsule|惯性约束|激光聚变|Z箍缩|靶丸|点火)/i,
  ],
  [
    'material',
    /(tungsten|first wall|blanket|breeding blanket|structural material|superconducting magnet|high-temperature superconductor|\bHTS\b|REBCO|neutron irradiation|helium bubble|plasma-facing|erosion|retention|beryllium|liquid metal|PbLi|LiPb|irradiation damage|composite|第一壁|包层|氘氚|氚|面向等离子体材料|钨|辐照|超导磁体)/i,
  ],
  [
    'diagnostic',
    /(machine learning|deep learning|neural network|surrogate model|foundation model|\bAI\b|tomography|spectroscopy|bolometer|interferometer|Bayesian inference|data-driven|reinforcement learning|digital twin|forecasting|diagnostic|人工智能|机器学习|深度学习|诊断|数字孪生|数据驱动)/i,
  ],
  [
    'industry',
    /(investment|funding|startup|venture|commercial fusion|public-private|policy|government|regulation|roadmap|private sector|supply chain|licensing|deployment strategy|market|company|产业|政策|集团|央企|投资|公司|商业化|路线图)/i,
  ],
  [
    'plasma',
    /(plasma|gyrokinetic|\bMHD\b|magnetohydrodynamic|turbulence|reconnection|sheath|Langmuir|kinetic theory|thermal transport|instability|wave propagation|electromagnetic|ion temperature gradient|zonal flow|warm dense matter|等离子体|磁流体|湍流|不稳定性|输运)/i,
  ],
];

const RELEVANCE_RE =
  /(fusion|plasma|tokamak|stellarator|thermonuclear|inertial confinement|magnetic confinement|tritium|deuterium|divertor|h-mode|z-pinch|gyrokinetic|magnetohydrodynamic|\bMHD\b|Langmuir|sheath|hohlraum|implosion|ignition|\bITER\b|\bEAST\b|KSTAR|Wendelstein|\bSPARC\b|\bCFETR\b|first wall|breeding blanket)/i;

// 中文相关性判定（新闻/论文标题）
const CN_RELEVANCE =
  /(聚变|等离子体|托卡马克|仿星器|氘氚|第一壁|偏滤器|包层|惯性约束|磁约束|激光聚变|Z箍缩|聚变堆|东方超环|全超导托卡马克|强流|离子体)/;

// 机构动态里与科研无关的条目
const CN_NOISE =
  /(足球|篮球|排球|羽毛球|乒乓球|运动会|联赛|消防|演练|培训|检查|慰问|走访|党委|支部|主题教育|工会|妇女|团委|青年之声|招聘|招标|采购公告|安全|送清凉|代表团|访问交流|调研|座谈|表彰|摄影|征文)/;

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
  {
    id: 'ipp',
    name: '中科院等离子体物理研究所',
    short: '等离子体所',
    url: 'http://www.ipp.cas.cn/xwdt/zhxw/',
    type: 'html',
    linkPattern: /t(\d{8})_\d+\.html$/,
    exclude: CN_NOISE,
    lang: 'zh',
  },
  {
    id: 'stdaily',
    name: '科技日报',
    short: '科技日报',
    url: 'https://www.stdaily.com/',
    type: 'html',
    linkPattern: /\/content_\d+\.html$/,
    filter: true,
    lang: 'zh',
  },
  {
    id: 'sciencenet',
    name: '科学网 · 科学新闻',
    short: '科学网',
    url: 'https://www.sciencenet.cn/xml/rss.aspx?type=news',
    filter: true,
    lang: 'zh',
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
    const text = `${title} ${summary}`;
    if (source.filter && !(RELEVANCE_RE.test(text) || CN_RELEVANCE.test(text))) continue;
    if (source.exclude && source.exclude.test(title)) continue;
    items.push({
      id: `${source.id}-${hash(link)}`,
      title,
      summary: summary || '点击查看原文了解详情。',
      url: link.split('?utm_')[0],
      source: source.short,
      sourceName: source.name,
      sourceId: source.id,
      lang: source.lang || 'en',
      publishedAt: toIsoDate(pub),
      date: dayKey(toIsoDate(pub)),
      topics: classifyTopics(text),
    });
  }
  return items;
}

function parseHtmlNews(html, source) {
  const items = [];
  const seen = new Set();
  const anchors = Array.from(html.matchAll(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi));
  for (const [, href, inner] of anchors) {
    if (source.linkPattern && !source.linkPattern.test(href)) continue;
    const title = stripHtml(inner).replace(/\s+/g, ' ').trim();
    if (!title || title.length < 8) continue;
    if (!/[\u4e00-\u9fff]/.test(title)) continue;
    let abs;
    try {
      abs = new URL(href, source.url).toString();
    } catch (_) {
      continue;
    }
    if (seen.has(abs)) continue;
    if (source.filter && !CN_RELEVANCE.test(title)) continue;
    if (source.exclude && source.exclude.test(title)) continue;
    let date = '';
    const m =
      href.match(/t(20\d{2})(\d{2})(\d{2})_/) ||
      abs.match(/t(20\d{2})(\d{2})(\d{2})_/) ||
      abs.match(/\/(20\d{2})-(\d{2})\/(\d{2})\/content_/);
    if (m) date = `${m[1]}-${m[2]}-${m[3]}`;
    seen.add(abs);
    items.push({
      id: `${source.id}-${hash(abs)}`,
      title,
      summary: '点击查看原文了解详情。',
      url: abs,
      source: source.short,
      sourceName: source.name,
      sourceId: source.id,
      lang: source.lang || 'zh',
      publishedAt: date ? `${date}T00:00:00Z` : '',
      date,
      topics: classifyTopics(title),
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
      const body = await httpGet(source.url);
      const items = source.type === 'html' ? parseHtmlNews(body, source) : parseRss(body, source);
      return { source, items };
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
  { q: 'cat:physics.plasm-ph', n: 200, start: 200 },
  { q: 'all:tokamak', n: 80 },
  { q: 'all:stellarator', n: 80 },
  { q: 'all:"inertial confinement fusion"', n: 80 },
  { q: 'all:"magnetic confinement"', n: 80 },
  { q: 'all:"fusion reactor"', n: 80 },
  { q: 'all:"fusion energy"', n: 80 },
  { q: 'all:divertor', n: 60 },
];

const MAX_PAPERS = 600;
const WINDOW_DAYS_NEWS = 200;
const WINDOW_DAYS_PAPERS = 240;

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

function arxivUrl(query, max, start = 0) {
  const params = new URLSearchParams({
    search_query: query,
    start: String(start),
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

  const fetchOne = async ({ q, n, start }) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return parseArxiv(await httpGet(arxivUrl(q, n, start || 0)));
      } catch (err) {
        if (attempt === 0 && /(403|429|503|502)/.test(err.message)) {
          await new Promise((r) => setTimeout(r, 2500));
          continue;
        }
        errors.push({ source: 'arXiv', error: err.message });
        return [];
      }
    }
    return [];
  };

  // 分批请求，避免触发 arXiv 的速率限制
  const groups = [];
  for (let i = 0; i < ARXIV_QUERIES.length; i += 3) {
    groups.push(ARXIV_QUERIES.slice(i, i + 3));
  }
  const batches = [];
  for (const group of groups) {
    batches.push(await Promise.all(group.map(fetchOne)));
    if (groups.length > 1) await new Promise((r) => setTimeout(r, 900));
  }

  const seen = new Set();
  const papers = [];
  for (const p of batches.flat(2)) {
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
/* 中文期刊论文（Crossref）                                             */
/* ------------------------------------------------------------------ */

const CN_PAPERS_RE =
  /(核聚变|受控聚变|聚变堆|聚变能|聚变等离子体|托卡马克|仿星器|磁约束|惯性约束|激光聚变|Z箍缩|等离子体物理|尘埃等离子体|磁流体|等离子体湍流|等离子体输运|边界等离子体|偏滤器|第一壁|增殖包层|氘氚|离子回旋|电子回旋|等离子体加热|电流驱动|等离子体破裂|高约束模式|刮削层|激光等离子体|等离子体不稳定性|等离子体诊断)/;

const CN_CROSSREF_QUERIES = [
  '核聚变 等离子体',
  '托卡马克 等离子体',
  '惯性约束 聚变',
  '等离子体物理 磁约束',
  '激光聚变 等离子体',
  '等离子体 输运 不稳定性',
];

function toCnBibtex(paper, publisher) {
  const key = `cn${paper.year || 'n'}${hash(paper.doi || paper.title)}`;
  const lines = [];
  lines.push(`@article{${key},`);
  lines.push(`  title        = {{${texEscape(paper.title)}}},`);
  lines.push(`  author       = {${texEscape((paper.authors || []).join(' and ') || 'Unknown')}},`);
  lines.push(`  journal      = {${texEscape(paper.journalRef || '中文期刊')}},`);
  lines.push(`  year         = {${paper.year || ''}},`);
  if (publisher) lines.push(`  publisher    = {${texEscape(publisher)}},`);
  lines.push(`  doi          = {${paper.doi}},`);
  lines.push(`  url          = {${paper.url}},`);
  lines.push(`  language     = {zh},`);
  if (paper.abstract) lines.push(`  abstract     = {{${texEscape(paper.abstract)}}},`);
  lines.push('}');
  return lines.join('\n');
}

async function fetchCnPapers() {
  const errors = [];
  const seen = new Set();
  const out = [];
  const from = new Date(Date.now() - 3 * 365 * 86400000).toISOString().slice(0, 10);

  const requestQuery = async (q) => {
    const url =
      'https://api.crossref.org/works?' +
      new URLSearchParams({
        query: q,
        filter: `from-pub-date:${from},type:journal-article`,
        rows: '100',
        select:
          'title,DOI,author,container-title,issued,published,abstract,URL,publisher,type',
      }).toString();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const json = JSON.parse(await httpGet(url));
        return (json.message && json.message.items) || [];
      } catch (err) {
        if (attempt === 0 && /429/.test(err.message)) {
          await new Promise((r) => setTimeout(r, 2000));
          continue;
        }
        errors.push({ source: 'Crossref', error: err.message });
        return [];
      }
    }
    return [];
  };

  // Crossref 有速率限制，串行请求并保持间隔
  const results = [];
  for (const q of CN_CROSSREF_QUERIES) {
    results.push(await requestQuery(q));
    await new Promise((r) => setTimeout(r, 700));
  }

  for (const it of results.flat()) {
    const title = clampText((it.title || [''])[0], 400).replace(/\s+/g, ' ');
    if (!title || !/[\u4e00-\u9fff]/.test(title)) continue;
    if (!CN_PAPERS_RE.test(title)) continue;
    const doi = String(it.DOI || '').toLowerCase();
    if (!doi || seen.has(doi)) continue;
    const parts =
      (it.issued && it.issued['date-parts'] && it.issued['date-parts'][0]) ||
      (it.published && it.published['date-parts'] && it.published['date-parts'][0]) ||
      [];
    const date = parts.length
      ? `${parts[0]}-${String(parts[1] || 1).padStart(2, '0')}-${String(parts[2] || 1).padStart(2, '0')}`
      : '';
    const authors = (it.author || [])
      .map((a) => [a.family, a.given].filter(Boolean).join(' ') || a.name || '')
      .filter(Boolean);
    const journal = (it['container-title'] || [''])[0] || '';
    const abstract = clampText(it.abstract || '', 800);
    seen.add(doi);
    const paper = {
      id: `cn-${hash(doi)}`,
      doi,
      title,
      abstract,
      authors,
      authorLine: formatAuthors(authors),
      publishedAt: date ? `${date}T00:00:00Z` : '',
      date,
      year: date ? date.slice(0, 4) : '',
      primaryCategory: '',
      categories: ['中文期刊'],
      journalRef: journal,
      url: `https://doi.org/${doi}`,
      pdfUrl: '',
      source: '中文期刊',
      sourceName: journal || '中文期刊',
      sourceId: 'cnjournal',
      lang: 'zh',
      topics: classifyTopics(`${title} ${abstract}`),
    };
    paper.bibtex = toCnBibtex(paper, it.publisher);
    out.push(paper);
  }

  out.sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || ''));
  return { papers: out.slice(0, 60), errors };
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
  for (const p of papers) bySource[p.sourceId] = (bySource[p.sourceId] || 0) + 1;

  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  const weekAgo = new Date(Date.now() + 8 * 3600000 - 7 * 86400000).toISOString().slice(0, 10);
  const countSince = (arr, from) => arr.filter((x) => x.date >= from).length;

  const dates = [...news, ...papers].map((x) => x.date).filter(Boolean).sort();
  const cnNews = news.filter((x) => x.lang === 'zh').length;
  const cnPapers = papers.filter((x) => x.lang === 'zh').length;

  return {
    newsCount: news.length,
    paperCount: papers.length,
    total: news.length + papers.length,
    todayNews: news.filter((x) => x.date === today).length,
    todayPapers: papers.filter((x) => x.date === today).length,
    weekNews: countSince(news, weekAgo),
    weekPapers: countSince(papers, weekAgo),
    cnNews,
    cnPapers,
    cnTotal: cnNews + cnPapers,
    earliest: dates[0] || '',
    latest: dates[dates.length - 1] || '',
    byTopic,
    bySource,
  };
}

async function buildDataset(previous) {
  const startedAt = new Date().toISOString();
  const [newsRes, paperRes, cnRes] = await Promise.all([
    fetchNews(),
    fetchPapers(),
    fetchCnPapers(),
  ]);
  const papers = paperRes.papers.concat(cnRes.papers);

  // arXiv 偶尔会对机房 IP 返回 403。失败或数量异常骤降时保留上次成功的论文，
  // 避免一次上游波动把整站论文清空。
  const previousArxiv = previous && Array.isArray(previous.papers)
    ? previous.papers.filter((p) => p.sourceId === 'arxiv' || p.kind === 'arxiv')
    : [];
  const arxivFailed = paperRes.errors.some((e) => e.source === 'arXiv');
  let arxivFallback = 0;
  if (
    arxivFailed &&
    previousArxiv.length > 0 &&
    paperRes.papers.length < Math.max(20, previousArxiv.length * 0.5)
  ) {
    const seen = new Set(papers.map((p) => p.id));
    for (const paper of previousArxiv) {
      if (seen.has(paper.id)) continue;
      seen.add(paper.id);
      papers.push(paper);
      arxivFallback += 1;
    }
  }

  papers.sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || ''));
  const stats = buildStats(newsRes.news, papers);
  return {
    schemaVersion: 2,
    generatedAt: startedAt,
    timezone: 'Asia/Shanghai',
    topics: TOPICS,
    sources: NEWS_SOURCES.map((s) => ({ id: s.id, name: s.name, short: s.short, url: s.url, lang: s.lang || 'en' })),
    stats,
    news: newsRes.news,
    papers,
    errors: [...newsRes.errors, ...paperRes.errors, ...cnRes.errors],
    fallback: arxivFallback ? { arxiv: arxivFallback } : undefined,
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
