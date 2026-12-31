#!/usr/bin/env node
'use strict';

// End-to-end headless browser verification & visual capture for 0.23.0 Split-Lines
// ("旧版贴在模块下、新模块连线拆出来", docs/44-split-lines.md).
// Uses Playwright's dedicated chrome-headless-shell + simulated host work/agy-preview/task-host.cjs.
// Saves screenshots to SHOTS_DIR env var (or os.tmpdir() if unset).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SHOTS_DIR = process.env.SHOTS_DIR
  ? path.resolve(process.env.SHOTS_DIR)
  : path.join(os.tmpdir(), 'task-whiteboard-split-shots');
const { calls: SPLIT_DEMO_CALLS } = require(path.join(__dirname, 'fixtures/split-demo.cjs'));

const CDP_CALL_TIMEOUT_MS = 12_000;
const OVERALL_WATCHDOG_MS = 65_000;

const activeChildren = new Set();
function trackChild(child) {
  activeChildren.add(child);
  child.once('exit', () => activeChildren.delete(child));
  return child;
}
function killAllChildren() {
  for (const ch of activeChildren) {
    try { ch.kill('SIGKILL'); } catch {}
  }
  activeChildren.clear();
}

const watchdog = setTimeout(() => {
  console.error(`SPLIT VERIFICATION WATCHDOG EXCEEDED (${OVERALL_WATCHDOG_MS}ms); terminating children`);
  killAllChildren();
  process.exit(124);
}, OVERALL_WATCHDOG_MS);
watchdog.unref();

process.on('SIGINT', () => { killAllChildren(); process.exit(130); });
process.on('SIGTERM', () => { killAllChildren(); process.exit(143); });

const sleep = ms => new Promise(r => setTimeout(r, ms));

function findHeadlessShell() {
  const base = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  if (!fs.existsSync(base)) throw new Error(`Playwright cache not found at ${base}`);
  const dirs = fs.readdirSync(base)
    .filter(d => d.startsWith('chromium_headless_shell-'))
    .sort((a, b) => Number(b.split('-').pop()) - Number(a.split('-').pop()));
  for (const d of dirs) {
    const p1 = path.join(base, d, 'chrome-headless-shell-mac-arm64/chrome-headless-shell');
    if (fs.existsSync(p1)) return p1;
    const p2 = path.join(base, d, 'chrome-headless-shell-mac-x64/chrome-headless-shell');
    if (fs.existsSync(p2)) return p2;
  }
  throw new Error('Could not locate chrome-headless-shell in Playwright cache');
}

function startTaskHost() {
  return new Promise((resolve, reject) => {
    const child = trackChild(spawn(process.execPath, [path.join(ROOT, 'work/agy-preview/task-host.cjs')], {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, WB_PROJECT: '' },
    }));
    let buf = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {}; reject(new Error('task-host timeout')); }, 10_000);
    child.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        clearTimeout(timer);
        try {
          const { url } = JSON.parse(buf.slice(0, nl));
          resolve({ child, url });
        } catch (err) {
          try { child.kill('SIGKILL'); } catch {}
          reject(err);
        }
      }
    });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('exit', code => { clearTimeout(timer); if (!buf.includes('\n')) reject(new Error(`task-host exited ${code}`)); });
  });
}

function startBrowser(bin, userDataDir, lang = 'zh-CN') {
  return new Promise((resolve, reject) => {
    const child = trackChild(spawn(bin, [
      '--headless',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      `--lang=${lang}`,
      '--window-size=1440,900',
      'about:blank',
    ], { stdio: ['ignore', 'pipe', 'pipe'] }));
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { child.kill('SIGKILL'); } catch {}
        reject(new Error(`Browser launch timeout. stderr:\n${stderr}`));
      }
    }, 12_000);
    child.stderr.on('data', chunk => {
      stderr += chunk.toString('utf8');
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ child, browserWs: m[1] });
      }
    });
    child.on('error', err => { if (!settled) { settled = true; clearTimeout(timer); reject(err); } });
    child.on('exit', code => { if (!settled) { settled = true; clearTimeout(timer); reject(new Error(`Browser exited ${code}. stderr:\n${stderr}`)); } });
  });
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    this.closed = false;
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method && this.handlers.has(msg.method)) {
        for (const fn of this.handlers.get(msg.method)) fn(msg.params, msg.sessionId);
      }
    });
    ws.addEventListener('close', () => {
      this.closed = true;
      for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('CDP WebSocket closed')); }
      this.pending.clear();
    });
  }
  static connect(wsUrl) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => { try { ws.close(); } catch {}; reject(new Error('CDP connect timeout')); }, 10_000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(new CDP(ws)); });
      ws.addEventListener('error', err => { clearTimeout(timer); reject(err); });
    });
  }
  send(method, params = {}, sessionId = undefined) {
    if (this.closed) return Promise.reject(new Error(`CDP closed before ${method}`));
    const id = this.nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, CDP_CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify(payload));
    });
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  close() {
    this.closed = true;
    try { this.ws.close(); } catch {}
  }
}

async function hostCall(hostUrl, task, tool, args, caller = 'model') {
  const res = await fetch(`${hostUrl}call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task, tool, args, caller }),
  });
  const body = await res.json();
  if (!body?.structuredContent?.ok) {
    throw new Error(`hostCall ${tool} failed: ${JSON.stringify(body?.structuredContent || body)}`);
  }
  return body.structuredContent;
}

async function openSession(cdp, url, width = 1440, height = 900) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false }, sessionId);

  const pageErrors = [];
  cdp.on('Runtime.exceptionThrown', params => {
    const desc = params?.exceptionDetails?.exception?.description || params?.exceptionDetails?.text || 'exception';
    pageErrors.push(desc);
  });

  const evalBoard = async (fn, ...args) => {
    const expr = `(async () => {
      const f = document.getElementById('f');
      const w = f.contentWindow;
      const d = f.contentDocument;
      return await (${fn.toString()})(w, d, ...${JSON.stringify(args)});
    })()`;
    const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) {
      throw new Error(`evalBoard error: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    }
    return r.result?.value;
  };

  await cdp.send('Page.navigate', { url }, sessionId);
  for (let i = 0; i < 60; i++) {
    const ok = await evalBoard((w, d) => Boolean(d && d.getElementById('layer-elements') && d.getElementById('layer-elements').children.length > 0)).catch(() => false);
    if (ok) break;
    await sleep(100);
  }
  await sleep(260);

  const shot = async (filename) => {
    fs.mkdirSync(SHOTS_DIR, { recursive: true });
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    fs.writeFileSync(path.join(SHOTS_DIR, filename), Buffer.from(data, 'base64'));
  };

  const setLang = async (lang) => {
    await evalBoard(async (w, d, nextLang) => {
      const want = nextLang === 'zh' ? 'zh-CN' : 'en';
      if (d.documentElement.lang !== want) {
        d.getElementById('lang-toggle-btn').click();
        await new Promise(r => setTimeout(r, 200));
      }
    }, lang);
    await sleep(120);
  };

  const close = async () => {
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  };

  return { sessionId, pageErrors, evalBoard, shot, setLang, close };
}

// Programmatic geometry invariant check:
// 1. Every .wb-mod-from height === mark.up (±1px), every .wb-mod-tail height === mark.down (±1px),
//    every .wb-mod-tail-seg height === seg.h (±1px).
// 2. Every routed split-link segment does NOT cross ANY card box (including card's up/down strips).
// 3. No two cards in the same sheet overlap (including up/down strips).
async function verifySplitInvariants(evalBoard, hostUrl, task, label) {
  const boardRead = await hostCall(hostUrl, task, 'board_read', { op: 'list', peek: true });
  const elements = boardRead.docs || [];
  const threadEl = elements.find(e => e.data?.type === 'module' && e.data?.kind === 'thread');
  assert.ok(threadEl, `${label}: missing __thread element`);
  const marks = threadEl.data.content?.marks || [];
  const marksByKey = new Map(marks.map(m => [m.key, m]));
  const expectedCards = elements
    .filter(e => e.data?.type === 'module' && e.data?.kind !== 'sheet' && e.data?.kind !== 'thread' && e.data?.kind !== 'needs')
    .map(e => {
      const m = marksByKey.get(e.data.key);
      const up = Number(m?.up) || 0;
      const down = Number(m?.down) || 0;
      return {
        id: e.doc_id,
        key: e.data.key,
        kind: e.data.kind,
        zone: e.data.zone || null,
        wide: Number(e.data.content?.wide) || 0,
        x: Number(e.data.x),
        y: Number(e.data.y),
        w: Number(e.data.w),
        h: Number(e.data.h),
        up,
        down,
      };
    });

  const domData = await evalBoard((w, d) => {
    const fromHeights = [...d.querySelectorAll('.wb-module .wb-mod-from')].map(el => ({
      key: el.closest('.wb-module')?.dataset?.modKey,
      h: el.offsetHeight,
      scrollW: el.querySelector('.wb-mod-from-text')?.scrollWidth || 0,
      clientW: el.querySelector('.wb-mod-from-text')?.clientWidth || 0,
    }));
    const tailHeights = [...d.querySelectorAll('.wb-module .wb-mod-tail')].map(el => ({
      key: el.closest('.wb-module')?.dataset?.modKey,
      h: el.offsetHeight,
      segs: [...el.querySelectorAll('.wb-mod-tail-seg')].map(s => ({
        idea: s.dataset.tailIdea,
        h: s.offsetHeight,
        scrollH: s.scrollHeight,
      })),
    }));
    const links = [...d.querySelectorAll('svg.wb-sheet-split-links path.wb-split-link-path')].map(p => ({
      from: p.dataset.linkFrom,
      to: p.dataset.linkTo,
      points: JSON.parse(p.dataset.points || '[]'),
    }));
    const hiddenGutters = [...d.querySelectorAll('svg.wb-sheet-arrows g[data-gutter-idx]')]
      .filter(g => g.style.display === 'none')
      .map(g => Number(g.getAttribute('data-gutter-idx')));
    return { fromHeights, tailHeights, links, hiddenGutters };
  });

  // 1. Check every `from` & `tail` DOM height matches backend spec ±1px
  const expectedFromKeys = marks.filter(m => m.from && m.up > 0).map(m => m.key).sort();
  assert.deepEqual(domData.fromHeights.map(f => f.key).sort(), expectedFromKeys, `${label}: from strip keys mismatch`);
  for (const fh of domData.fromHeights) {
    const m = marksByKey.get(fh.key);
    assert.ok(Math.abs(fh.h - m.up) <= 1, `${label}: from height mismatch on ${fh.key}: DOM=${fh.h}, spec=${m.up}`);
  }

  const expectedTailKeys = marks.filter(m => Array.isArray(m.tail) && m.tail.length && m.down > 0).map(m => m.key).sort();
  assert.deepEqual(domData.tailHeights.map(t => t.key).sort(), expectedTailKeys, `${label}: tail strip keys mismatch`);
  for (const th of domData.tailHeights) {
    const m = marksByKey.get(th.key);
    assert.ok(Math.abs(th.h - m.down) <= 1, `${label}: tail total height mismatch on ${th.key}: DOM=${th.h}, spec=${m.down}`);
    assert.equal(th.segs.length, m.tail.length, `${label}: tail segment count mismatch on ${th.key}`);
    for (let i = 0; i < th.segs.length; i++) {
      assert.ok(Math.abs(th.segs[i].h - m.tail[i].h) <= 1, `${label}: tail seg ${th.segs[i].idea} height DOM=${th.segs[i].h}, spec=${m.tail[i].h}`);
      assert.ok(th.segs[i].scrollH <= th.segs[i].h + 1, `${label}: tail seg ${th.segs[i].idea} overflowed: scrollH=${th.segs[i].scrollH} > h=${th.segs[i].h}`);
    }
  }

  // 2. Check no two cards (including up/down strips) overlap each other
  const cardBoxes = expectedCards.map(c => ({
    key: c.key,
    l: c.x,
    r: c.x + c.w,
    t: c.y - c.up,
    b: c.y + c.h + c.down,
  }));
  for (let i = 0; i < cardBoxes.length; i++) {
    for (let j = i + 1; j < cardBoxes.length; j++) {
      const a = cardBoxes[i], b = cardBoxes[j];
      const ox = Math.min(a.r, b.r) - Math.max(a.l, b.l);
      const oy = Math.min(a.b, b.b) - Math.max(a.t, b.t);
      assert.ok(!(ox > 0.5 && oy > 0.5), `${label}: cards ${a.key} and ${b.key} overlap by (${ox}, ${oy})`);
    }
  }

  // 3. Check EVERY split-link polyline segment does NOT penetrate ANY card box (including up/down!)
  assert.ok(domData.links.length > 0, `${label}: expected split links to be rendered`);
  const EPS = 0.5;
  for (const ln of domData.links) {
    assert.ok(ln.points.length >= 2, `${label}: link ${ln.from}->${ln.to} has <2 points`);
    for (let k = 1; k < ln.points.length; k++) {
      const [x1, y1] = ln.points[k - 1];
      const [x2, y2] = ln.points[k];
      const minX = Math.min(x1, x2), maxX = Math.max(x1, x2);
      const minY = Math.min(y1, y2), maxY = Math.max(y1, y2);
      const isHoriz = Math.abs(y1 - y2) < 0.5;
      const isVert = Math.abs(x1 - x2) < 0.5;
      assert.ok(isHoriz || isVert, `${label}: non-orthogonal segment in ${ln.from}->${ln.to}: (${x1},${y1})->(${x2},${y2})`);
      for (const box of cardBoxes) {
        if (isHoriz) {
          // Horizontal line at y = y1 crosses interior of box iff y1 strictly inside (t, b) and [minX, maxX] overlaps (l, r)
          if (y1 > box.t + EPS && y1 < box.b - EPS && maxX > box.l + EPS && minX < box.r - EPS) {
            throw new Error(`${label}: link ${ln.from}->${ln.to} horizontal seg (${x1},${y1})->(${x2},${y2}) intersects card ${box.key} [${box.l},${box.t},${box.r},${box.b}]`);
          }
        } else {
          // Vertical line at x = x1 crosses interior of box iff x1 strictly inside (l, r) and [minY, maxY] overlaps (t, b)
          if (x1 > box.l + EPS && x1 < box.r - EPS && maxY > box.t + EPS && minY < box.b - EPS) {
            throw new Error(`${label}: link ${ln.from}->${ln.to} vertical seg (${x1},${y1})->(${x2},${y2}) intersects card ${box.key} [${box.l},${box.t},${box.r},${box.b}]`);
          }
        }
      }
    }
  }
  return domData;
}

async function main() {
  const bin = findHeadlessShell();
  console.log(`Using Playwright headless shell: ${path.basename(bin)}`);

  const { child: hostProc, url: hostUrl } = await startTaskHost();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-split-'));
  const { child: browserProc, browserWs } = await startBrowser(bin, userDataDir, 'zh-CN');
  const cdp = await CDP.connect(browserWs);

  try {
    // =========================================================================
    // [1/2] Board 1: tools/fixtures/split-demo.cjs (all 7 cases)
    // =========================================================================
    const taskSplit = 'split_demo';
    for (const callArgs of SPLIT_DEMO_CALLS) {
      await hostCall(hostUrl, taskSplit, 'board_draw', callArgs);
    }

    const sLight = await openSession(cdp, `${hostUrl}?task=${taskSplit}&theme=light`, 1440, 900);
    await sLight.setLang('zh');

    // Programmatic height & line-vs-card invariants
    const inv1 = await verifySplitInvariants(sLight.evalBoard, hostUrl, taskSplit, 'split-demo initial ZH');
    assert.equal(inv1.links.length, 5, `Expected 5 split links (guard, shake, word, uncle, cup), got ${inv1.links.length}`);

    // Verify all 7 visual cases + zone bar excludes v2 thread + gray card has no old-version flip
    const staticCheck = await sLight.evalBoard(async (w, d) => {
      const zoneBtns = [...d.querySelectorAll('#sheet-zone-bar .sheet-zone-btn')].map(b => b.textContent.trim());
      const v2Line = d.querySelector('.wb-module.kind-thread.is-v2');
      const v2BtnText = v2Line?.querySelector('.wb-thread-v2-btn')?.textContent?.trim() || '';
      const v2Bg = v2Line ? getComputedStyle(v2Line).backgroundColor : '';
      const v2H = v2Line?.offsetHeight || 0;
      const oldCard = d.querySelector('.wb-module.kind-old[data-mod-key="slogan"]');
      const oldTitle = oldCard?.querySelector('.wb-mod-old-title s')?.textContent?.trim() || '';
      const oldX = oldCard?.querySelector('.wb-mod-old-x')?.textContent?.trim() || '';
      const nightMore = d.querySelector('.wb-module[data-mod-key="night"] .wb-mod-tail-more')?.textContent?.trim() || '';
      const boxUsed = d.querySelector('.wb-module[data-mod-key="box"] .wb-mod-tail-row.is-used')?.textContent?.trim() || '';
      const boxCuts = d.querySelectorAll('.wb-module[data-mod-key="box"] .wb-mod-tail-row.is-cut').length;
      const boxRest = d.querySelector('.wb-module[data-mod-key="box"] .wb-mod-tail-row.is-rest')?.textContent?.trim() || '';
      const guardFrom = d.querySelector('.wb-module[data-mod-key="guard"] .wb-mod-from')?.textContent?.trim() || '';

      // Select gray card `slogan` and check it CANNOT flip old versions
      const r = oldCard.getBoundingClientRect();
      oldCard.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 3, clientX: r.left + 20, clientY: r.top + 10 }));
      w.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 3, clientX: r.left + 20, clientY: r.top + 10 }));
      await new Promise(res => setTimeout(res, 220));
      const oldHasHistory = Boolean(d.querySelector('#a-float-bar [data-bar-ctrl="module-history"]'));
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(res => setTimeout(res, 80));

      return { zoneBtns, v2BtnText, v2Bg, v2H, oldTitle, oldX, oldHasHistory, nightMore, boxUsed, boxCuts, boxRest, guardFrom };
    });
    assert.ok(!staticCheck.zoneBtns.includes('思路线'), `v2 thread must NOT be in zone bar: ${JSON.stringify(staticCheck.zoneBtns)}`);
    assert.equal(staticCheck.v2H, 56, `Expected v2 thread height 56, got ${staticCheck.v2H}`);
    assert.equal(staticCheck.v2BtnText, '另外放弃过 1 条想法，图上没有对应的模块 · 点开看');
    assert.equal(staticCheck.oldX, '✕');
    assert.equal(staticCheck.oldTitle, '三句口号先挑一句');
    assert.equal(staticCheck.oldHasHistory, false, 'Gray card (kind: old) must NOT show history flip controls');
    assert.equal(staticCheck.nightMore, '更早还有 1 条');
    assert.ok(staticCheck.boxUsed.includes('喝完早点睡') && staticCheck.boxUsed.includes('拆成「1 保安」'), staticCheck.boxUsed);
    assert.equal(staticCheck.boxCuts, 3);
    assert.equal(staticCheck.boxRest, '另外 1 句也不要');
    assert.ok(staticCheck.guardFrom.startsWith('来自“喝完早点睡”'), staticCheck.guardFrom);

    // Screenshot 1: 1440 light ZH overview
    await sLight.shot('split-1440-light-zh.png');

    // Interactive Test A: Click gray tail segment -> popover detail + Escape close + focus return
    const tailPop = await sLight.evalBoard(async (w, d) => {
      const seg = d.querySelector('.wb-module[data-mod-key="night"] .wb-mod-tail-seg[data-tail-idea="proof"]');
      if (!seg) throw new Error('Missing night/proof tail segment');
      seg.click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (!d.getElementById('thread-popover').hidden && d.querySelector('#thread-popover .tp-why')) break;
      }
      const pop = d.getElementById('thread-popover');
      const text = pop.innerText;
      const hasRefs = pop.querySelectorAll('.tp-ref-viewport').length > 0;
      return { text, hasRefs };
    });
    assert.ok(tailPop.text.includes('每句都配依据') && tailPop.text.includes('太像报告，不像故事'), tailPop.text);
    assert.equal(tailPop.hasRefs, true, 'Expected scaled old module ref in tail detail popover');
    await sLight.shot('split-popover-tail.png');

    const escClose = await sLight.evalBoard(async (w, d) => {
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 60));
      return {
        hidden: d.getElementById('thread-popover').hidden,
        focusedIdea: d.activeElement?.dataset?.tailIdea || null,
      };
    });
    assert.equal(escClose.hidden, true, 'Escape must close popover');
    assert.equal(escClose.focusedIdea, 'proof', 'Escape must restore focus to tail segment');

    // Interactive Test B: Keyboard Enter on tail segment opens popover
    const kbOpen = await sLight.evalBoard(async (w, d) => {
      const seg = d.querySelector('.wb-module[data-mod-key="box"] .wb-mod-tail-seg[data-tail-idea="heat"]');
      seg.focus();
      seg.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (!d.getElementById('thread-popover').hidden && d.querySelector('#thread-popover .tp-why')) break;
      }
      const txt = d.getElementById('thread-popover').innerText;
      d.querySelector('#thread-popover .tp-close').click();
      await new Promise(r => setTimeout(r, 60));
      return { txt, focusedAfterX: d.activeElement?.dataset?.tailIdea || null, hidden: d.getElementById('thread-popover').hidden };
    });
    assert.ok(kbOpen.txt.includes('同桌故事加热点'), kbOpen.txt);
    assert.equal(kbOpen.hidden, true, '× must close popover');
    assert.equal(kbOpen.focusedAfterX, 'heat', '× must restore focus to tail segment');

    // Interactive Test C: For EVERY `.wb-mod-tail-more` button on the board, button count === title count === list count === backend tail[].moreIds
    const boardReadForMore = await hostCall(hostUrl, taskSplit, 'board_read', { op: 'list', peek: true });
    const threadDocForMore = (boardReadForMore.docs || []).find(e => e.data?.type === 'module' && e.data?.kind === 'thread');
    const expectedMoreMap = {};
    for (const m of (threadDocForMore?.data?.content?.marks || [])) {
      for (const seg of (m.tail || [])) {
        if (seg.more > 0) expectedMoreMap[m.key] = { more: seg.more, moreIds: seg.moreIds || [] };
      }
    }
    const moreFlow = await sLight.evalBoard(async (w, d) => {
      const moreBtns = [...d.querySelectorAll('.wb-mod-tail-more')];
      const results = [];
      for (const btn of moreBtns) {
        const modKey = btn.closest('.wb-module')?.dataset?.modKey;
        const btnText = btn.textContent.trim();
        btn.click();
        await new Promise(r => setTimeout(r, 80));
        const titleText = d.querySelector('#thread-popover .tp-title')?.textContent?.trim() || '';
        const listItems = [...d.querySelectorAll('#thread-popover .tp-more-item')].map(el => el.dataset.moreIdeaKey);
        let detailTxt = '';
        let backToListCount = 0;
        if (listItems.length > 0) {
          d.querySelector('#thread-popover .tp-more-item').click();
          for (let i = 0; i < 30; i++) {
            await new Promise(r => setTimeout(r, 80));
            if (d.querySelector('#thread-popover .tp-why')) break;
          }
          detailTxt = d.getElementById('thread-popover').innerText;
          d.querySelector('#thread-popover .tp-back').click();
          await new Promise(r => setTimeout(r, 60));
          backToListCount = d.querySelectorAll('#thread-popover .tp-more-item').length;
        }
        d.querySelector('#thread-popover .tp-close').click();
        await new Promise(r => setTimeout(r, 60));
        results.push({
          modKey,
          btnText,
          titleText,
          listItems,
          detailTxt,
          backToListCount,
          focusedMore: d.activeElement?.dataset?.tailMore || null,
        });
      }
      return results;
    });
    assert.equal(moreFlow.length, Object.keys(expectedMoreMap).length, 'Every module with moreIds must render a more button');
    assert.ok(moreFlow.length >= 1, 'Expected at least 1 more button on split-demo');
    for (const r of moreFlow) {
      const exp = expectedMoreMap[r.modKey];
      assert.ok(exp, `Unexpected more button on ${r.modKey}`);
      const btnN = Number((r.btnText.match(/(\d+)/) || [])[1]);
      const titleN = Number((r.titleText.match(/(\d+)/) || [])[1]);
      assert.equal(btnN, exp.more, `${r.modKey}: button count mismatch (${r.btnText})`);
      assert.equal(titleN, exp.more, `${r.modKey}: popover title count mismatch (${r.titleText})`);
      assert.equal(r.titleText, `更早放弃的 ${exp.more} 条`, `${r.modKey}: unexpected popover title ${r.titleText}`);
      assert.equal(r.listItems.length, exp.more, `${r.modKey}: list item count must equal button/title count`);
      assert.deepEqual(r.listItems, exp.moreIds, `${r.modKey}: list items must match backend moreIds exactly`);
      assert.equal(r.backToListCount, exp.more, `${r.modKey}: Back must return to exact moreIds list`);
    }
    const nightMore = moreFlow.find(r => r.modKey === 'night');
    assert.ok(nightMore.detailTxt.includes('只讲便宜') && nightMore.detailTxt.includes('隔壁降到八块'), nightMore.detailTxt);
    assert.equal(nightMore.focusedMore, 'proof', 'Focus should restore to more button');

    // Interactive Test D: Click bottom v2 line -> grouped all-ideas list -> drill detail -> Back -> outside click close
    const allFlow = await sLight.evalBoard(async (w, d) => {
      const btn = d.querySelector('.wb-thread-v2-btn');
      btn.click();
      await new Promise(r => setTimeout(r, 80));
      const groups = [...d.querySelectorAll('#thread-popover .tp-all-group')].map(g => g.dataset.ideaGroup);
      const allKeys = [...d.querySelectorAll('#thread-popover .tp-all-item')].map(el => el.dataset.allIdeaKey);
      return { groups, allKeys };
    });
    assert.deepEqual(allFlow.groups.sort(), ['name', 'q', 'say']);
    assert.ok(allFlow.allKeys.includes('green') && allFlow.allKeys.includes('plain') && allFlow.allKeys.includes('three'), JSON.stringify(allFlow.allKeys));
    await sLight.shot('split-popover-all.png');

    const allDrillAndOutside = await sLight.evalBoard(async (w, d) => {
      d.querySelector('#thread-popover .tp-all-item[data-all-idea-key="green"]').click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (d.querySelector('#thread-popover .tp-why')) break;
      }
      const greenTxt = d.getElementById('thread-popover').innerText;
      d.querySelector('#thread-popover .tp-back').click();
      await new Promise(r => setTimeout(r, 60));
      const backToAll = d.querySelectorAll('#thread-popover .tp-all-item').length;
      // Close way 3: outside click
      d.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 8, clientY: 8 }));
      await new Promise(r => setTimeout(r, 60));
      return { greenTxt, backToAll, closedOutside: d.getElementById('thread-popover').hidden };
    });
    assert.ok(allDrillAndOutside.greenTxt.includes('叫青禾') && allDrillAndOutside.greenTxt.includes('有人注册了'), allDrillAndOutside.greenTxt);
    assert.ok(allDrillAndOutside.backToAll >= 6, `Expected Back to return to all-ideas list, got ${allDrillAndOutside.backToAll}`);
    assert.equal(allDrillAndOutside.closedOutside, true, 'Outside click must close popover');

    // Interactive Test E: Search finds tail name, tail why, used sentence, from title, and gray card title
    const searchRes = await sLight.evalBoard(async (w, d) => {
      d.getElementById('search-open-btn').click();
      await new Promise(r => setTimeout(r, 80));
      const inp = d.getElementById('search-input');
      const run = async (q) => {
        inp.value = q;
        inp.dispatchEvent(new Event('input'));
        for (let i = 0; i < 20; i++) {
          await new Promise(r => setTimeout(r, 50));
          const txt = d.getElementById('search-count')?.textContent?.trim() || '';
          if (txt) return txt;
        }
        return '';
      };
      const out = {
        tailName: await run('每句都配依据'),
        tailWhy: await run('隔壁降到八块'),
        usedText: await run('喝完早点睡'),
        fromTitle: await run('学生自己拍的'),
        oldCard: await run('三句口号先挑一句'),
      };
      d.getElementById('search-close-btn').click();
      return out;
    });
    for (const [k, v] of Object.entries(searchRes)) {
      assert.match(v, /\d+\s*\/\s*\d+/, `Search missed ${k}: ${v}`);
    }

    // Interactive Test F: Comment on gray tail via popover button + via Comment tool (C)
    const commentRes = await sLight.evalBoard(async (w, d) => {
      // 1. Popover "评论这条" on night's tail
      d.querySelector('.wb-module[data-mod-key="night"] .wb-mod-tail-seg[data-tail-idea="proof"]').click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (d.querySelector('#thread-popover [data-thread-comment="proof"]')) break;
      }
      d.querySelector('#thread-popover [data-thread-comment="proof"]').click();
      await new Promise(r => setTimeout(r, 120));
      const ta = d.querySelector('#a-comment-panel .comment-input');
      const prefix1 = ta?.value || '';
      ta.value = prefix1 + '保留这个思路备查';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      d.querySelector('#a-comment-panel .comment-submit-btn').click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (d.querySelector('.wb-comment-pin[data-pin-kind="thread"]')) break;
      }
      const pinCreated = Boolean(d.querySelector('.wb-comment-pin[data-pin-kind="thread"]'));
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 80));

      // 2. Comment tool (C) clicking directly on box's gray tail
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true }));
      await new Promise(r => setTimeout(r, 60));
      const seg = d.querySelector('.wb-module[data-mod-key="box"] .wb-mod-tail-seg[data-tail-idea="heat"]');
      const sr = seg.getBoundingClientRect();
      seg.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, button: 0, pointerId: 19, pointerType: 'mouse',
        clientX: Math.round(sr.left + sr.width * 0.5), clientY: Math.round(sr.top + sr.height * 0.5),
      }));
      await new Promise(r => setTimeout(r, 100));
      const cOpen = !d.getElementById('a-comment-panel').hidden;
      const prefix2 = d.querySelector('#a-comment-panel .comment-input')?.value || '';
      const popStillHidden = d.getElementById('thread-popover').hidden;
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', bubbles: true }));
      await new Promise(r => setTimeout(r, 80));
      return { prefix1, pinCreated, cOpen, prefix2, popStillHidden };
    });
    assert.equal(commentRes.prefix1, '想法：每句都配依据\n');
    assert.equal(commentRes.pinCreated, true, 'Expected pinpoint comment pin on gray tail');
    assert.equal(commentRes.cOpen, true, 'Comment tool on gray tail should open comment panel');
    assert.equal(commentRes.prefix2, '想法：同桌故事加热点\n');
    assert.equal(commentRes.popStillHidden, true, 'Comment tool on gray tail must not open idea popover');

    // Interactive Test F2: Tail comment pin follows module relocation!
    // Drag `night` to zone `why` -> old tail pin must NOT stay behind; corner badge appears on `night`, clicking opens the same comment;
    // Undo moves `night` back -> pinpoint pin returns onto `night`'s gray tail!
    const tailPinReloc = await sLight.evalBoard(async (w, d) => {
      d.querySelector('#sheet-zone-bar [data-sheet-stop="all"]')?.click();
      await new Promise(r => setTimeout(r, 380));
      const vp = d.getElementById('viewport');
      const night = d.querySelector('.wb-module[data-mod-key="night"]');
      const nightDocId = night.dataset.docId;
      const whyZone = d.querySelector('.wb-sheet-zone[data-sheet-zone-key="why"]');
      const nr = night.getBoundingClientRect();
      const wr = whyZone.getBoundingClientRect();
      const sx0 = Math.round(nr.left + nr.width / 2);
      const sy0 = Math.round(nr.top + nr.height / 2);
      const dx1 = Math.round(wr.left + wr.width / 2);
      const dy1 = Math.round(wr.top + wr.height * 0.25);

      const pinsBefore = d.querySelectorAll('.wb-comment-pin[data-pin-kind="thread"]').length;
      const badgeBefore = d.querySelectorAll(`.wb-comment-badge[data-badge-doc-id="${nightDocId}"]`).length;

      night.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 41, clientX: sx0, clientY: sy0 }));
      vp.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, buttons: 1, pointerId: 41, clientX: dx1, clientY: dy1 }));
      await new Promise(r => setTimeout(r, 60));
      vp.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 41, clientX: dx1, clientY: dy1 }));
      await new Promise(r => setTimeout(r, 380));

      const pinsAfterMove = d.querySelectorAll('.wb-comment-pin[data-pin-kind="thread"]').length;
      const badgeEl = d.querySelector(`.wb-comment-badge[data-badge-doc-id="${nightDocId}"]`);
      const badgeAfterMove = badgeEl ? 1 : 0;
      const movedNightRect = d.querySelector('.wb-module[data-mod-key="night"]').getBoundingClientRect();
      const badgeRect = badgeEl ? badgeEl.getBoundingClientRect() : null;
      const badgeNearMovedCard = Boolean(badgeRect && Math.abs(badgeRect.left - movedNightRect.right) < 60 && Math.abs(badgeRect.top - movedNightRect.top) < 60);

      // Click the corner badge -> opens the exact same comment thread, anchored near moved `night`
      badgeEl?.click();
      await new Promise(r => setTimeout(r, 150));
      const panelText = d.getElementById('a-comment-panel')?.innerText || '';
      const panelRect = d.getElementById('a-comment-panel')?.getBoundingClientRect();
      // Close comment panel & deselect
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 80));

      // Undo drag -> `night` returns to zone `old` -> pinpoint pin returns onto `night`'s gray tail!
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true }));
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 100));
        if (d.querySelectorAll('.wb-comment-pin[data-pin-kind="thread"]').length > 0) break;
      }
      const pinsAfterUndo = d.querySelectorAll('.wb-comment-pin[data-pin-kind="thread"]').length;
      const badgeAfterUndo = d.querySelectorAll(`.wb-comment-badge[data-badge-doc-id="${nightDocId}"]`).length;
      const undoTailRect = d.querySelector('.wb-module[data-mod-key="night"] .wb-mod-tail')?.getBoundingClientRect();
      const undoPinRect = d.querySelector('.wb-comment-pin[data-pin-kind="thread"]')?.getBoundingClientRect();
      const pinInsideTailAfterUndo = Boolean(
        undoTailRect && undoPinRect
        && undoPinRect.left + undoPinRect.width / 2 >= undoTailRect.left - 8
        && undoPinRect.left + undoPinRect.width / 2 <= undoTailRect.right + 8
        && undoPinRect.top + undoPinRect.height / 2 >= undoTailRect.top - 8
        && undoPinRect.top + undoPinRect.height / 2 <= undoTailRect.bottom + 8
      );
      return {
        nightDocId,
        pinsBefore, badgeBefore,
        pinsAfterMove, badgeAfterMove, badgeNearMovedCard,
        panelHasComment: panelText.includes('保留这个思路备查'),
        panelVisible: Boolean(panelRect && panelRect.width > 100),
        pinsAfterUndo, badgeAfterUndo, pinInsideTailAfterUndo,
      };
    });
    assert.equal(tailPinReloc.pinsBefore, 1);
    assert.equal(tailPinReloc.badgeBefore, 0);
    assert.equal(tailPinReloc.pinsAfterMove, 0, 'Tail pin must NOT remain at old spot after module drag');
    assert.equal(tailPinReloc.badgeAfterMove, 1, 'Corner badge must appear on moved module');
    assert.equal(tailPinReloc.badgeNearMovedCard, true, 'Corner badge must sit at moved module corner');
    assert.equal(tailPinReloc.panelHasComment, true, 'Clicking corner badge must open the same tail comment');
    assert.equal(tailPinReloc.panelVisible, true);
    assert.equal(tailPinReloc.pinsAfterUndo, 1, 'Undo must restore tail pinpoint pin');
    assert.equal(tailPinReloc.badgeAfterUndo, 0, 'Undo must remove fallback corner badge');
    assert.equal(tailPinReloc.pinInsideTailAfterUndo, true, 'Restored pin must sit inside night gray tail');

    // Interactive Test F3: Agent redraw moves `night` (adds a new module into `old` or moves `night` to `why` with same: true)
    // -> old tail pin disappears from old spot and corner badge appears on `night` at its new position!
    await hostCall(hostUrl, taskSplit, 'board_draw', {
      modules: [
        { key: 'night', kind: 'table', zone: 'why', same: true, title: '《晚自习》：下课十分钟，喝一杯再回去', cols: ['看点', '怎么讲'], rows: [['故事', '她每晚都是最后一个走'], ['揭晓', '保安给她留了一杯热的'], ['结尾', '明晚换她请保安']] },
      ],
    });
    const afterAgentMovePin = await sLight.evalBoard(async (w, d, nightDocId) => {
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 100));
        if (d.querySelector(`.wb-comment-badge[data-badge-doc-id="${nightDocId}"]`)) break;
      }
      const pins = d.querySelectorAll('.wb-comment-pin[data-pin-kind="thread"]').length;
      const badgeEl = d.querySelector(`.wb-comment-badge[data-badge-doc-id="${nightDocId}"]`);
      badgeEl?.click();
      await new Promise(r => setTimeout(r, 120));
      const panelTxt = d.getElementById('a-comment-panel')?.innerText || '';
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 60));
      return { pins, hasBadge: Boolean(badgeEl), hasComment: panelTxt.includes('保留这个思路备查') };
    }, tailPinReloc.nightDocId);
    assert.equal(afterAgentMovePin.pins, 0, 'Agent redraw moving module must not leave tail pin at old coordinates');
    assert.equal(afterAgentMovePin.hasBadge, true, 'Agent redraw moving module must show corner badge on moved module');
    assert.equal(afterAgentMovePin.hasComment, true, 'Corner badge after agent move must open the same comment');
    // Move `night` back to `old` via agent so subsequent EN/drag checks run on original layout
    await hostCall(hostUrl, taskSplit, 'board_draw', {
      modules: [
        { key: 'night', kind: 'table', zone: 'old', same: true, title: '《晚自习》：下课十分钟，喝一杯再回去', cols: ['看点', '怎么讲'], rows: [['故事', '她每晚都是最后一个走'], ['揭晓', '保安给她留了一杯热的'], ['结尾', '明晚换她请保安']] },
      ],
    });
    await sLight.evalBoard(async (w, d) => {
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 100));
        if (d.querySelector('.wb-module[data-mod-key="night"] .wb-mod-tail-more')) break;
      }
    });

    // Interactive Test G: Drag a module (`guard` below `shake` inside zone `one`), verify live line disappears when dragged outside,
    // and after drop, verify ALL height & line-vs-card invariants still hold!
    const dragRes = await sLight.evalBoard(async (w, d) => {
      // Ensure Overview framing so coordinates are visible inside viewport
      d.querySelector('#sheet-zone-bar [data-sheet-stop="all"]')?.click();
      await new Promise(r => setTimeout(r, 380));
      const guard = d.querySelector('.wb-module[data-mod-key="guard"]');
      const shake = d.querySelector('.wb-module[data-mod-key="shake"]');
      const sheet = d.querySelector('.wb-sheet');
      const gr = guard.getBoundingClientRect();
      const sr = shake.getBoundingClientRect();
      const shr = sheet.getBoundingClientRect();
      const sx0 = Math.round(gr.left + gr.width / 2);
      const sy0 = Math.round(gr.top + gr.height / 2);

      const vp = d.getElementById('viewport');
      guard.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 31, clientX: sx0, clientY: sy0 }));
      // First drag outside sheet -> link to `guard` should disappear during live drag!
      vp.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, buttons: 1, pointerId: 31, clientX: Math.round(shr.right + 120), clientY: sy0 }));
      await new Promise(r => setTimeout(r, 60));
      const linkCountOutside = d.querySelectorAll('svg.wb-sheet-split-links path[data-link-to="guard"]').length;

      // Now drag below `shake` inside zone `one` and drop!
      const dropX = Math.round(sr.left + sr.width / 2);
      const dropY = Math.round(sr.bottom + 40);
      vp.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, buttons: 1, pointerId: 31, clientX: dropX, clientY: dropY }));
      await new Promise(r => setTimeout(r, 60));
      const dropLineVisible = !d.getElementById('module-drop-line').hidden;
      vp.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 31, clientX: dropX, clientY: dropY }));
      await new Promise(r => setTimeout(r, 350));
      const gAfter = d.querySelector('.wb-module[data-mod-key="guard"]').getBoundingClientRect();
      const sAfter = d.querySelector('.wb-module[data-mod-key="shake"]').getBoundingClientRect();
      return { linkCountOutside, dropLineVisible, guardMovedBelowShake: gAfter.top > sAfter.top };
    });
    assert.equal(dragRes.linkCountOutside, 0, 'Split link must hide when dragged module is outside sheet');
    assert.equal(dragRes.dropLineVisible, true, 'Drop insertion line must appear when dragging inside zone');
    assert.equal(dragRes.guardMovedBelowShake, true, 'guard should reorder below shake after drop');

    // Verify floating toolbar sits ABOVE the blue `from` strip when a card with `from` is selected
    const floatBarPos = await sLight.evalBoard(async (w, d) => {
      const fromEl = d.querySelector('.wb-module[data-mod-key="guard"] .wb-mod-from');
      const barEl = d.getElementById('a-float-bar');
      if (!fromEl || !barEl || barEl.hidden) return { ok: false, barHidden: Boolean(barEl?.hidden) };
      const fr = fromEl.getBoundingClientRect();
      const br = barEl.getBoundingClientRect();
      return { ok: br.bottom <= fr.top + 2 || br.top >= fr.bottom - 2, barBottom: br.bottom, fromTop: fr.top };
    });
    assert.equal(floatBarPos.ok, true, `Floating toolbar overlapped from strip: ${JSON.stringify(floatBarPos)}`);

    // Re-verify ALL invariants after drag reorder!
    await verifySplitInvariants(sLight.evalBoard, hostUrl, taskSplit, 'split-demo after drag');

    // Interactive Test H: Switch to EN -> verify all UI labels are English, PNG export & Share work
    await sLight.setLang('en');
    await sLight.evalBoard(async (w, d) => {
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      d.querySelector('#sheet-zone-bar [data-sheet-stop="all"]')?.click();
      await new Promise(r => setTimeout(r, 400));
    });
    const enCheck = await sLight.evalBoard((w, d) => ({
      v2Text: d.querySelector('.wb-thread-v2-btn')?.textContent?.trim() || '',
      nightMore: d.querySelector('.wb-module[data-mod-key="night"] .wb-mod-tail-more')?.textContent?.trim() || '',
      boxUsedTo: d.querySelector('.wb-module[data-mod-key="box"] .wb-mod-tail-to')?.textContent?.trim() || '',
      boxDrop: d.querySelector('.wb-module[data-mod-key="box"] .wb-mod-tail-drop')?.textContent?.trim() || '',
      boxRest: d.querySelector('.wb-module[data-mod-key="box"] .wb-mod-tail-row.is-rest')?.textContent?.trim() || '',
      guardFrom: d.querySelector('.wb-module[data-mod-key="guard"] .wb-mod-from')?.textContent?.trim() || '',
      oldAria: d.querySelector('.wb-module.kind-old')?.getAttribute('aria-label') || '',
    }));
    assert.equal(enCheck.v2Text, '1 other dropped idea not attached to any block · View all');
    assert.equal(enCheck.nightMore, '1 earlier');
    assert.match(enCheck.boxUsedTo, /^Split into "/);
    assert.equal(enCheck.boxDrop, 'Dropped');
    assert.equal(enCheck.boxRest, '1 more dropped');
    assert.match(enCheck.guardFrom, /^From "/);
    assert.ok(enCheck.oldAria.startsWith('Earlier content'), enCheck.oldAria);
    // Also verify EN `more` popup title & item count match button count
    const enMoreCheck = await sLight.evalBoard(async (w, d) => {
      const btn = d.querySelector('.wb-module[data-mod-key="night"] .wb-mod-tail-more');
      btn.click();
      await new Promise(r => setTimeout(r, 80));
      const title = d.querySelector('#thread-popover .tp-title')?.textContent?.trim() || '';
      const count = d.querySelectorAll('#thread-popover .tp-more-item').length;
      d.querySelector('#thread-popover .tp-close').click();
      return { title, count };
    });
    assert.equal(enMoreCheck.title, 'Earlier dropped (1)');
    assert.equal(enMoreCheck.count, 1);

    // Export PNG & Share on EN board
    const exportShare = await sLight.evalBoard(async (w, d) => {
      d.getElementById('zoom-btn').click();
      await new Promise(r => setTimeout(r, 60));
      d.querySelector('[data-zoom-action="export-board-png"]').click();
      let pngW = 0, pngH = 0;
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 120));
        const img = d.getElementById('export-png-img');
        if (img && !img.hidden && img.naturalWidth > 0) { pngW = img.naturalWidth; pngH = img.naturalHeight; break; }
      }
      d.getElementById('export-png-close-btn').click();
      await new Promise(r => setTimeout(r, 80));

      d.getElementById('share-open-btn').click();
      const scopeSel = d.getElementById('share-scope');
      if (scopeSel && scopeSel.options.length > 0) {
        scopeSel.value = String(scopeSel.options.length - 1);
        scopeSel.dispatchEvent(new Event('change'));
      }
      let shareW = 0, shareText = '';
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 120));
        shareText = d.getElementById('share-text')?.textContent || '';
        const simg = d.getElementById('share-img');
        if (simg && !simg.hidden && simg.naturalWidth > 0 && shareText.length > 10) { shareW = simg.naturalWidth; break; }
      }
      d.getElementById('share-close-btn').click();
      return { pngW, pngH, shareW, hasShareText: shareText.length > 20 };
    });
    assert.ok(exportShare.pngW > 200 && exportShare.pngH > 200, `PNG export failed: ${JSON.stringify(exportShare)}`);
    assert.ok(exportShare.shareW > 200 && exportShare.hasShareText, `Share preview failed: ${JSON.stringify(exportShare)}`);

    assert.deepEqual(sLight.pageErrors, [], `sLight pageErrors: ${sLight.pageErrors.join('\n')}`);
    await sLight.close();

    // Additional theme & viewport shots on split-demo (clean unmodified order on a fresh task `split_shots`)
    const taskShots = 'split_shots';
    for (const callArgs of SPLIT_DEMO_CALLS) {
      await hostCall(hostUrl, taskShots, 'board_draw', callArgs);
    }

    const sLightEnClean = await openSession(cdp, `${hostUrl}?task=${taskShots}&theme=light`, 1440, 900);
    await sLightEnClean.setLang('en');
    await sLightEnClean.shot('split-1440-light-en.png');
    assert.deepEqual(sLightEnClean.pageErrors, [], `sLightEnClean pageErrors: ${sLightEnClean.pageErrors.join('\n')}`);
    await sLightEnClean.close();

    const sDarkZh = await openSession(cdp, `${hostUrl}?task=${taskShots}&theme=dark`, 1440, 900);
    await sDarkZh.setLang('zh');
    await verifySplitInvariants(sDarkZh.evalBoard, hostUrl, taskShots, 'split-demo 1440 dark ZH');
    await sDarkZh.shot('split-1440-dark-zh.png');
    await sDarkZh.setLang('en');
    await sDarkZh.shot('split-1440-dark-en.png');
    assert.deepEqual(sDarkZh.pageErrors, [], `sDarkZh pageErrors: ${sDarkZh.pageErrors.join('\n')}`);
    await sDarkZh.close();

    const s390Light = await openSession(cdp, `${hostUrl}?task=${taskShots}&theme=light`, 390, 844);
    await s390Light.setLang('zh');
    // Check popover fits within 390px viewport
    const narrowPop = await s390Light.evalBoard(async (w, d) => {
      d.querySelector('.wb-thread-v2-btn').click();
      await new Promise(r => setTimeout(r, 100));
      const r = d.getElementById('thread-popover').getBoundingClientRect();
      d.querySelector('#thread-popover .tp-close').click();
      await new Promise(r => setTimeout(r, 60));
      d.activeElement?.blur?.();
      return { left: r.left, right: r.right };
    });
    assert.ok(narrowPop.left >= 0 && narrowPop.right <= 390.5, `390px popover overflow: ${JSON.stringify(narrowPop)}`);
    await s390Light.shot('split-390-light-zh.png');
    assert.deepEqual(s390Light.pageErrors, [], `s390Light pageErrors: ${s390Light.pageErrors.join('\n')}`);
    await s390Light.close();

    const s390Dark = await openSession(cdp, `${hostUrl}?task=${taskShots}&theme=dark`, 390, 844);
    await s390Dark.setLang('en');
    await s390Dark.shot('split-390-dark-en.png');
    assert.deepEqual(s390Dark.pageErrors, [], `s390Dark pageErrors: ${s390Dark.pageErrors.join('\n')}`);
    await s390Dark.close();

    console.log('PASS [1/2]: split-demo.cjs (all 7 cases, exact DOM heights ±1px, 0 line/card crossings before & after drag, popovers, 3 close ways + focus, keyboard, comments, search, PNG/Share, 1440/390 light/dark EN/ZH)');

    // =========================================================================
    // [2/2] Board 2: loose === 0 bottom line text (ZH & EN)
    // =========================================================================
    const taskZeroLoose = 'split_zero_loose';
    await hostCall(hostUrl, taskZeroLoose, 'board_draw', {
      sheet: { zones: [{ key: 'z1', title: '方案' }] },
      thread: [
        { key: 'q', name: '选哪个版本' },
        { key: 'a', name: '方案甲', after: 'q', covers: ['m1'] },
      ],
      modules: [
        { key: 'h', kind: 'hero', title: '主方案定稿' },
        { key: 'm1', kind: 'table', zone: 'z1', title: '方案甲细节', cols: ['项', '内容'], rows: [['范围', '全量']] },
      ],
    });
    const zSess = await openSession(cdp, `${hostUrl}?task=${taskZeroLoose}&theme=light`, 1440, 900);
    await zSess.setLang('zh');
    const zZh = await zSess.evalBoard((w, d) => d.querySelector('.wb-thread-v2-btn')?.textContent?.trim() || '');
    assert.equal(zZh, '想法共 1 条 · 点开看');
    await zSess.setLang('en');
    const zEn = await zSess.evalBoard((w, d) => d.querySelector('.wb-thread-v2-btn')?.textContent?.trim() || '');
    assert.equal(zEn, '1 idea total · View all');
    assert.deepEqual(zSess.pageErrors, [], `zSess pageErrors: ${zSess.pageErrors.join('\n')}`);
    await zSess.close();
    console.log('PASS [2/2]: loose=0 bottom line (ZH & EN)');

    console.log(`\nALL SPLIT-LINES VERIFICATION CHECKS PASSED (shots saved to ${SHOTS_DIR})`);
  } finally {
    clearTimeout(watchdog);
    cdp.close();
    for (const p of [browserProc, hostProc]) {
      if (p && !p.killed) {
        try { p.kill('SIGTERM'); } catch {}
      }
    }
    await sleep(150);
    killAllChildren();
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch(err => {
  clearTimeout(watchdog);
  killAllChildren();
  console.error('SPLIT VERIFICATION FAILED:', err);
  process.exit(1);
});
