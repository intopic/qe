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
cpSync('demo/index.html', 'dist/demo/index.html');
cpSync('demo/config.json', 'dist/demo/config.json');

const builds = [
  { entryPoints: ['demo/main.ts'], outfile: 'dist/demo/main.js' },
];
// Skriptet për Node: inicializimi i demos, testi on-chain dhe administrimi i konfigurimit të rojes.
for (const name of ['init-demo', 'devnet-e2e', 'guard-config']) {
  await esbuild.build({ entryPoints: [`scripts/${name}.ts`], outfile: `dist/scripts/${name}.cjs`, bundle: true, platform: 'node', format: 'cjs', logLevel: 'warning' });
}

for (const b of builds) {
  const opts = { ...common, ...b };
  if (watch) await (await esbuild.context(opts)).watch();
  else await esbuild.build(opts);
}
