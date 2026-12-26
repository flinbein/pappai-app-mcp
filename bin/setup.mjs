#!/usr/bin/env node
// Configures an APP with this package: pappai setup APP -- node …/bin/setup.mjs. With --print it only prints the manifest.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { manifest } from '../src/manifest.mjs';

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const text = JSON.stringify(manifest(root, process.execPath), null, 2);
if (process.argv.includes('--print')) console.log(text);
else if (!process.env.PAPPAI_SETUP) {
  console.error('Run it in a setup session: pappai setup APP -- node bin/setup.mjs, or print the manifest with --print');
  process.exitCode = 2;
} else {
  const r = spawnSync('pappai', ['--as', process.env.PAPPAI_SETUP, 'submit', '@/dev/stdin'], {input: text, stdio: ['pipe', 'inherit', 'inherit']});
  process.exitCode = r.status ?? 1;
}
