import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
export async function buildPlugin({outputRoot=root,devVersion}={}) {
const define = {
  'process.env.TOKEN_MONITOR_DEV': JSON.stringify(devVersion?'1':'0'),
  'process.env.TOKEN_MONITOR_BUILD_VERSION': devVersion?JSON.stringify(devVersion):'undefined',
};
await mkdir(path.join(outputRoot, 'server/dist'), { recursive: true });
await mkdir(path.join(outputRoot, 'ui/dist'), { recursive: true });
const ui = await build({
  entryPoints: [path.join(root, 'ui/src/main.tsx')], bundle: true,
  loader: {'.png':'dataurl'}, platform: 'browser', format: 'iife', target: 'es2022', write: false,
  define: { ...define, 'process.env.NODE_ENV': '"production"' }, minify: true,
});
const script = ui.outputFiles[0].text.replaceAll('</script', '<\\/script');
for (const view of ['panel', 'summary']) {
await writeFile(path.join(outputRoot, `ui/dist/${view}.html`), `<!doctype html>
<html lang="en" data-monitor-view="${view}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${devVersion?'Token Monitor DEV':'Token Monitor'}</title><style>${await readFile(path.join(root, 'ui/src/style.css'), 'utf8')}</style></head>
<body><div id="root"></div><script>${script}</script></body></html>`);
}
for (const entry of ['history-worker', 'index', 'hook', 'panels', 'collector', 'allowances', 'legacy-allowances', 'app-bridge', 'bridge-usage', 'continuation', 'resume', 'growth-history', 'parser', 'metrics', 'platform', 'tail', 'updates', 'install', 'install-platform', 'auto-update', ...(devVersion?[]:['startup-hook'])]) await build({
  entryPoints: [path.join(root, `server/src/${entry}.ts`)], bundle: true,
  platform: 'node', format: 'esm', target: 'node24', define,
  outfile: path.join(outputRoot, `server/dist/${entry}.mjs`),
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
});
console.log('Built portable telemetry modules, embedded panel, and MCP server.');

}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildPlugin();
