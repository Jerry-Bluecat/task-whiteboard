#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'outputs/market/task-whiteboard');
if (fs.existsSync(OUT) && fs.readdirSync(OUT).length) throw new Error('The staging folder must be empty: ' + OUT);
fs.mkdirSync(OUT, { recursive: true });
for (const name of ['ghost.json', 'main.js', 'THIRD-PARTY-NOTICES.md', 'manual', 'node', 'ui', 'assets', 'locales', 'listing']) {
  fs.cpSync(path.join(ROOT, 'plugin', name), path.join(OUT, name), { recursive: true });
}
const files = fs.readdirSync(OUT, { recursive: true }).map(name => path.join(OUT, name)).filter(file => /\.(?:js|cjs|json|md|html)$/.test(file));
const leaks = files.flatMap(file => (fs.readFileSync(file, 'utf8').match(/\/Users\/\w+|-----BEGIN [A-Z ]*PRIVATE KEY-----|[A-Z]:\\Users\\/gi) ?? []).map(hit => `${path.relative(OUT, file)}: ${hit}`));
if (leaks.length) { console.error(`Review the following matches before packaging:\n${leaks.join('\n')}`); process.exit(1); }
console.log(OUT);
