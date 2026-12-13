// Ndërton faqen demo dhe Chrome Extension-in (Manifest V3) me esbuild.
// SDK-ja importohet nga ../packages/guard-mvp/src; @solana/web3.js dhe buffer detyrohen në një kopje të vetme.
import * as esbuild from 'esbuild';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const watch = process.argv.includes('--watch');
const single = (name) => resolve('node_modules', name);

const common = {
  bundle: true,
  format: 'iife',
  target: 'chrome111',
  platform: 'browser',
  mainFields: ['browser', 'module', 'main'],
  minify: !watch,
  sourcemap: watch ? 'inline' : false,
  define: { 'process.env.NODE_ENV': '"production"', global: 'globalThis' },
  inject: ['shared/buffer-shim.ts'],
  alias: {
    '@solana/web3.js': single('@solana/web3.js'),
    buffer: single('buffer'),
    bs58: single('bs58'),
  },
  logLevel: 'info',
};

rmSync('dist', { recursive: true, force: true });
mkdirSync('dist/demo', { recursive: true });
mkdirSync('dist/extension', { recursive: true });
cpSync('demo/index.html', 'dist/demo/index.html');
cpSync('demo/config.json', 'dist/demo/config.json');
cpSync('extension/manifest.json', 'dist/extension/manifest.json');
cpSync('extension/options.html', 'dist/extension/options.html');
cpSync('extension/icons', 'dist/extension/icons', { recursive: true });

const builds = [
  { entryPoints: ['demo/main.ts'], outfile: 'dist/demo/main.js' },
  { entryPoints: ['extension/content.ts'], outfile: 'dist/extension/content.js', inject: [] },
  { entryPoints: ['extension/inpage.ts'], outfile: 'dist/extension/inpage.js' },
  { entryPoints: ['extension/options.ts'], outfile: 'dist/extension/options.js', inject: [] },
  { entryPoints: ['extension/background.ts'], outfile: 'dist/extension/background.js', inject: [] },
];
// Skripti i inicializimit për Node (pas deploy-it).
for (const name of ['init-demo', 'devnet-e2e']) {
  await esbuild.build({ entryPoints: [`scripts/${name}.ts`], outfile: `dist/scripts/${name}.cjs`, bundle: true, platform: 'node', format: 'cjs', logLevel: 'warning' });
}

for (const b of builds) {
  const opts = { ...common, ...b };
  if (watch) await (await esbuild.context(opts)).watch();
  else await esbuild.build(opts);
}
