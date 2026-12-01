'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { buildDataset } = require('../lib/sources');

(async () => {
  const t0 = Date.now();
  const data = await buildDataset();
  const outDir = path.join(__dirname, '..', 'data');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'seed.json'), JSON.stringify(data, null, 2));
  console.log(
    JSON.stringify(
      {
        ms: Date.now() - t0,
        news: data.news.length,
        papers: data.papers.length,
        errors: data.errors,
        bySource: data.stats.bySource,
      },
      null,
      2
    )
  );
})();
