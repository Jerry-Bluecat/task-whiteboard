#!/usr/bin/env node
'use strict';

// Programmatic i18n & runtime quality audit for Task Whiteboard v0.23.0.
// Usage: node tools/i18n/audit.cjs [--strict]

const fs = require('node:fs');
const path = require('node:path');
const { scanJsStrings } = require('./scan-strings.cjs');

const ROOT = path.resolve(__dirname, '../..');
const EXPECTED_VERSION = '0.23.0';
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const STRICT = process.argv.includes('--strict');

const errors = [];
const warnings = [];

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function fail(msg) { errors.push(msg); }
function warn(msg) { warnings.push(msg); }

// 1. Version sync across runtime files
const ghost = JSON.parse(read('plugin/ghost.json'));
const workerSrc = read('plugin/node/worker.cjs');
const mcpSrc = read('bridge/daily/mcp.cjs');
if (ghost.version !== EXPECTED_VERSION) fail(`plugin/ghost.json version=${ghost.version}, expected ${EXPECTED_VERSION}`);
if (!workerSrc.includes(`const VERSION = '${EXPECTED_VERSION}'`)) fail(`plugin/node/worker.cjs VERSION mismatch`);
if (!mcpSrc.includes(`const SERVER_VERSION = '${EXPECTED_VERSION}'`)) fail(`bridge/daily/mcp.cjs SERVER_VERSION mismatch`);

// 2. Locales check
const enLocale = JSON.parse(read('plugin/locales/en.json'));
const zhLocale = JSON.parse(read('plugin/locales/zh-CN.json'));
if (enLocale.name !== 'Task Whiteboard') fail(`plugin/locales/en.json name="${enLocale.name}", expected "Task Whiteboard"`);
if (CJK_RE.test(JSON.stringify(enLocale))) fail('plugin/locales/en.json contains CJK characters');
if (/Chinese only/i.test(JSON.stringify(enLocale))) fail('plugin/locales/en.json still claims Chinese only');
if (zhLocale.name !== '任务白板') fail(`plugin/locales/zh-CN.json name="${zhLocale.name}", expected "任务白板"`);

// 3. ghost.json English check (allow protocol command and stage enum compatibility)
function walkGhost(obj, trail = '') {
  if (typeof obj === 'string') {
    if (CJK_RE.test(obj)) {
      if (trail === '.command' || trail.includes('.stage.enum[')) return;
      fail(`plugin/ghost.json CJK at ${trail}: ${obj.slice(0, 60)}`);
    }
  } else if (Array.isArray(obj)) {
    obj.forEach((v, i) => walkGhost(v, `${trail}[${i}]`));
  } else if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) walkGhost(v, `${trail}.${k}`);
  }
}
walkGhost(ghost);

// 4. English-only JS files
for (const rel of ['plugin/node/worker.cjs', 'bridge/daily/access.cjs', 'bridge/daily/mcp.cjs', 'bridge/daily/app/server.cjs']) {
  const src = read(rel);
  const items = scanJsStrings(src, 1);
  for (const it of items) {
    // Allow explicit Chinese legacy-board compatibility literals in server.cjs / mcp.cjs if any
    if (it.raw.includes('任务白板') && rel.includes('bridge/daily')) continue;
    fail(`${rel}:${it.line} contains CJK literal: ${it.raw.slice(0, 60)}`);
  }
}

// 5. plugin/ui/board.html strict audit
const boardHtml = read('plugin/ui/board.html');
const scriptTag = '<script type="module">';
const scriptStart = boardHtml.indexOf(scriptTag);
const scriptEnd = boardHtml.lastIndexOf('</script>');
const htmlBeforeScript = boardHtml.slice(0, scriptStart);
const bodyStart = htmlBeforeScript.indexOf('<body');
const htmlBody = htmlBeforeScript.slice(bodyStart);
const htmlWithoutComments = htmlBody
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/<script\b[^>]*type="application\/json"[^>]*>[\s\S]*?<\/script>/g, '');
const htmlLines = htmlWithoutComments.split('\n');
htmlLines.forEach((line, i) => {
  if (!CJK_RE.test(line)) return;
  fail(`plugin/ui/board.html HTML body line ~${i + 1} has CJK: ${line.trim().slice(0, 80)}`);
});

const script = boardHtml.slice(scriptStart, scriptEnd);
const baseLine = boardHtml.slice(0, scriptStart).split('\n').length;

// Extract embedded ZH_EN dictionary and check all tr() keys & non-CJK values
const dictMatch = /const ZH_EN = (\{[\s\S]*?\n\});/.exec(script);
if (!dictMatch) {
  fail('plugin/ui/board.html missing embedded ZH_EN dictionary');
} else {
  const embeddedDict = JSON.parse(dictMatch[1]);
  for (const [k, v] of Object.entries(embeddedDict)) {
    if (typeof v !== 'string' || !v.length) fail(`ZH_EN empty value for "${k}"`);
    else if (CJK_RE.test(v)) fail(`ZH_EN English value contains CJK for "${k}": "${v}"`);
  }
  const reTr = /\btr\((["'])((?:\\.|(?!\1).)*)\1\)/g;
  let m;
  while ((m = reTr.exec(script)) !== null) {
    if (!Object.prototype.hasOwnProperty.call(embeddedDict, m[2])) {
      fail(`plugin/ui/board.html tr("${m[2]}") missing in ZH_EN`);
    }
  }
}

// Check protected ranges & uncovered CJK literals in board.html script
function findRange(src, re) {
  const m = re.exec(src);
  return m ? [m.index, m.index + m[0].length] : null;
}

const protectedRanges = [
  findRange(script, /\/\* i18n-dict:start \*\/[\s\S]*?\/\* i18n-dict:end \*\//),
  findRange(script, /\/\/ === N61-PARSER-START ===[\s\S]*?\/\/ === N61-PARSER-END ===/),
  findRange(script, /\/\* sheet-layout:start[\s\S]*?sheet-layout:end \*\//),
  findRange(script, /const STICKER_ZH_ALIASES = \{[\s\S]*?\n  \};/),
  findRange(script, /const FILL_COLOR_LABELS = \{[\s\S]*?\};/),
  findRange(script, /const LINE_COLOR_LABELS = \{[\s\S]*?\};/),
  findRange(script, /const SIZE_LABELS = \{[\s\S]*?\};/),
  findRange(script, /const SIZE_OPTIONS = [\s\S]*?\)\);/),
  findRange(script, /const SHAPE_LABELS = \{[\s\S]*?\};/),
  findRange(script, /const LINK_KIND_META = \{[\s\S]*?\};/),
  findRange(script, /const ARROW_HEAD_LABELS = \{[\s\S]*?\};/),
  findRange(script, /const TOOLS = \[[\s\S]*?\n  \];/),
  findRange(script, /const STATUS_LABELS = \{[\s\S]*?\};/),
  findRange(script, /const EMPTY_STARTERS = \[[\s\S]*?\n  \];/),
  findRange(script, /const STICKY_EXTRA_COLORS = \[[\s\S]*?\n  \];/),
  findRange(script, /const MODULE_KIND_LABELS = \{[\s\S]*?\};/),
  findRange(script, /const ELEMENT_TYPE_CN = \{[\s\S]*?\};/),
  findRange(script, /const BRUSH_OPTIONS = \[[\s\S]*?\n  \];/),
  findRange(script, /const STICKER_PACKS = \[[\s\S]*?\n  \];/),
  findRange(script, /const VOTE_GLYPHS = \[[\s\S]*?\n  \];/),
  findRange(script, /const ACTION_STATUS_LABELS = \{[\s\S]*?\};/),
  findRange(script, /let where = "没连上";[^\n]*\n\s*let places = \[[^\n]+\];/),
  findRange(script, /\/\/ ACTION-EFFECTIVE-BEGIN[\s\S]*?\/\/ ACTION-EFFECTIVE-END/),
].filter(Boolean);

const inProtected = (pos) => protectedRanges.some(([a, b]) => pos >= a && pos < b);

function argIndexInBi(src, pos) {
  const before = src.slice(Math.max(0, pos - 700), pos);
  const biIdx = before.lastIndexOf('bi(');
  if (biIdx === -1) return -1;
  const inside = before.slice(biIdx + 3);
  let d = 0, commas = 0;
  const tplStack = []; // tracks nested `${...}` brace depth inside template literals
  let q = null;
  for (let k = 0; k < inside.length; k++) {
    const c = inside[k];
    if (q === '"' || q === "'") {
      if (c === '\\') k++;
      else if (c === q) q = null;
      continue;
    }
    if (q === '`') {
      if (c === '\\') { k++; continue; }
      if (c === '$' && inside[k + 1] === '{') {
        tplStack.push(0);
        q = null;
        k++;
        continue;
      }
      if (c === '`') { q = null; continue; }
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (tplStack.length) {
      if (c === '{') tplStack[tplStack.length - 1]++;
      else if (c === '}') {
        if (tplStack[tplStack.length - 1] === 0) {
          tplStack.pop();
          q = '`';
        } else {
          tplStack[tplStack.length - 1]--;
        }
      }
      continue;
    }
    if (c === '(') d++;
    else if (c === ')') d--;
    else if (c === ',' && d === 0) commas++;
  }
  return d === 0 && tplStack.length === 0 ? commas : -1;
}

const jsItems = scanJsStrings(script, baseLine);
for (const it of jsItems) {
  if (inProtected(it.start)) continue;
  const before = script.slice(Math.max(0, it.start - 40), it.start).trimEnd();
  if (/\btr\(\s*$/.test(before)) continue;
  const biArg = argIndexInBi(script, it.start);
  if (biArg === 1) continue;
  if (biArg === 0) {
    fail(`plugin/ui/board.html:${it.line} CJK in English (1st) arg of bi(): ${it.raw.slice(0, 60)}`);
    continue;
  }
  const after = script.slice(it.end, it.end + 10).trimStart();
  if (it.kind === 'str' && after.startsWith(':') && (before.endsWith('{') || before.endsWith(','))) continue;
  if (it.kind === 'str' && /\bcase$/.test(before)) continue;
  fail(`plugin/ui/board.html:${it.line} uncovered CJK literal: ${it.raw.slice(0, 60)}`);
}

// 6. bridge/daily/app/page.src.mjs check
const pageSrc = read('bridge/daily/app/page.src.mjs');
const pageI18nZh = findRange(pageSrc, /\bzh:\s*\{[\s\S]*?\n  \},/);
const pageItems = scanJsStrings(pageSrc, 1);
for (const it of pageItems) {
  if (pageI18nZh && it.start >= pageI18nZh[0] && it.start < pageI18nZh[1]) continue;
  if (it.raw === '"中文"' || it.raw === "'中文'") continue;
  const biArg = argIndexInBi(pageSrc, it.start);
  if (biArg === 1) continue;
  fail(`bridge/daily/app/page.src.mjs:${it.line} uncovered CJK literal: ${it.raw.slice(0, 60)}`);
}

// 7. Byte-identical invariants between main.js and board.html
const mainJs = read('plugin/main.js');
function checkIdenticalBlock(name, startMark, endMark, normalizeLines = false) {
  const grab = (s) => {
    const a = s.indexOf(startMark);
    const b = s.indexOf(endMark);
    if (a < 0 || b < a) return null;
    const slice = s.slice(a, b + endMark.length);
    return normalizeLines ? slice.split('\n').map(l => l.trim()).filter(Boolean).join('\n') : slice;
  };
  const m = grab(mainJs);
  const h = grab(boardHtml);
  if (!m || !h) fail(`Missing ${name} markers`);
  else if (m !== h) fail(`${name} diverged between plugin/main.js and plugin/ui/board.html`);
}
checkIdenticalBlock('N61-PARSER', '// === N61-PARSER-START ===', '// === N61-PARSER-END ===');
checkIdenticalBlock('sheet-layout', '/* sheet-layout:start', 'sheet-layout:end */');
checkIdenticalBlock('ACTION-EFFECTIVE', '// ACTION-EFFECTIVE-BEGIN', '// ACTION-EFFECTIVE-END', true);
if (!boardHtml.includes('needs_review: "需复核"')) fail('plugin/ui/board.html missing canonical needs_review: "需复核"');
if (boardHtml.includes('URL.createObjectURL')) fail('plugin/ui/board.html must not use URL.createObjectURL');

// 8. Check personal path leaks across modified runtime files
const LEAK_RE = /\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+|skill-pilot/i;
for (const rel of [
  'plugin/ghost.json', 'plugin/locales/en.json', 'plugin/locales/zh-CN.json',
  'plugin/main.js', 'plugin/node/worker.cjs', 'plugin/ui/board.html',
  'bridge/daily/access.cjs', 'bridge/daily/mcp.cjs',
  'bridge/daily/app/server.cjs', 'bridge/daily/app/page.src.mjs', 'bridge/daily/app/page.js',
]) {
  const src = read(rel);
  const m = LEAK_RE.exec(src);
  if (m) {
    // Allow generic regex literal `/^\/Users\/[^/]+/` used to redact paths
    const ctx = src.slice(Math.max(0, m.index - 20), m.index + 30);
    if (!ctx.includes('^\\/Users\\/[^/]+')) {
      fail(`${rel} matched leak pattern: ${m[0]} (context: ${ctx.replace(/\n/g, ' ')})`);
    }
  }
}

if (warnings.length) {
  console.warn(`Warnings (${warnings.length}):`);
  for (const w of warnings) console.warn('  WARN:', w);
}
if (errors.length) {
  console.error(`Audit FAILED with ${errors.length} error(s):`);
  for (const e of errors.slice(0, 60)) console.error('  ERR:', e);
  if (errors.length > 60) console.error(`  ... and ${errors.length - 60} more`);
  process.exit(1);
}
console.log(`Audit PASSED (${EXPECTED_VERSION}, 0 errors, ${warnings.length} warnings${STRICT ? ', strict' : ''})`);
