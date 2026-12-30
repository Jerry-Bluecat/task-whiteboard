#!/usr/bin/env node
'use strict';
// Stage a macOS installer from the host plugin and connector sources.
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '../../..');
const [cindy, out = path.join(ROOT, 'outputs/skill/task-whiteboard')] = process.argv.slice(2);
const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin/ghost.json'), 'utf8'));
if (!cindy || !cindy.endsWith(`-${version}.cindy`)) throw new Error(`Expected a .cindy file for version ${version}`);
if (!fs.statSync(cindy).isFile()) throw new Error('Missing .cindy file');
if (fs.existsSync(out) && fs.readdirSync(out).length) throw new Error('Choose a new or empty output directory.');
const copy = (from, to) => { fs.mkdirSync(path.dirname(path.join(out, to)), { recursive: true }); fs.cpSync(path.join(ROOT, from), path.join(out, to), { recursive: true }); };
for (const name of ['access.cjs', 'mcp.cjs', 'app/server.cjs', 'app/page.js']) copy(`bridge/daily/${name}`, `runtime/${name}`);
for (const name of ['ghost.json', 'ui/board.html', 'manual', 'locales', 'THIRD-PARTY-NOTICES.md']) copy(`plugin/${name}`, `runtime/plugin/${name}`);
copy('bridge/daily/package/scripts', 'scripts');
copy('bridge/daily/package/logo.svg', 'assets/logo.svg');
fs.copyFileSync(cindy, path.join(out, `assets/task-whiteboard-${version}.cindy`));
copy('bridge/daily/package/Install.command', 'Install.command');
copy('bridge/daily/package/Install.cmd', 'Install.cmd');
for (const id of ['product-launch','system-architecture','growth-analytics','decision-making','research','agent-collaboration']) {
  copy('assets/' + id + '.png', 'guide/images/' + id + '.png');
}
for (const name of ['SKILL.md', 'INSTALL.md', 'guide/README.md']) {
  fs.writeFileSync(path.join(out, name), fs.readFileSync(path.join(__dirname, name), 'utf8').replaceAll('{{VERSION}}', version).replaceAll('](../../../../assets/', '](images/'));
}
console.log(out);
