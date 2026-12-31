#!/usr/bin/env node
'use strict';

// End-to-end headless browser verification & visual capture for 0.23.0 Requirements Digest (要求归总).
// Uses Playwright's dedicated chrome-headless-shell + simulated host work/agy-preview/task-host.cjs.
// Reads self-contained fixtures from tools/fixtures/; writes screenshots to SHOTS_DIR (default: os.tmpdir()).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const SHOTS_DIR = process.env.SHOTS_DIR
  ? path.resolve(process.env.SHOTS_DIR)
  : path.join(os.tmpdir(), 'task-whiteboard-needs-shots');

const { calls: THREAD_CALLS } = require(path.join(FIXTURES_DIR, 'thread-demo.cjs'));
const DIGEST_FIXTURE = require(path.join(FIXTURES_DIR, 'needs-digest.cjs'));

const CDP_CALL_TIMEOUT_MS = 12_000;
const OVERALL_WATCHDOG_MS = 55_000;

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
  console.error(`NEEDS DIGEST VERIFICATION WATCHDOG EXCEEDED (${OVERALL_WATCHDOG_MS}ms); terminating children`);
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
      'about:blank',
    ], { stdio: ['ignore', 'pipe', 'pipe'] }));
    let errBuf = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {}; reject(new Error('browser launch timeout:\n' + errBuf)); }, 10_000);
    const onData = chunk => {
      errBuf += chunk.toString('utf8');
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(errBuf);
      if (m) {
        clearTimeout(timer);
        resolve({ child, browserWs: m[1] });
      }
    };
    child.stderr.on('data', onData);
    child.stdout.on('data', onData);
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('exit', code => { clearTimeout(timer); if (!errBuf.includes('DevTools listening')) reject(new Error(`browser exited ${code}: ${errBuf}`)); });
  });
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.closed = false;
    this.pending = new Map();
    this.handlers = new Map();
    const failAll = reason => {
      this.closed = true;
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error(reason));
      }
      this.pending.clear();
    };
    ws.addEventListener('close', () => failAll('CDP WebSocket closed unexpectedly'));
    ws.addEventListener('error', () => failAll('CDP WebSocket error'));
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        const list = this.handlers.get(msg.method) || [];
        for (const fn of list) fn(msg.params);
      }
    });
  }
  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { try { ws.close(); } catch {}; reject(new Error('CDP connect timeout')); }, 8000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', err => { clearTimeout(timer); reject(err); }, { once: true });
    });
    return new CDP(ws);
  }
  send(method, params = {}, sessionId = undefined, timeoutMs = CDP_CALL_TIMEOUT_MS) {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP socket not open for ${method}`));
    }
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout (${timeoutMs}ms) on ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.ws.send(JSON.stringify(payload)); } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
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

async function hostPost(hostUrl, route, body) {
  const res = await fetch(`${hostUrl}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function hostCall(hostUrl, task, tool, args, caller = 'model') {
  const body = await hostPost(hostUrl, 'call', { task, tool, args, caller });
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
  await sleep(250);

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
        await new Promise(r => setTimeout(r, 180));
      }
    }, lang);
    await sleep(120);
  };

  const close = async () => {
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  };

  return { sessionId, pageErrors, evalBoard, shot, setLang, close };
}

async function checkDigestGeometry(evalBoard, label) {
  const geom = await evalBoard((w, d) => {
    const mod = d.querySelector('.wb-module.kind-needs');
    if (!mod) return { missing: true };
    const mr = mod.getBoundingClientRect();
    const blks = [...mod.querySelectorAll('.wb-needs-blk')].map(el => {
      const r = el.getBoundingClientRect();
      return {
        kind: el.dataset.needsBlk,
        text: el.textContent.trim(),
        left: r.left, top: r.top, right: r.right, bottom: r.bottom,
        scrollW: el.scrollWidth, clientW: el.clientWidth,
      };
    });
    const outOfBounds = [];
    for (const b of blks) {
      if (b.left < mr.left - 2 || b.right > mr.right + 2 || b.top < mr.top - 2 || b.bottom > mr.bottom + 2) {
        outOfBounds.push(b.kind);
      }
    }
    const textOverflow = [];
    for (const b of blks) {
      if (b.scrollW > b.clientW + 2) textOverflow.push({ kind: b.kind, scrollW: b.scrollW, clientW: b.clientW });
    }
    const overlaps = [];
    for (let i = 0; i < blks.length; i++) {
      for (let j = i + 1; j < blks.length; j++) {
        const a = blks[i], b = blks[j];
        const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (ox > 2 && oy > 2) overlaps.push([a.kind, b.kind, Math.round(ox), Math.round(oy)]);
      }
    }
    return {
      missing: false,
      modH: Math.round(mod.offsetHeight),
      blkKinds: blks.map(b => b.kind),
      hasLegacyCells: mod.querySelectorAll('.wb-need-cell').length > 0,
      title: mod.querySelector('.wb-mod-title')?.textContent?.trim() || '',
      openBtn: mod.querySelector('.wb-needs-open-btn')?.textContent?.trim() || '',
      bodyText: mod.querySelector('.wb-needs-stage')?.textContent?.trim() || '',
      outOfBounds,
      textOverflow,
      overlaps,
    };
  });
  assert.equal(geom.missing, false, `${label}: missing .wb-module.kind-needs`);
  assert.equal(geom.hasLegacyCells, false, `${label}: should NOT render legacy per-item cells`);
  assert.deepEqual(geom.outOfBounds, [], `${label}: outOfBounds=${JSON.stringify(geom.outOfBounds)}`);
  assert.deepEqual(geom.textOverflow, [], `${label}: textOverflow=${JSON.stringify(geom.textOverflow)}`);
  assert.deepEqual(geom.overlaps, [], `${label}: overlaps=${JSON.stringify(geom.overlaps)}`);
  return geom;
}

async function main() {
  const bin = findHeadlessShell();
  console.log(`Using Playwright headless shell: ${path.basename(bin)}`);

  const { child: hostProc, url: hostUrl } = await startTaskHost();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-needs-digest-'));
  const { child: browserProc, browserWs } = await startBrowser(bin, userDataDir, 'zh-CN');
  const cdp = await CDP.connect(browserWs);

  try {
    // =========================================================================
    // [1/4] Board A: needs-digest.cjs (+1 uncategorized item + raw words + thread-demo)
    // =========================================================================
    const taskMain = 'digest_main';
    const RAW_SECRET_1 = '原话暗号：先找四十个晚自习学生聊聊';
    const RAW_SECRET_2 = '原话暗号：绝对不要把这句泄露到导出或搜索里';
    await hostPost(hostUrl, 'say', { task: taskMain, text: RAW_SECRET_1 });
    await hostPost(hostUrl, 'say', { task: taskMain, text: RAW_SECRET_2 });

    // Attach m1/m2 to items and include one uncategorized open item `extra`
    const needsWithExtra = [
      ...DIGEST_FIXTURE.needs.map((it, idx) => idx === 0 ? { ...it, from: ['m1'] } : idx === 6 ? { ...it, from: ['m2'] } : it),
      { key: 'extra', text: '试卖结束后整理复盘记录' },
    ];
    await hostCall(hostUrl, taskMain, 'board_draw', { needs: needsWithExtra });
    await hostCall(hostUrl, taskMain, 'board_draw', { summary: DIGEST_FIXTURE.summary });
    for (const args of THREAD_CALLS) {
      await hostCall(hostUrl, taskMain, 'board_draw', args);
    }

    const mainLight = await openSession(cdp, `${hostUrl}?task=${taskMain}&theme=light`, 1440, 900);
    await mainLight.setLang('zh');
    const mainGeomZh = await checkDigestGeometry(mainLight.evalBoard, 'digest main 1440 light zh');
    assert.equal(mainGeomZh.title, '要求');
    assert.equal(mainGeomZh.openBtn, '由 14 条归总 · 点开看每一条');
    assert.deepEqual(mainGeomZh.blkKinds, ['text', 'better-label', 'better', 'ask-label', 'ask']);
    await mainLight.shot('digest-1440-light-zh.png');

    // Zone bar: 要求 is included; 0.23.0 v2 思路线 does NOT enter zone bar
    const zonesZh = await mainLight.evalBoard((w, d) => [...d.querySelectorAll('#sheet-zone-bar .sheet-zone-btn')].map(b => b.textContent.trim()));
    assert.ok(zonesZh.includes('要求') && !zonesZh.includes('思路线'), JSON.stringify(zonesZh));

    // Open digest popover via body click -> inspect table groups, ask amber, rules row, uncategorized row, dropped row
    const popState = await mainLight.evalBoard(async (w, d) => {
      const btn = d.querySelector('.wb-needs-open-btn');
      btn.click();
      await new Promise(r => setTimeout(r, 80));
      const pop = d.getElementById('thread-popover');
      const r = pop.getBoundingClientRect();
      return {
        hidden: pop.hidden,
        isWide: pop.classList.contains('is-needs-digest'),
        w: Math.round(r.width),
        overflowX: pop.scrollWidth > pop.clientWidth + 2,
        text: pop.innerText,
        groupCount: pop.querySelectorAll('[data-digest-group]').length,
        hasAskHighlight: Boolean(pop.querySelector('.nd-col-view.is-ask')),
        hasRules: Boolean(pop.querySelector('[data-digest-rules]')),
        hasUncat: Boolean(pop.querySelector('[data-digest-uncategorized]')),
        hasDropped: Boolean(pop.querySelector('[data-digest-dropped]')),
      };
    });
    assert.equal(popState.hidden, false);
    assert.equal(popState.isWide, true);
    assert.ok(popState.w >= 860 && popState.w <= 890, `Expected ~880px digest popover, got ${popState.w}`);
    assert.equal(popState.overflowX, false, 'Digest popover should have zero horizontal overflow');
    assert.equal(popState.groupCount, 3);
    assert.equal(popState.hasAskHighlight, true, 'Group 3 ask view should have amber highlight');
    assert.equal(popState.hasRules, true, 'Missing standing rules row');
    assert.equal(popState.hasUncat, true, 'Missing uncategorized row');
    assert.equal(popState.hasDropped, true, 'Missing dropped bottom row');
    assert.ok(popState.text.includes('3 条，没做完') && popState.text.includes('5 条，做完 1 条'), popState.text);
    assert.ok(popState.text.includes('一直要守的规矩') && popState.text.includes('还没归类') && popState.text.includes('不要了 1 条'), popState.text);
    await mainLight.shot('digest-popover-1440-light-zh.png');

    // Expand group 0 (`问清楚`) -> click item `talk` -> verify single-item detail with raw word -> Back returns to expanded digest -> test rule & dropped -> test 3 close ways + focus
    const drillFlow = await mainLight.evalBoard(async (w, d) => {
      // Expand group 0
      d.querySelector('#thread-popover [data-digest-group="0"]').click();
      await new Promise(r => setTimeout(r, 60));
      const expandedItems = d.querySelectorAll('#thread-popover [data-digest-group-items="0"] .nd-sub-item').length;

      // Click `talk` -> single-item detail
      d.querySelector('#thread-popover [data-digest-need-key="talk"]').click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 60));
        const pop = d.getElementById('thread-popover');
        if (pop && !pop.hidden && !pop.querySelector('.tp-loading') && pop.querySelector('.tp-word-item')) break;
      }
      const talkDetail = d.getElementById('thread-popover').innerText;

      // Back -> returns to digest with group 0 still expanded
      d.querySelector('#thread-popover .tp-back').click();
      await new Promise(r => setTimeout(r, 60));
      const stillExpanded = d.querySelectorAll('#thread-popover [data-digest-group-items="0"] .nd-sub-item').length;

      // Click rule chip `noppt` -> single-item detail shows 规矩 -> Back
      d.querySelector('#thread-popover [data-digest-rules] [data-digest-need-key="noppt"]').click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 60));
        const pop = d.getElementById('thread-popover');
        if (pop && !pop.hidden && !pop.querySelector('.tp-loading') && pop.querySelector('.tp-meta')) break;
      }
      const ruleDetail = d.getElementById('thread-popover').innerText;
      d.querySelector('#thread-popover .tp-back').click();
      await new Promise(r => setTimeout(r, 60));

      // Expand dropped -> click `office` -> Back
      d.querySelector('#thread-popover [data-digest-dropped]').click();
      await new Promise(r => setTimeout(r, 60));
      d.querySelector('#thread-popover [data-digest-dropped-items] [data-digest-need-key="office"]').click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 60));
        const pop = d.getElementById('thread-popover');
        if (pop && !pop.hidden && !pop.querySelector('.tp-loading') && pop.querySelector('.tp-why')) break;
      }
      const droppedDetail = d.getElementById('thread-popover').innerText;
      d.querySelector('#thread-popover .tp-back').click();
      await new Promise(r => setTimeout(r, 60));

      // Close way 1: Escape -> focus returns to `.wb-needs-open-btn`
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 60));
      const escClosed = d.getElementById('thread-popover').hidden;
      const escFocusOk = d.activeElement?.classList?.contains('wb-needs-open-btn') || false;

      // Reopen via body button, Close way 2: × -> focus returns to `.wb-needs-body-btn`
      d.querySelector('.wb-needs-body-btn').click();
      await new Promise(r => setTimeout(r, 60));
      d.querySelector('#thread-popover .tp-close').click();
      await new Promise(r => setTimeout(r, 60));
      const xClosed = d.getElementById('thread-popover').hidden;
      const xFocusOk = d.activeElement?.classList?.contains('wb-needs-body-btn') || false;

      // Reopen, Close way 3: outside click
      d.querySelector('.wb-needs-open-btn').click();
      await new Promise(r => setTimeout(r, 60));
      d.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 8, clientY: 8 }));
      await new Promise(r => setTimeout(r, 60));
      const outClosed = d.getElementById('thread-popover').hidden;

      return { expandedItems, talkDetail, stillExpanded, ruleDetail, droppedDetail, escClosed, escFocusOk, xClosed, xFocusOk, outClosed };
    });
    assert.equal(drillFlow.expandedItems, 3);
    assert.ok(drillFlow.talkDetail.includes(RAW_SECRET_1), `Expected raw user word in detail:\n${drillFlow.talkDetail}`);
    assert.equal(drillFlow.stillExpanded, 3, 'Back should preserve expanded group');
    assert.ok(drillFlow.ruleDetail.includes('规矩') && drillFlow.ruleDetail.includes('不做 PPT，只写一页纸'), drillFlow.ruleDetail);
    assert.ok(drillFlow.droppedDetail.includes('为什么不要了') && drillFlow.droppedDetail.includes('起订量太大'), drillFlow.droppedDetail);
    assert.equal(drillFlow.escClosed, true);
    assert.equal(drillFlow.escFocusOk, true, 'Escape should restore focus to open button');
    assert.equal(drillFlow.xClosed, true);
    assert.equal(drillFlow.xFocusOk, true, '× should restore focus to body button');
    assert.equal(drillFlow.outClosed, true, 'Outside click should close popover');

    // Comment placement: (a) from detail "评论这条" -> prefill + pin; (b) Comment tool C on __needs
    const commentCheck = await mainLight.evalBoard(async (w, d) => {
      d.querySelector('.wb-needs-open-btn').click();
      await new Promise(r => setTimeout(r, 60));
      d.querySelector('#thread-popover [data-digest-group="0"]').click();
      await new Promise(r => setTimeout(r, 60));
      d.querySelector('#thread-popover [data-digest-need-key="talk"]').click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 60));
        if (d.querySelector('#thread-popover [data-need-comment="talk"]')) break;
      }
      d.querySelector('#thread-popover [data-need-comment="talk"]').click();
      await new Promise(r => setTimeout(r, 120));
      const ta = d.querySelector('#a-comment-panel .comment-input');
      const initialVal = ta?.value || '';
      if (ta) {
        ta.value = initialVal + '先问高三班';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        d.querySelector('#a-comment-panel .comment-submit-btn').click();
      }
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (d.querySelector('.wb-comment-pin[data-pin-kind="thread"]')) break;
      }
      const hasPin = Boolean(d.querySelector('.wb-comment-pin[data-pin-kind="thread"]'));
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 60));

      // Comment tool C click directly on needs module
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true }));
      await new Promise(r => setTimeout(r, 60));
      const mod = d.querySelector('.wb-module.kind-needs');
      const r = mod.getBoundingClientRect();
      (mod.querySelector('.wb-needs-body-btn') || mod).dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, button: 0, pointerId: 19, pointerType: 'mouse',
        clientX: Math.round(r.left + r.width * 0.5), clientY: Math.round(r.top + r.height * 0.6),
      }));
      await new Promise(r => setTimeout(r, 100));
      const toolOpen = !d.getElementById('a-comment-panel').hidden;
      const popHidden = d.getElementById('thread-popover').hidden;
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', bubbles: true }));
      return { initialVal, hasPin, toolOpen, popHidden };
    });
    assert.equal(commentCheck.initialVal, '第 1 条要求：先问四十个学生晚上为什么买茶\n');
    assert.equal(commentCheck.hasPin, true);
    assert.equal(commentCheck.toolOpen, true);
    assert.equal(commentCheck.popHidden, true);

    // Search: matches sum.text, sum.better, sum.ask, group name/how/view, item text/why; NEVER matches raw user words!
    const searchCheck = await mainLight.evalBoard(async (w, d) => {
      d.getElementById('search-open-btn').click();
      await new Promise(r => setTimeout(r, 60));
      const inp = d.getElementById('search-input');
      const run = async (q) => {
        inp.value = '';
        inp.dispatchEvent(new Event('input'));
        await new Promise(r => setTimeout(r, 30));
        inp.value = q;
        inp.dispatchEvent(new Event('input'));
        for (let i = 0; i < 20; i++) {
          await new Promise(r => setTimeout(r, 50));
          const txt = d.getElementById('search-count')?.textContent?.trim() || '';
          if (txt) return txt;
        }
        return '';
      };
      const hitSum = await run('最后写成一页纸');
      const hitBetter = await run('少压一半的货');
      const hitAsk = await run('晚上九点还是十点');
      const hitGroup = await run('等问完再定');
      const hitItem = await run('问卷不收手机号');
      const missRaw1 = await run('原话暗号');
      d.getElementById('search-close-btn').click();
      return { hitSum, hitBetter, hitAsk, hitGroup, hitItem, missRaw1 };
    });
    for (const [k, v] of Object.entries(searchCheck)) {
      if (k === 'missRaw1') assert.doesNotMatch(v, /\d+\s*\/\s*\d+/, `Search leaked raw word: ${v}`);
      else assert.match(v, /\d+\s*\/\s*\d+/, `Search missed ${k}: ${v}`);
    }

    // Export PNG & Share + localStorage privacy check (no raw words!)
    await mainLight.setLang('en');
    const enMainGeom = await checkDigestGeometry(mainLight.evalBoard, 'digest main 1440 light en');
    assert.equal(enMainGeom.title, 'Requirements');
    assert.equal(enMainGeom.openBtn, 'Summarized from 14 items · View all');

    const exportShare = await mainLight.evalBoard(async (w, d) => {
      const lsDump = JSON.stringify(Object.fromEntries(Object.keys(w.localStorage).map(k => [k, w.localStorage.getItem(k)])));
      d.getElementById('zoom-btn').click();
      await new Promise(r => setTimeout(r, 60));
      d.querySelector('[data-zoom-action="export-board-png"]').click();
      let pngOk = false;
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 120));
        const img = d.getElementById('export-png-img');
        if (img && !img.hidden && img.naturalWidth > 0) { pngOk = true; break; }
      }
      d.getElementById('export-png-close-btn').click();
      await new Promise(r => setTimeout(r, 60));

      d.getElementById('share-open-btn').click();
      const scopeSel = d.getElementById('share-scope');
      if (scopeSel && scopeSel.options.length > 0) {
        scopeSel.value = String(scopeSel.options.length - 1);
        scopeSel.dispatchEvent(new Event('change'));
      }
      let shareText = '';
      let shareImgOk = false;
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 120));
        shareText = d.getElementById('share-text')?.textContent || '';
        const simg = d.getElementById('share-img');
        shareImgOk = Boolean(simg && !simg.hidden && simg.naturalWidth > 0);
        if (shareText.includes('Requirements') && shareImgOk) break;
      }
      d.getElementById('share-close-btn').click();
      return { lsDump, pngOk, shareImgOk, shareText };
    });
    assert.equal(exportShare.pngOk, true, 'PNG export failed');
    assert.equal(exportShare.shareImgOk, true, 'Share image failed');
    assert.ok(exportShare.shareText.includes('[Requirements]'), 'Share text missing [Requirements]');
    assert.equal(exportShare.lsDump.includes('原话暗号'), false, 'localStorage leaked raw words');
    assert.equal(exportShare.shareText.includes('原话暗号'), false, 'Share text leaked raw words');

    // Late change AFTER summary (`late > 0`)
    await sleep(20);
    await hostCall(hostUrl, taskMain, 'board_draw', {
      needs: [{ key: 'talk', text: '先问五十个学生晚上为什么买茶', why: '扩大样本' }],
    });
    const lateEnText = await mainLight.evalBoard(async (w, d) => {
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 100));
        const txt = d.querySelector('.wb-needs-open-btn')?.textContent?.trim() || '';
        if (txt.includes('1 changed since')) return txt;
      }
      return d.querySelector('.wb-needs-open-btn')?.textContent?.trim() || '';
    });
    assert.equal(lateEnText, 'Summarized from 14 items, 1 changed since · View all');
    await mainLight.setLang('zh');
    const lateZhText = await mainLight.evalBoard((w, d) => d.querySelector('.wb-needs-open-btn')?.textContent?.trim() || '');
    assert.equal(lateZhText, '由 14 条归总，之后又变了 1 条 · 点开看每一条');
    assert.deepEqual(mainLight.pageErrors, [], `mainLight pageErrors: ${mainLight.pageErrors.join('\n')}`);
    await mainLight.close();

    // Dark EN 1440 + digest popover dark EN
    const mainDarkEn = await openSession(cdp, `${hostUrl}?task=${taskMain}&theme=dark`, 1440, 900);
    await mainDarkEn.setLang('en');
    await checkDigestGeometry(mainDarkEn.evalBoard, 'digest main 1440 dark en');
    await mainDarkEn.shot('digest-1440-dark-en.png');
    await mainDarkEn.evalBoard(async (w, d) => {
      d.querySelector('.wb-needs-open-btn').click();
      await new Promise(r => setTimeout(r, 80));
    });
    await mainDarkEn.shot('digest-popover-1440-dark-en.png');
    assert.deepEqual(mainDarkEn.pageErrors, [], `mainDarkEn pageErrors: ${mainDarkEn.pageErrors.join('\n')}`);
    await mainDarkEn.close();

    // Narrow 390 light ZH (board + vertically stacked digest popover, zero horizontal scroll!)
    const main390Zh = await openSession(cdp, `${hostUrl}?task=${taskMain}&theme=light`, 390, 844);
    await main390Zh.setLang('zh');
    await main390Zh.shot('digest-390-light-zh.png');
    const narrowPop = await main390Zh.evalBoard(async (w, d) => {
      d.querySelector('.wb-needs-open-btn').click();
      await new Promise(r => setTimeout(r, 80));
      const pop = d.getElementById('thread-popover');
      const r = pop.getBoundingClientRect();
      return {
        innerW: w.innerWidth,
        left: r.left,
        right: r.right,
        overflowX: pop.scrollWidth > pop.clientWidth + 2,
      };
    });
    assert.equal(narrowPop.innerW, 390);
    assert.ok(narrowPop.left >= 0 && narrowPop.right <= 390.5, JSON.stringify(narrowPop));
    assert.equal(narrowPop.overflowX, false, '390px digest popover must NOT horizontally scroll');
    await main390Zh.shot('digest-popover-390-light-zh.png');
    assert.deepEqual(main390Zh.pageErrors, [], `main390Zh pageErrors: ${main390Zh.pageErrors.join('\n')}`);
    await main390Zh.close();

    // Narrow 390 dark EN
    const main390DarkEn = await openSession(cdp, `${hostUrl}?task=${taskMain}&theme=dark`, 390, 844);
    await main390DarkEn.setLang('en');
    await main390DarkEn.shot('digest-390-dark-en.png');
    assert.deepEqual(main390DarkEn.pageErrors, [], `main390DarkEn pageErrors: ${main390DarkEn.pageErrors.join('\n')}`);
    await main390DarkEn.close();
    console.log('PASS [1/4]: digest main board (1-para + 2-row summary, late+1, 880px/390px popovers, expand/detail/back, rules/uncat/dropped, 3 close ways+focus, comment, search, privacy, PNG/Share, 1440/390 light/dark EN/ZH)');

    // =========================================================================
    // [2/4] Board B: Unsummarized (`none` with open items) -> 4-section flat popup
    // =========================================================================
    const taskNone = 'digest_none';
    await hostCall(hostUrl, taskNone, 'board_draw', {
      modules: [{ key: 'h', kind: 'hero', title: '尚未归总的项目' }],
      needs: DIGEST_FIXTURE.needs,
    });
    const noneSess = await openSession(cdp, `${hostUrl}?task=${taskNone}&theme=light`, 1440, 900);
    await noneSess.setLang('zh');
    const noneGeomZh = await checkDigestGeometry(noneSess.evalBoard, 'digest none 1440 light zh');
    assert.deepEqual(noneGeomZh.blkKinds, ['none']);
    assert.equal(noneGeomZh.bodyText, '提过 13 条要求，还没归总。点开看每一条');
    await noneSess.shot('digest-none-1440-light-zh.png');

    // Click opens 4-section flat list
    const flatText = await noneSess.evalBoard(async (w, d) => {
      d.querySelector('.wb-needs-body-btn').click();
      await new Promise(r => setTimeout(r, 80));
      const txt = d.getElementById('thread-popover').innerText;
      d.querySelector('#thread-popover .tp-close').click();
      return txt;
    });
    assert.ok(flatText.includes('没做完 (9)') && flatText.includes('一直要守的规矩 (2)') && flatText.includes('做完 (1)') && flatText.includes('不要了 (1)'), flatText);

    await noneSess.setLang('en');
    const noneGeomEn = await checkDigestGeometry(noneSess.evalBoard, 'digest none 1440 light en');
    assert.equal(noneGeomEn.bodyText, '13 requirements noted, not summarized yet. Click to see each item.');
    assert.deepEqual(noneSess.pageErrors, [], `noneSess pageErrors: ${noneSess.pageErrors.join('\n')}`);
    await noneSess.close();
    console.log('PASS [2/4]: Unsummarized (`none`) board + 4-section flat popup verified');

    // =========================================================================
    // [3/4] Board C: All wrapped up (`none` with open + rules === 0) + legacy `cells`-only compatibility
    // =========================================================================
    const taskDone = 'digest_done';
    await hostCall(hostUrl, taskDone, 'board_draw', {
      modules: [{ key: 'h', kind: 'hero', title: '全部收尾' }],
      needs: [
        { key: 'd1', text: '接口延迟达标', state: 'done', why: 'p95 140ms' },
        { key: 'd2', text: '深浅色对比度达标', state: 'done', why: '已核对' },
        { key: 'd3', text: '旧导出入口', state: 'dropped', why: '已合并' },
      ],
    });
    const doneSess = await openSession(cdp, `${hostUrl}?task=${taskDone}&theme=light`, 1440, 900);
    await doneSess.setLang('zh');
    const doneGeomZh = await checkDigestGeometry(doneSess.evalBoard, 'digest all-done 1440 light zh');
    assert.equal(doneGeomZh.bodyText, '3 条要求都收尾了。点开看每一条');
    assert.equal(doneGeomZh.bodyText.includes('还没归总'), false);
    await doneSess.shot('digest-done-1440-light-zh.png');

    await doneSess.setLang('en');
    const doneGeomEn = await checkDigestGeometry(doneSess.evalBoard, 'digest all-done 1440 light en');
    assert.equal(doneGeomEn.bodyText, 'All 3 requirements wrapped up. Click to see each item.');
    assert.equal(doneGeomEn.bodyText.includes('not summarized'), false);
    assert.deepEqual(doneSess.pageErrors, [], `doneSess pageErrors: ${doneSess.pageErrors.join('\n')}`);
    await doneSess.close();

    // Legacy `cells`-only compatibility: rewrite `board_read` list response in a fresh tab so __needs has ONLY `cells` (no `blocks`, no `sum`)
    async function verifyLegacyCellsBoard(sourceTask, expectedText, label) {
      const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      await cdp.send('Page.enable', {}, sessionId);
      await cdp.send('Runtime.enable', {}, sessionId);
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false }, sessionId);
      const errs = [];
      cdp.on('Runtime.exceptionThrown', p => errs.push(p?.exceptionDetails?.exception?.description || p?.exceptionDetails?.text || 'err'));
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          const origFetch = window.fetch.bind(window);
          window.fetch = async (url, opts) => {
            const res = await origFetch(url, opts);
            if (String(url).includes('/call') && opts?.body && String(opts.body).includes('"board_read"')) {
              const json = await res.json();
              const docs = json?.structuredContent?.docs;
              if (Array.isArray(docs)) {
                for (const d of docs) {
                  if (d?.data?.type === 'module' && d.data.kind === 'needs' && d.data.content) {
                    delete d.data.content.sum;
                    d.data.content.graph = { w: 1762, h: 80, cells: [{ n: 1, key: d.data.content.items?.[0]?.key || 'k1', x: 0, y: 0, w: 800, h: 42 }], more: 0 };
                  }
                }
              }
              return new Response(JSON.stringify(json), { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return res;
          };
        })();`,
      }, sessionId);
      await cdp.send('Page.navigate', { url: `${hostUrl}?task=${sourceTask}&theme=light` }, sessionId);
      const evalB = async (fn, ...args) => {
        const expr = `(async () => { const f = document.getElementById('f'); return await (${fn.toString()})(f.contentWindow, f.contentDocument, ...${JSON.stringify(args)}); })()`;
        const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result?.value;
      };
      for (let i = 0; i < 60; i++) {
        const ok = await evalB((w, d) => Boolean(d?.querySelector('.wb-module.kind-needs .wb-needs-blk'))).catch(() => false);
        if (ok) break;
        await sleep(100);
      }
      await evalB(async (w, d) => { if (d.documentElement.lang !== 'zh-CN') { d.getElementById('lang-toggle-btn').click(); await new Promise(r => setTimeout(r, 150)); } });
      const geom = await checkDigestGeometry(evalB, label);
      assert.equal(geom.bodyText, expectedText);
      assert.deepEqual(errs, [], `${label} pageErrors: ${errs.join('\n')}`);
      await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    }

    await verifyLegacyCellsBoard(taskNone, '提过 13 条要求，还没归总。点开看每一条', 'digest legacy cells-only open');
    await verifyLegacyCellsBoard(taskDone, '3 条要求都收尾了。点开看每一条', 'digest legacy cells-only done');
    console.log('PASS [3/4]: All-wrapped-up (`open+rules===0`) wording & legacy `cells`-only fallback (open + done) verified');

    // =========================================================================
    // [4/4] Board D: 200 items + summary -> board stays compact, popover scrolls cleanly
    // =========================================================================
    const task200 = 'digest_200';
    await hostCall(hostUrl, task200, 'board_draw', {
      sheet: { zones: [{ key: 'z1', title: 'Scope' }, { key: 'z2', title: 'Delivery' }] },
      modules: [
        { key: 'h', kind: 'hero', title: '200-item digest check' },
        { key: 'm1', kind: 'table', zone: 'z1', title: 'Areas', cols: ['Area', 'Owner'], rows: [['Core', 'A']] },
        { key: 'm2', kind: 'table', zone: 'z2', title: 'Plan', cols: ['Phase', 'Window'], rows: [['Ship', 'W2']] },
      ],
    });
    for (let start = 0; start < 200; start += 40) {
      const batch = Array.from({ length: 40 }, (_, j) => {
        const i = start + j + 1;
        const state = i > 195 ? 'dropped' : i > 190 ? 'rule' : i % 5 === 0 ? 'done' : 'open';
        return {
          key: `r${i}`,
          text: `Requirement #${i}: verify export, sharing, and digest rendering across 200 entries`,
          state,
          ...(state === 'done' ? { why: 'Verified' } : state === 'dropped' ? { why: 'Deferred' } : {}),
        };
      });
      await hostCall(hostUrl, task200, 'board_draw', { needs: batch });
    }
    const keys = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => `r${a + i}`);
    await hostCall(hostUrl, task200, 'board_draw', {
      summary: {
        text: 'Cover all 200 requirements across four tracks—core API, UI polish, export safety, and launch readiness—keeping the board compact while preserving every item inside the popover.',
        better: 'Run the first two tracks in parallel so launch readiness only waits on final sign-off.',
        ask: 'Should deferred items stay visible in the dropped drawer for post-launch?',
        groups: [
          { name: 'Core API', how: 'Batch updates and verify schema invariants', view: 'Start first', needs: keys(1, 50) },
          { name: 'UI Polish', how: 'Keep light, dark, and 390px narrow views clean', view: 'Runs in parallel', needs: keys(51, 100) },
          { name: 'Export Safety', how: 'Ensure raw user words never leave the popover', view: 'Confirm audit gate', ask: true, needs: keys(101, 150) },
          { name: 'Launch Readiness', how: 'Complete final checks across 40 items', view: 'Final gate', needs: keys(151, 190) },
        ],
      },
    });

    const sess200 = await openSession(cdp, `${hostUrl}?task=${task200}&theme=light`, 1440, 900);
    await sess200.setLang('en');
    const geom200 = await checkDigestGeometry(sess200.evalBoard, 'digest 200 1440 light en');
    // Board height MUST stay compact (just summary + 2 rows, nowhere near 200-item grid height!)
    assert.ok(geom200.modH < 650, `Expected compact board height (<650px) for 200 items, got ${geom200.modH}px`);
    assert.equal(geom200.openBtn, 'Summarized from 200 items · View all');
    await sess200.shot('digest-200-1440-light-en.png');

    // Expand group 0 (50 items) inside popover -> verify vertical scrolling works & zero horizontal overflow
    const scroll200 = await sess200.evalBoard(async (w, d) => {
      d.querySelector('.wb-needs-open-btn').click();
      await new Promise(r => setTimeout(r, 80));
      d.querySelector('#thread-popover [data-digest-group="0"]').click();
      await new Promise(r => setTimeout(r, 80));
      const pop = d.getElementById('thread-popover');
      pop.scrollTop = 200;
      return {
        scrollH: pop.scrollHeight,
        clientH: pop.clientHeight,
        scrolledTop: pop.scrollTop,
        overflowX: pop.scrollWidth > pop.clientWidth + 2,
        expandedCount: pop.querySelectorAll('[data-digest-group-items="0"] .nd-sub-item').length,
      };
    });
    assert.equal(scroll200.expandedCount, 50);
    assert.ok(scroll200.scrollH > scroll200.clientH, `200-item expanded popover should scroll vertically: ${JSON.stringify(scroll200)}`);
    assert.ok(scroll200.scrolledTop > 0, 'Popover scrollTop should advance');
    assert.equal(scroll200.overflowX, false, '200-item popover must not overflow horizontally');
    assert.deepEqual(sess200.pageErrors, [], `sess200 pageErrors: ${sess200.pageErrors.join('\n')}`);
    await sess200.close();
    console.log('PASS [4/4]: 200-item digest board stays compact (<650px) while popover expands & scrolls cleanly');

    console.log(`\nALL NEEDS DIGEST VERIFICATION CHECKS PASSED (shots saved to ${SHOTS_DIR})`);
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
  console.error('NEEDS DIGEST VERIFICATION FAILED:', err);
  process.exit(1);
});
