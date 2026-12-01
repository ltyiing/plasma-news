'use strict';

const state = {
  data: null,
  meta: null,
  tab: 'all',
  topic: 'all',
  region: 'all',
  query: '',
  sort: 'new',
  pageSize: 10,
  shown: 10,
  pollTimer: null,
  static: false,
};

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
};

const TOPIC_FALLBACK = [
  { id: 'magnetic', label: '磁约束聚变', color: '#22d3ee' },
  { id: 'inertial', label: '惯性约束聚变', color: '#f472b6' },
  { id: 'material', label: '材料与部件', color: '#34d399' },
  { id: 'diagnostic', label: '诊断与智能算法', color: '#fbbf24' },
  { id: 'industry', label: '产业与政策', color: '#fb7185' },
  { id: 'plasma', label: '等离子体物理', color: '#a78bfa' },
  { id: 'other', label: '其他相关', color: '#94a3b8' },
];

const SOURCE_COLORS = {
  arxiv: '#22d3ee',
  mit: '#ff7aa8',
  fia: '#6ee7ff',
  phys: '#a78bfa',
  sd: '#34d399',
  wnn: '#fbbf24',
  nature: '#f472b6',
  ipp: '#fb7185',
  stdaily: '#fcd34d',
  sciencenet: '#4ade80',
  cnjournal: '#f59e0b',
};

function topicMap() {
  const list = (state.data && state.data.topics && state.data.topics.length)
    ? state.data.topics
    : TOPIC_FALLBACK;
  const map = {};
  list.forEach((t) => { map[t.id] = t; });
  return map;
}

function fmtDateOnly(iso) {
  if (!iso) return '—';
  return iso.slice(0, 10);
}

function fmtDateTime(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch (_) {
    return iso.slice(0, 16).replace('T', ' ');
  }
}

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const n = parseInt(full, 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

/* ------------------------------ data ------------------------------ */

async function loadData() {
  // 动态部署（Node 服务）优先；静态托管（GitHub Pages）回退到 data.json
  try {
    const res = await fetch('./api/data', { cache: 'no-store' });
    const ct = res.headers.get('content-type') || '';
    if (res.ok && ct.includes('json')) {
      const payload = await res.json();
      state.data = payload.data;
      state.meta = payload.meta;
      state.static = false;
      return;
    }
  } catch (_) {
    /* fall through to static snapshot */
  }
  const res = await fetch('./data.json', { cache: 'no-store' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  state.data = data;
  state.meta = {
    mode: 'static',
    refreshing: false,
    lastError: null,
    liveAt: data.generatedAt,
    nextRefreshAt: null,
    ttlHours: 24,
  };
  state.static = true;
}

async function triggerRefresh() {
  if (state.static) {
    showToast('静态站点由每日自动构建更新，无法手动刷新');
    return;
  }
  try {
    $('#refreshBtn').classList.add('busy');
    $('#refreshBtn').disabled = true;
    await fetch('/api/refresh', { method: 'POST' });
    showToast('已提交更新请求，正在抓取最新数据…');
    pollUntilDone();
  } catch (err) {
    showToast('更新请求失败：' + err.message);
    $('#refreshBtn').classList.remove('busy');
    $('#refreshBtn').disabled = false;
  }
}

function pollUntilDone() {
  clearInterval(state.pollTimer);
  let ticks = 0;
  state.pollTimer = setInterval(async () => {
    ticks += 1;
    try {
      await loadData();
      renderStatus();
      if (!state.meta.refreshing || ticks > 20) {
        clearInterval(state.pollTimer);
        $('#refreshBtn').classList.remove('busy');
        $('#refreshBtn').disabled = false;
        if (!state.meta.refreshing) {
          renderAll();
          showToast(state.meta.lastError ? '更新完成，但上游有异常' : '数据已更新');
        }
      }
    } catch (_) {
      if (ticks > 20) clearInterval(state.pollTimer);
    }
  }, 3000);
}

/* ------------------------------ render ------------------------------ */

function renderAll() {
  renderStatus();
  renderStats();
  renderHeatmaps();
  renderChips();
  renderFeed();
  renderSources();
  renderHeroMeta();
}

function renderStatus() {
  const pill = $('#statusPill');
  const text = $('#statusText');
  pill.className = 'status-pill';
  if (!state.meta) { text.textContent = '初始化…'; return; }
  if (state.meta.refreshing) {
    pill.classList.add('busy');
    text.textContent = '正在抓取最新数据…';
  } else if (state.meta.mode === 'static') {
    pill.classList.add('live');
    text.textContent = '静态快照 · 每日自动构建';
  } else if (state.meta.mode === 'live') {
    pill.classList.add('live');
    text.textContent = '实时数据 · 自动更新';
  } else {
    pill.classList.add('warn');
    text.textContent = state.meta.mode === 'cache' ? '快照数据 · 正在尝试更新' : '离线快照数据';
  }
}

function renderHeroMeta() {
  const data = state.data;
  const meta = state.meta;
  if (!data) return;
  $('#genTime').textContent = fmtDateTime(data.generatedAt);
  $('#nextRefresh').textContent = meta && meta.nextRefreshAt ? fmtDateTime(meta.nextRefreshAt) : '—';
  $('#footStamp').textContent =
    '最近快照 ' + fmtDateTime(data.generatedAt) + (meta && meta.lastError ? ' · ' + meta.lastError : '');
}

function animateNumber(node, to) {
  const from = 0;
  const dur = 700;
  const start = performance.now();
  function step(now) {
    const p = Math.min(1, (now - start) / dur);
    const eased = 1 - Math.pow(1 - p, 3);
    node.textContent = Math.round(from + (to - from) * eased).toLocaleString('en-US');
    if (p < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

function renderStats() {
  const data = state.data;
  const grid = $('#statsGrid');
  grid.innerHTML = '';
  if (!data) return;
  const s = data.stats || {};
  const bySourceCount = Object.values(s.bySource || {}).filter((n) => n > 0).length;
  const cards = [
    { label: '资讯条目', value: s.newsCount || 0, sub: '近 200 天', accent: '#22d3ee' },
    { label: '论文条目', value: s.paperCount || 0, sub: 'arXiv 预印本', accent: '#a78bfa' },
    { label: '近 7 日资讯', value: s.weekNews || 0, sub: '滚动更新', accent: '#f472b6' },
    { label: '近 7 日论文', value: s.weekPapers || 0, sub: '滚动更新', accent: '#34d399' },
    { label: '数据来源', value: bySourceCount, sub: '机构 + 预印本', accent: '#fbbf24' },
    { label: '国内条目', value: s.cnTotal || 0, sub: `中文新闻 ${s.cnNews || 0} · 中文论文 ${s.cnPapers || 0}`, accent: '#fb7185' },
  ];
  cards.forEach((c) => {
    const card = el('div', 'stat-card');
    card.style.setProperty('--accent', c.accent);
    card.appendChild(el('div', 'stat-label', c.label));
    const val = el('div', 'stat-value', '0');
    card.appendChild(val);
    card.appendChild(el('div', 'stat-sub', c.sub));
    grid.appendChild(card);
    animateNumber(val, c.value);
  });
}

/* ------------------------------ heatmaps ------------------------------ */

function allItems() {
  const data = state.data;
  if (!data) return [];
  const news = (data.news || []).map((n) => ({ ...n, kind: 'news' }));
  const papers = (data.papers || []).map((p) => ({ ...p, kind: 'paper' }));
  return news.concat(papers);
}

function renderHeatmaps() {
  renderCalendar();
  renderMatrix();
}

function renderCalendar() {
  const host = $('#calHeatmap');
  host.innerHTML = '';
  const counts = {};
  allItems().forEach((it) => {
    if (!it.date) return;
    counts[it.date] = (counts[it.date] || 0) + 1;
  });

  const weeks = 13;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const start = new Date(today);
  start.setDate(start.getDate() - (weeks * 7 - 1));
  const shift = (start.getDay() + 6) % 7; // Monday-based
  start.setDate(start.getDate() - shift);

  const dayMs = 86400000;
  const totalDays = Math.round((today - start) / dayMs) + 1;
  const weekCount = Math.ceil(totalDays / 7);
  const levels = (n) => {
    if (!n) return 0;
    if (n <= 2) return 1;
    if (n <= 5) return 2;
    if (n <= 9) return 3;
    return 4;
  };

  const maxCount = Math.max(1, ...Object.values(counts));

  for (let w = 0; w < weekCount; w++) {
    const col = el('div', 'cal-week');
    for (let d = 0; d < 7; d++) {
      const idx = w * 7 + d;
      const day = new Date(start.getTime() + idx * dayMs);
      if (day > today) {
        col.appendChild(el('div', 'cal-cell empty'));
        continue;
      }
      const key = day.toISOString().slice(0, 10);
      const n = counts[key] || 0;
      const cell = el('div', `cal-cell lv${levels(n)}`);
      cell.dataset.tip = `${key} · ${n} 条`;
      cell.dataset.count = String(n);
      col.appendChild(cell);
    }
    host.appendChild(col);
  }
  const rangeEl = $('#calRange');
  if (rangeEl) rangeEl.textContent = `${start.toISOString().slice(0, 10)} ~ ${today.toISOString().slice(0, 10)} · 峰值 ${maxCount}/日`;
}

function renderMatrix() {
  const host = $('#matrixHeatmap');
  host.innerHTML = '';
  const data = state.data;
  if (!data) return;
  const tmap = topicMap();
  const items = allItems();

  const sourceOrder = [];
  const sourceLabel = {};
  (data.sources || []).forEach((s) => {
    if (!sourceOrder.includes(s.id)) {
      sourceOrder.push(s.id);
      sourceLabel[s.id] = s.short || s.name;
    }
  });
  if (!sourceOrder.includes('arxiv')) {
    sourceOrder.push('arxiv');
    sourceLabel.arxiv = 'arXiv';
  }
  if (!sourceOrder.includes('cnjournal')) {
    sourceOrder.push('cnjournal');
    sourceLabel.cnjournal = '中文期刊';
  }

  const matrix = {};
  const rowTotals = {};
  items.forEach((it) => {
    const src = it.kind === 'paper' ? 'arxiv' : it.sourceId;
    if (!sourceOrder.includes(src)) return;
    (it.topics || []).forEach((t) => {
      if (!matrix[t]) matrix[t] = {};
      matrix[t][src] = (matrix[t][src] || 0) + 1;
      rowTotals[t] = (rowTotals[t] || 0) + 1;
    });
  });

  const rows = Object.keys(tmap).filter((t) => (rowTotals[t] || 0) > 0);
  const cols = sourceOrder.filter((s) => items.some((it) => (it.kind === 'paper' ? 'arxiv' : it.sourceId) === s));

  let max = 1;
  rows.forEach((r) => cols.forEach((c) => { max = Math.max(max, (matrix[r] && matrix[r][c]) || 0); }));

  host.style.setProperty('--cols', String(cols.length));

  const head = el('div', 'mx-row');
  head.appendChild(el('div', 'mx-label', ''));
  cols.forEach((c) => head.appendChild(el('div', 'mx-head', sourceLabel[c])));
  host.appendChild(head);

  rows.forEach((r) => {
    const topic = tmap[r];
    const row = el('div', 'mx-row');
    const label = el('div', 'mx-label');
    const dot = el('i');
    dot.style.background = topic.color;
    label.appendChild(dot);
    label.appendChild(el('span', null, topic.label));
    row.appendChild(label);
    cols.forEach((c) => {
      const n = (matrix[r] && matrix[r][c]) || 0;
      const rgb = hexToRgb(topic.color);
      const ratio = n / max;
      const cell = el('div', 'mx-cell' + (n === 0 ? ' zero' : ''), n === 0 ? '' : String(n));
      cell.style.background = n === 0
        ? 'rgba(126,168,255,0.05)'
        : `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${(0.16 + ratio * 0.72).toFixed(3)})`;
      cell.dataset.tip = `${topic.label} × ${sourceLabel[c]} · ${n} 条`;
      row.appendChild(cell);
    });
    host.appendChild(row);
  });
}

function bindHeatmapTooltip() {
  const tip = $('#hmTooltip');
  document.addEventListener('mouseover', (e) => {
    const target = e.target.closest('[data-tip]');
    if (!target) return;
    tip.textContent = target.dataset.tip;
    tip.hidden = false;
  });
  document.addEventListener('mousemove', (e) => {
    if (tip.hidden) return;
    tip.style.left = e.clientX + 'px';
    tip.style.top = e.clientY + 'px';
  });
  document.addEventListener('mouseout', (e) => {
    if (e.target.closest && e.target.closest('[data-tip]')) tip.hidden = true;
  });
}

/* ------------------------------ chips ------------------------------ */

function renderChips() {
  const host = $('#topicChips');
  host.innerHTML = '';
  const tmap = topicMap();
  const data = state.data;
  if (!data) return;
  const byTopic = (data.stats && data.stats.byTopic) || {};

  const allChip = el('button', 'chip' + (state.topic === 'all' ? ' active' : ''));
  allChip.type = 'button';
  allChip.appendChild(el('span', null, '全部主题'));
  allChip.addEventListener('click', () => { state.topic = 'all'; state.shown = state.pageSize; renderChips(); renderFeed(); });
  host.appendChild(allChip);

  Object.keys(tmap).forEach((id) => {
    const stat = byTopic[id];
    if (!stat || stat.total === 0) return;
    const t = tmap[id];
    const chip = el('button', 'chip' + (state.topic === id ? ' active' : ''));
    chip.type = 'button';
    const dot = el('i');
    dot.style.background = t.color;
    chip.appendChild(dot);
    chip.appendChild(el('span', null, t.label));
    chip.appendChild(el('span', 'cnt', String(stat.total)));
    chip.addEventListener('click', () => {
      state.topic = id;
      state.shown = state.pageSize;
      renderChips();
      renderFeed();
    });
    host.appendChild(chip);
  });
}

/* ------------------------------ feed ------------------------------ */

function feedItems() {
  const data = state.data;
  if (!data) return [];
  let items = allItems();
  if (state.tab === 'news') items = items.filter((i) => i.kind === 'news');
  if (state.tab === 'paper') items = items.filter((i) => i.kind === 'paper');
  if (state.topic !== 'all') items = items.filter((i) => (i.topics || []).includes(state.topic));
  if (state.region === 'cn') items = items.filter((i) => i.lang === 'zh');
  if (state.region === 'intl') items = items.filter((i) => i.lang !== 'zh');
  const q = state.query.trim().toLowerCase();
  if (q) {
    items = items.filter((i) => {
      const hay = `${i.title || ''} ${i.summary || ''} ${i.abstract || ''} ${i.authorLine || ''} ${(i.authors || []).join(' ')} ${i.source || ''}`.toLowerCase();
      return hay.includes(q);
    });
  }
  items.sort((a, b) => {
    if (state.sort === 'az') return String(a.title).localeCompare(String(b.title));
    const da = a.publishedAt || '';
    const db = b.publishedAt || '';
    return state.sort === 'old' ? da.localeCompare(db) : db.localeCompare(da);
  });
  return items;
}

function renderFeed() {
  const host = $('#feed');
  host.innerHTML = '';
  const items = feedItems();
  const tmap = topicMap();

  const sub = $('#feedSub');
  if (sub) {
    const nNews = items.filter((i) => i.kind === 'news').length;
    sub.textContent = `当前筛选：${items.length} 条（资讯 ${nNews} · 论文 ${items.length - nNews}）`;
  }

  if (items.length === 0) {
    $('#emptyState').hidden = false;
    $('#loadMoreBtn').hidden = true;
    return;
  }
  $('#emptyState').hidden = true;

  const slice = items.slice(0, state.shown);
  slice.forEach((item, idx) => host.appendChild(buildCard(item, tmap, idx)));

  const btn = $('#loadMoreBtn');
  const remain = Math.max(0, items.length - state.shown);
  btn.hidden = remain === 0;
  btn.textContent = `加载更多（还有 ${remain} 条）`;
}

function buildCard(item, tmap, idx) {
  const card = el('article', 'card');
  card.style.animationDelay = `${Math.min(idx, 8) * 30}ms`;

  const top = el('div', 'card-top');
  top.appendChild(el('span', 'tag kind', item.kind === 'paper' ? '论文' : '资讯'));
  (item.topics || []).slice(0, 2).forEach((tid) => {
    const t = tmap[tid];
    if (!t) return;
    const tag = el('span', 'tag topic');
    const dot = el('i');
    dot.style.background = t.color;
    tag.appendChild(dot);
    tag.appendChild(el('span', null, t.label));
    top.appendChild(tag);
  });
  top.appendChild(el('span', 'tag src', item.source));
  if (item.lang === 'zh') top.appendChild(el('span', 'tag lang', '中文'));
  top.appendChild(el('span', 'card-date', fmtDateOnly(item.date)));
  card.appendChild(top);

  const h3 = el('h3');
  const a = el('a', null, item.title);
  a.href = item.url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  h3.appendChild(a);
  card.appendChild(h3);

  if (item.kind === 'paper') {
    if (item.authorLine) card.appendChild(el('div', 'authors', item.authorLine));
    const summary = el('p', 'summary clamp');
    summary.textContent = item.abstract || item.summary || '';
    card.appendChild(summary);

    const actions = el('div', 'card-actions');
    const expandBtn = el('button', 'link-btn subtle');
    expandBtn.type = 'button';
    expandBtn.textContent = '展开摘要';
    expandBtn.addEventListener('click', () => {
      const clamped = summary.classList.toggle('clamp');
      expandBtn.textContent = clamped ? '展开摘要' : '收起摘要';
    });
    actions.appendChild(expandBtn);

    const abs = el('a', 'link-btn', 'arXiv 页面');
    abs.href = item.url; abs.target = '_blank'; abs.rel = 'noopener noreferrer';
    actions.appendChild(abs);

    const pdf = el('a', 'link-btn', 'PDF');
    if (item.pdfUrl) {
      pdf.href = item.pdfUrl;
      pdf.target = '_blank';
      pdf.rel = 'noopener noreferrer';
      actions.appendChild(pdf);
    }

    if (item.doi) {
      const doi = el('a', 'link-btn subtle', 'DOI');
      doi.href = 'https://doi.org/' + item.doi; doi.target = '_blank'; doi.rel = 'noopener noreferrer';
      actions.appendChild(doi);
    }

    const bibBtn = el('button', 'link-btn', 'BibTeX');
    bibBtn.type = 'button';
    actions.appendChild(bibBtn);
    card.appendChild(actions);

    const bibBlock = el('div', 'bib-block');
    bibBlock.hidden = true;
    const bibHead = el('div', 'bib-head');
    bibHead.appendChild(el('code', null, bibKeyOf(item)));
    const copyBtn = el('button', 'link-btn subtle', '复制 BibTeX');
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', () => copyText(item.bibtex, copyBtn));
    bibHead.appendChild(copyBtn);
    bibBlock.appendChild(bibHead);
    const pre = el('pre', 'bib');
    pre.textContent = item.bibtex || '';
    bibBlock.appendChild(pre);
    card.appendChild(bibBlock);

    bibBtn.addEventListener('click', () => {
      bibBlock.hidden = !bibBlock.hidden;
      bibBtn.textContent = bibBlock.hidden ? 'BibTeX' : '收起 BibTeX';
    });
  } else {
    const summary = el('p', 'summary');
    summary.textContent = item.summary || '';
    card.appendChild(summary);

    const actions = el('div', 'card-actions');
    const go = el('a', 'link-btn', '阅读原文 ↗');
    go.href = item.url; go.target = '_blank'; go.rel = 'noopener noreferrer';
    actions.appendChild(go);
    actions.appendChild(el('span', 'link-btn subtle', '来源：' + item.sourceName));
    card.appendChild(actions);
  }

  return card;
}

function bibKeyOf(item) {
  const m = String(item.bibtex || '').match(/^@\w+\{([^,]+),/);
  return m ? m[1] : 'bibtex';
}

function copyText(text, btn) {
  const done = () => {
    const old = btn.textContent;
    btn.textContent = '已复制 ✓';
    setTimeout(() => { btn.textContent = old; }, 1600);
    showToast('BibTeX 已复制到剪贴板');
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
  } else {
    fallbackCopy(text, done);
  }
}

function fallbackCopy(text, done) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); done(); } catch (_) { showToast('复制失败，请手动选择文本'); }
  document.body.removeChild(ta);
}

function renderSources() {
  const host = $('#sourcesGrid');
  host.innerHTML = '';
  const data = state.data;
  if (!data) return;
  const bySource = (data.stats && data.stats.bySource) || {};
  const list = (data.sources || []).map((s) => ({ ...s, count: bySource[s.id] || 0 }));
  list.push({ id: 'arxiv', name: 'arXiv 预印本（plasm-ph 等）', short: 'arXiv', url: 'https://arxiv.org/list/physics.plasm-ph/recent', count: bySource.arxiv || 0 });
  list.push({ id: 'cnjournal', name: 'Crossref 中文期刊（中国激光 / 中国科学 等）', short: '中文期刊', url: 'https://search.crossref.org/?q=%E6%A0%B8%E8%81%9A%E5%8F%98', count: bySource.cnjournal || 0 });
  list.forEach((s) => {
    const card = el('a', 'source-card');
    card.href = s.url;
    card.target = '_blank';
    card.rel = 'noopener noreferrer';
    const dot = el('span', 'sc-dot');
    dot.style.background = SOURCE_COLORS[s.id] || '#94a3b8';
    card.appendChild(dot);
    card.appendChild(el('span', 'sc-name', s.name));
    card.appendChild(el('span', 'sc-count', String(s.count)));
    host.appendChild(card);
  });
}

/* ------------------------------ toast ------------------------------ */

let toastTimer = null;
function showToast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}

/* ------------------------------ events ------------------------------ */

function bindEvents() {
  document.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.tab = btn.dataset.tab;
      state.shown = state.pageSize;
      renderFeed();
    });
  });

  let searchTimer = null;
  $('#searchInput').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.query = e.target.value;
      state.shown = state.pageSize;
      renderFeed();
    }, 180);
  });

  $('#sortSelect').addEventListener('change', (e) => {
    state.sort = e.target.value;
    state.shown = state.pageSize;
    renderFeed();
  });

  $('#regionSelect').addEventListener('change', (e) => {
    state.region = e.target.value;
    state.shown = state.pageSize;
    renderFeed();
  });

  $('#loadMoreBtn').addEventListener('click', () => {
    state.shown += state.pageSize;
    renderFeed();
  });

  $('#refreshBtn').addEventListener('click', triggerRefresh);

  bindHeatmapTooltip();
}

/* ------------------------------ boot ------------------------------ */

async function init() {
  bindEvents();
  try {
    await loadData();
  } catch (err) {
    $('#feed').innerHTML = '';
    $('#feed').appendChild(el('div', 'skeleton', '数据加载失败：' + err.message));
    return;
  }
  renderAll();
  if (state.static) {
    const btn = $('#refreshBtn');
    if (btn) btn.hidden = true;
  }
  if (state.meta && state.meta.refreshing) {
    $('#refreshBtn').classList.add('busy');
    pollUntilDone();
  }
}

init();
