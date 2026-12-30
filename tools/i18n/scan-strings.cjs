#!/usr/bin/env node
'use strict';

// Regex-aware JS string/template extractor for board.html i18n auditing & migration.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../..');
const CJK_RE = /[\u4e00-\u9fff]/;

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'else', 'do', 'yield', 'await',
]);

function scanJsStrings(src, baseLine = 1) {
  const results = [];
  const n = src.length;
  let i = 0;
  let line = baseLine;
  let prevTokenType = 'punct'; // 'ident' | 'num' | 'close' | 'punct'
  let prevIdent = '';
  const tplBraceStack = [];

  const canStartRegex = () => {
    if (prevTokenType === 'punct') return true;
    if (prevTokenType === 'ident' && REGEX_PREV_KEYWORDS.has(prevIdent)) return true;
    return false;
  };

  while (i < n) {
    const ch = src[i];
    const nx = src[i + 1];

    if (ch === '\n') { line++; i++; continue; }
    if (/\s/.test(ch)) { i++; continue; }

    // Line comment
    if (ch === '/' && nx === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    // Block comment
    if (ch === '/' && nx === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') line++;
        i++;
      }
      i += 2;
      continue;
    }
    // Regex literal
    if (ch === '/' && canStartRegex()) {
      i++;
      let inClass = false;
      while (i < n) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === '[') { inClass = true; i++; continue; }
        if (src[i] === ']') { inClass = false; i++; continue; }
        if (src[i] === '/' && !inClass) { i++; break; }
        if (src[i] === '\n') { line++; i++; break; }
        i++;
      }
      while (i < n && /[a-z]/i.test(src[i])) i++;
      prevTokenType = 'close';
      prevIdent = '';
      continue;
    }
    // Single or double quoted string
    if (ch === '"' || ch === "'") {
      const q = ch;
      const start = i;
      const startLine = line;
      i++;
      while (i < n && src[i] !== q) {
        if (src[i] === '\\') {
          if (src[i + 1] === '\n') line++;
          i += 2;
          continue;
        }
        if (src[i] === '\n') line++;
        i++;
      }
      i++;
      const raw = src.slice(start, i);
      if (CJK_RE.test(raw)) {
        results.push({ kind: 'str', start, end: i, line: startLine, raw });
      }
      prevTokenType = 'close';
      prevIdent = '';
      continue;
    }
    // Template literal (may contain ${...} expressions)
    if (ch === '`') {
      const start = i;
      const startLine = line;
      i++;
      let depth = 0;
      while (i < n) {
        if (src[i] === '\\') {
          if (src[i + 1] === '\n') line++;
          i += 2;
          continue;
        }
        if (src[i] === '$' && src[i + 1] === '{') {
          depth++;
          i += 2;
          continue;
        }
        if (src[i] === '}' && depth > 0) {
          depth--;
          i++;
          continue;
        }
        if (src[i] === '`' && depth === 0) {
          i++;
          break;
        }
        // Handle nested quotes inside ${...}
        if (depth > 0 && (src[i] === '"' || src[i] === "'")) {
          const qq = src[i++];
          while (i < n && src[i] !== qq) {
            if (src[i] === '\\') { i += 2; continue; }
            if (src[i] === '\n') line++;
            i++;
          }
          i++;
          continue;
        }
        if (src[i] === '\n') line++;
        i++;
      }
      const raw = src.slice(start, i);
      if (CJK_RE.test(raw)) {
        results.push({ kind: 'tpl', start, end: i, line: startLine, raw });
      }
      prevTokenType = 'close';
      prevIdent = '';
      continue;
    }

    // Identifiers / keywords
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i++;
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) i++;
      prevIdent = src.slice(start, i);
      prevTokenType = 'ident';
      continue;
    }
    // Numbers
    if (/[0-9]/.test(ch)) {
      i++;
      while (i < n && /[0-9a-fA-FxXoObBn._]/.test(src[i])) i++;
      prevTokenType = 'num';
      prevIdent = '';
      continue;
    }
    // Punctuation
    if (ch === ')' || ch === ']' || ch === '}') {
      prevTokenType = 'close';
    } else {
      prevTokenType = 'punct';
    }
    prevIdent = '';
    i++;
  }
  return results;
}

if (require.main === module) {
  const html = fs.readFileSync(path.join(ROOT, 'plugin/ui/board.html'), 'utf8');
  const scriptStart = html.indexOf('<script type="module">');
  const baseLine = html.slice(0, scriptStart).split('\n').length;
  let script = html.slice(scriptStart);
  script = script.replace(/\/\* i18n-dict:start \*\/[\s\S]*?\/\* i18n-dict:end \*\//g, m => m.replace(/[^\n]/g, ' '));
  script = script.replace(/\/\/ === N61-PARSER-START ===[\s\S]*?\/\/ === N61-PARSER-END ===/g, m => m.replace(/[^\n]/g, ' '));
  script = script.replace(/\/\* sheet-layout:start[\s\S]*?sheet-layout:end \*\//g, m => m.replace(/[^\n]/g, ' '));

  const items = scanJsStrings(script, baseLine);
  // Filter out strings already inside bi(..., <this>)
  const uncovered = items.filter(it => {
    const before = script.slice(Math.max(0, it.start - 500), it.start);
    // Check if preceded by bi( <en>,
    const m = /bi\([^;{}]*,\s*$/.exec(before);
    return !m;
  });
  const strs = new Map();
  const tpls = [];
  for (const it of uncovered) {
    if (it.kind === 'str') {
      const k = it.raw.slice(1, -1);
      (strs.get(k) ?? strs.set(k, []).get(k)).push(it.line);
    } else {
      tpls.push(it);
    }
  }
  const mode = process.argv[2] || 'summary';
  if (mode === 'summary') {
    console.log(`Total CJK literals: ${items.length}, uncovered: ${uncovered.length} (unique static: ${strs.size}, templates: ${tpls.length})`);
  } else if (mode === 'strs') {
    let idx = 0;
    for (const [k, ls] of strs) console.log(`${++idx}|${ls[0]}|${JSON.stringify(k)}`);
  } else if (mode === 'tpls') {
    tpls.forEach((t, idx) => console.log(`${idx + 1}|${t.line}|${t.raw.replace(/\n/g, '\\n')}`));
  }
}

module.exports = { scanJsStrings };
