// Writes src/views/card.html: the card template with card.ts bundled in, since an MCP Apps
// host fetches nothing. Runs before either bundler, so both import a plain .html. See docs/mcp.md.

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

const views = new URL('../src/views/', import.meta.url);
const TAG = '<script type="module" src="./card.ts"></script>';

const template = readFileSync(new URL('card.template.html', views), 'utf8');
if (!template.includes(TAG)) throw new Error(`card.template.html has no ${TAG}`);

const { outputFiles } = buildSync({
  entryPoints: [fileURLToPath(new URL('card.ts', views))],
  bundle: true,
  write: false,
  format: 'iife',
  target: 'es2022',
  minify: true,
  charset: 'utf8',
});
// `</script` inside the bundle would end the tag early.
const code = outputFiles[0].text.replace(/<\/script/gi, '<\\/script');

writeFileSync(new URL('card.html', views), template.replace(TAG, () => `<script>${code}</script>`));
