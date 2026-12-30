#!/usr/bin/env node
'use strict';

// Offline deterministic builder for bridge/daily/app/page.js from page.src.mjs.
// Preserves the vendored @modelcontextprotocol/ext-apps/app-with-deps prefix in page.js
// and compiles page.src.mjs into the exported App class with ASCII-safe encoding.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const SRC = path.join(ROOT, 'bridge/daily/app/page.src.mjs');
const OUT = path.join(ROOT, 'bridge/daily/app/page.js');
const MARKER = '/* wb-page-src:start */';

const existing = fs.readFileSync(OUT, 'utf8');
let prefixEnd = existing.indexOf(MARKER);
if (prefixEnd === -1) {
  prefixEnd = existing.indexOf('var Ib=/^<whiteboard-view-context>');
}
if (prefixEnd === -1) {
  throw new Error('Could not locate ext-apps runtime boundary in bridge/daily/app/page.js');
}
const prefix = existing.slice(0, prefixEnd);

const src = fs.readFileSync(SRC, 'utf8');
const importLine = "import { App as HostApp } from '@modelcontextprotocol/ext-apps/app-with-deps';";
if (!src.includes(importLine)) {
  throw new Error('Expected HostApp import line in page.src.mjs');
}
const body = src
  .replace(importLine, 'const HostApp = oo;')
  .replace(/\bexport class App\b/, 'class App');

// Escape non-ASCII characters so output matches esbuild --charset=ascii
const asciiBody = body.replace(/[^\x00-\x7f]/g, ch => {
  const code = ch.codePointAt(0);
  if (code <= 0xffff) return '\\u' + code.toString(16).padStart(4, '0');
  const hi = Math.floor((code - 0x10000) / 0x400) + 0xd800;
  const lo = ((code - 0x10000) % 0x400) + 0xdc00;
  return '\\u' + hi.toString(16).padStart(4, '0') + '\\u' + lo.toString(16).padStart(4, '0');
});

const built = `${prefix}${MARKER}\nvar cn=(()=>{\n${asciiBody}\nreturn App;\n})();\nreturn kd(Lb);})();\n`;

if (/<\/script/i.test(built)) {
  throw new Error('Built page.js contains </script');
}
const looksSecret = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|(?:sk-|ghp_|github_pat_|AKIA|xoxb-)[A-Za-z0-9_-]{16,}|(?:api[_-]?key|token|secret|password)["']?\s*[:=]\s*["']?[^\s"',;\x00-\x1f]{16,}/i;
if (looksSecret.test(built)) {
  throw new Error('Built page.js triggered secret-pattern check');
}

fs.writeFileSync(OUT, built, 'utf8');
const check = spawnSync(process.execPath, ['--check', OUT], { encoding: 'utf8' });
if (check.status !== 0) {
  throw new Error('Syntax error in built page.js:\n' + check.stderr);
}
console.log(`Built ${path.relative(ROOT, OUT)} (${built.length} bytes, syntax OK)`);
