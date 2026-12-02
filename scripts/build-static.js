'use strict';

/**
 * 生成可直接托管到 GitHub Pages 的纯静态站点。
 * 输出目录：_site/（index.html + 资源 + data.json）
 */

const fs = require('node:fs');
const path = require('node:path');
const { buildDataset } = require('../lib/sources');

(async () => {
  const root = path.join(__dirname, '..');
  const out = path.join(root, '_site');
  const started = Date.now();

  const previous = [
    path.join(out, 'data.json'),
    path.join(root, 'public', 'data.json'),
    path.join(root, 'data', 'seed.json'),
  ]
    .map((file) => {
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (_) {
        return null;
      }
    })
    .filter((data) => data && Array.isArray(data.papers))
    .sort(
      (a, b) =>
        b.papers.filter((p) => p.sourceId === 'arxiv' || p.kind === 'arxiv').length -
        a.papers.filter((p) => p.sourceId === 'arxiv' || p.kind === 'arxiv').length
    )[0];

  const data = await buildDataset(previous);

  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  fs.cpSync(path.join(root, 'public'), out, { recursive: true });
  fs.writeFileSync(path.join(out, 'data.json'), JSON.stringify(data));
  fs.writeFileSync(path.join(out, '.nojekyll'), '');

  console.log(
    `[build-static] news=${data.news.length} papers=${data.papers.length} errors=${data.errors.length} in ${Date.now() - started}ms -> ${out}`
  );
})();
