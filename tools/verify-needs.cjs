#!/usr/bin/env node
'use strict';

// End-to-end headless browser verification & visual capture for 0.22.0 Requirements Checklist (要求清单).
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
const { words: NEEDS_WORDS, calls: NEEDS_CALLS } = require(path.join(FIXTURES_DIR, 'needs-demo.cjs'));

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
  console.error(`NEEDS VERIFICATION WATCHDOG EXCEEDED (${OVERALL_WATCHDOG_MS}ms); terminating children`);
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

async function checkNeedsGeometry(evalBoard, label, { allowZeroCells = false } = {}) {
  const geom = await evalBoard((w, d) => {
    const mod = d.querySelector('.wb-module.kind-needs');
    if (!mod) return { missing: true };
    const mr = mod.getBoundingClientRect();
    const cells = [...mod.querySelectorAll('.wb-need-cell')].map(el => {
      const r = el.getBoundingClientRect();
      return {
        key: el.dataset.needKey,
        n: el.dataset.needNum,
        left: r.left, top: r.top, right: r.right, bottom: r.bottom,
        w: r.width, h: r.height,
        scrollW: el.scrollWidth, clientW: el.clientWidth,
      };
    });
    const footEl = mod.querySelector('.wb-need-foot');
    const foot = footEl ? footEl.getBoundingClientRect() : null;
    const boxes = [...cells, ...(foot ? [{ key: '__foot', left: foot.left, top: foot.top, right: foot.right, bottom: foot.bottom }] : [])];

    const outOfBounds = [];
    for (const b of boxes) {
      if (b.left < mr.left - 2 || b.right > mr.right + 2 || b.top < mr.top - 2 || b.bottom > mr.bottom + 2) {
        outOfBounds.push(b.key);
      }
    }
    const textOverflow = [];
    for (const c of cells) {
      if (c.scrollW > c.clientW + 2) textOverflow.push({ key: c.key, scrollW: c.scrollW, clientW: c.clientW });
    }
    const overlaps = [];
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i], b = boxes[j];
        const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (ox > 2 && oy > 2) overlaps.push([a.key, b.key, Math.round(ox), Math.round(oy)]);
      }
    }
    return {
      missing: false,
      cellCount: cells.length,
      hasFoot: Boolean(footEl),
      title: mod.querySelector('.wb-mod-title')?.textContent?.trim() || '',
      summary: mod.querySelector('.wb-needs-summary')?.textContent?.trim() || '',
      footText: footEl?.textContent?.trim() || '',
      outOfBounds,
      textOverflow,
      overlaps,
    };
  });
  assert.equal(geom.missing, false, `${label}: missing .wb-module.kind-needs`);
  if (!allowZeroCells) assert.ok(geom.cellCount > 0, `${label}: expected cells`);
  assert.deepEqual(geom.outOfBounds, [], `${label}: outOfBounds=${JSON.stringify(geom.outOfBounds)}`);
  assert.deepEqual(geom.textOverflow, [], `${label}: textOverflow=${JSON.stringify(geom.textOverflow)}`);
  assert.deepEqual(geom.overlaps, [], `${label}: overlaps=${JSON.stringify(geom.overlaps)}`);
  return geom;
}

async function main() {
  const bin = findHeadlessShell();
  console.log(`Using Playwright headless shell: ${path.basename(bin)}`);

  const { child: hostProc, url: hostUrl } = await startTaskHost();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-needs-'));
  const { child: browserProc, browserWs } = await startBrowser(bin, userDataDir, 'zh-CN');
  const cdp = await CDP.connect(browserWs);

  try {
    // =========================================================================
    // [1/3] Board A: demo-needs.cjs + demo.cjs (both 要求 + 思路线 on same sheet)
    // =========================================================================
    const taskDemo = 'needs_demo';
    for (const w of NEEDS_WORDS) {
      await hostPost(hostUrl, 'say', { task: taskDemo, text: w });
    }
    // Draw needs + thread + sheet modules together
    for (const args of [...NEEDS_CALLS, ...THREAD_CALLS]) {
      await hostCall(hostUrl, taskDemo, 'board_draw', args);
    }

    const demoLight = await openSession(cdp, `${hostUrl}?task=${taskDemo}&theme=light`, 1440, 900);
    await demoLight.setLang('zh');
    const geomZh = await checkNeedsGeometry(demoLight.evalBoard, 'needs demo 1440 light zh');
    assert.equal(geomZh.title, '要求');
    assert.equal(geomZh.summary, '还差 5 条');
    assert.equal(geomZh.footText, '做完 2 条 · 不要了 1 条');
    await demoLight.shot('needs-1440-light-zh.png');

    // Zone bar: 要求 BEFORE 思路线
    const zonesZh = await demoLight.evalBoard((w, d) => [...d.querySelectorAll('#sheet-zone-bar .sheet-zone-btn')].map(b => b.textContent.trim()));
    const iNeedsZh = zonesZh.indexOf('要求');
    const iThreadZh = zonesZh.indexOf('思路线');
    assert.ok(iNeedsZh >= 0 && iThreadZh > iNeedsZh, `Expected 要求 before 思路线 in zone bar: ${JSON.stringify(zonesZh)}`);

    // Selecting __needs MUST NOT show history/version controls (it has its own `was` wording)
    const needsNoHistory = await demoLight.evalBoard(async (w, d) => {
      const mod = d.querySelector('.wb-module.kind-needs');
      const r = mod.getBoundingClientRect();
      mod.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 3, clientX: r.left + 12, clientY: r.top + 12 }));
      w.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 3, clientX: r.left + 12, clientY: r.top + 12 }));
      await new Promise(r => setTimeout(r, 200));
      const hasHist = Boolean(d.querySelector('#a-float-bar [data-bar-ctrl="module-history"]'));
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return hasHist;
    });
    assert.equal(needsNoHistory, false, '__needs must NOT show module-history version bar');

    // Click EVERY visible cell and verify popup content; specifically inspect `color` (2 original messages + old wording)
    const cellKeys = await demoLight.evalBoard((w, d) => [...d.querySelectorAll('.wb-need-cell')].map(el => el.dataset.needKey));
    assert.deepEqual(cellKeys, ['late', 'color', 'big', 'cups', 'report']);

    for (const key of cellKeys) {
      const res = await demoLight.evalBoard(async (w, d, k) => {
        const btn = d.querySelector(`.wb-need-cell[data-need-key="${k}"]`);
        btn.click();
        for (let i = 0; i < 30; i++) {
          await new Promise(r => setTimeout(r, 60));
          const pop = d.getElementById('thread-popover');
          if (pop && !pop.hidden && !pop.querySelector('.tp-loading')) break;
        }
        const pop = d.getElementById('thread-popover');
        return {
          text: pop.innerText,
          wordCount: pop.querySelectorAll('.tp-word-item').length,
          wasCount: pop.querySelectorAll('.tp-was-item').length,
        };
      }, key);
      assert.ok(res.wordCount >= 1, `Expected original words for ${key}: ${res.text}`);
      if (key === 'color') {
        assert.equal(res.wordCount, 2, `Expected 2 original messages for color, got ${res.wordCount}:\n${res.text}`);
        assert.ok(res.text.includes('海报用蓝色，字要大') && res.text.includes('海报还是改成绿色吧，和杯子一个颜色'), res.text);
        assert.ok(res.text.includes('改过的旧说法') && res.text.includes('海报用蓝色'), res.text);
        await demoLight.shot('needs-popover-words.png');
      }
      // Close via Escape on `color`, via × on `cups`, via outside click on others
      if (key === 'color') {
        const escRes = await demoLight.evalBoard(async (w, d) => {
          w.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await new Promise(r => setTimeout(r, 60));
          return { hidden: d.getElementById('thread-popover').hidden, focusedKey: d.activeElement?.dataset?.needKey || null };
        });
        assert.equal(escRes.hidden, true);
        assert.equal(escRes.focusedKey, 'color', 'Escape should restore focus to color cell');
      } else if (key === 'cups') {
        const xRes = await demoLight.evalBoard(async (w, d) => {
          d.querySelector('#thread-popover .tp-close').click();
          await new Promise(r => setTimeout(r, 60));
          return { hidden: d.getElementById('thread-popover').hidden, focusedKey: d.activeElement?.dataset?.needKey || null };
        });
        assert.equal(xRes.hidden, true);
        assert.equal(xRes.focusedKey, 'cups', '× close should restore focus to cups cell');
      } else {
        const outRes = await demoLight.evalBoard(async (w, d) => {
          d.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 8, clientY: 8 }));
          await new Promise(r => setTimeout(r, 60));
          return d.getElementById('thread-popover').hidden;
        });
        assert.equal(outRes, true, 'Outside click should close popover');
      }
    }

    // Failure resilience: when board_page_history fails, popup shows "原话没取到" while other fields stay visible
    await hostPost(hostUrl, 'ctl', { fail: { board_page_history: true } });
    const failRes = await demoLight.evalBoard(async (w, d) => {
      d.querySelector('.wb-need-cell[data-need-key="color"]').click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 60));
        const pop = d.getElementById('thread-popover');
        if (pop && !pop.hidden && !pop.querySelector('.tp-loading')) break;
      }
      const txt = d.getElementById('thread-popover').innerText;
      d.querySelector('#thread-popover .tp-close').click();
      return txt;
    });
    await hostPost(hostUrl, 'ctl', { fail: {} });
    assert.ok(failRes.includes('原话没取到'), `Expected 原话没取到 on history failure:\n${failRes}`);
    assert.ok(failRes.includes('海报用绿色，和杯子同一个色号') && failRes.includes('海报用蓝色'), `Other fields must stay visible:\n${failRes}`);

    // Click `foot` -> list shows done & dropped -> click `office` -> detail with why + original word -> Back returns to list
    const footFlow = await demoLight.evalBoard(async (w, d) => {
      const footBtn = d.querySelector('.wb-need-foot');
      footBtn.click();
      await new Promise(r => setTimeout(r, 80));
      const listText = d.getElementById('thread-popover').innerText;
      d.querySelector('#thread-popover .tp-more-item[data-foot-need-key="office"]').click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 60));
        const pop = d.getElementById('thread-popover');
        if (pop && !pop.hidden && !pop.querySelector('.tp-loading') && pop.querySelector('.tp-why')) break;
      }
      const detailText = d.getElementById('thread-popover').innerText;
      d.querySelector('#thread-popover .tp-back').click();
      await new Promise(r => setTimeout(r, 60));
      const backCount = d.querySelectorAll('#thread-popover .tp-more-item').length;
      d.querySelector('#thread-popover .tp-close').click();
      await new Promise(r => setTimeout(r, 60));
      const focusedFoot = d.activeElement?.dataset?.needFoot === '1';
      return { listText, detailText, backCount, focusedFoot };
    });
    assert.ok(footFlow.listText.includes('只在城东两所学校试') && footFlow.listText.includes('做办公室团购'), footFlow.listText);
    assert.ok(footFlow.detailText.includes('为什么不要了') && footFlow.detailText.includes('不要做办公室团购了'), footFlow.detailText);
    assert.equal(footFlow.backCount, 3, 'Back should return to 3-item done+dropped list');
    assert.equal(footFlow.focusedFoot, true, 'Closing from foot flow should restore focus to foot button');

    // Click "评论这条" on `color` (#3) -> draft starts with "第 3 条要求：海报用绿色，和杯子同一个色号\n" -> submit -> pinpoint pin
    const needComment = await demoLight.evalBoard(async (w, d) => {
      d.querySelector('.wb-need-cell[data-need-key="color"]').click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 60));
        if (d.querySelector('#thread-popover [data-need-comment="color"]')) break;
      }
      d.querySelector('#thread-popover [data-need-comment="color"]').click();
      await new Promise(r => setTimeout(r, 120));
      const ta = d.querySelector('#a-comment-panel .comment-input');
      const initialVal = ta?.value || '';
      if (ta) {
        ta.value = initialVal + '色号确认 #0F7A52';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        d.querySelector('#a-comment-panel .comment-submit-btn').click();
      }
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (d.querySelector('.wb-comment-pin[data-pin-kind="thread"]')) break;
      }
      const hasPin = Boolean(d.querySelector('.wb-comment-pin[data-pin-kind="thread"]'));
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return { initialVal, hasPin };
    });
    assert.equal(needComment.initialVal, '第 3 条要求：海报用绿色，和杯子同一个色号\n');
    assert.equal(needComment.hasPin, true);

    // Search: matches `text`, `why`, and `was`, but MUST NOT match original raw words!
    const searchCheck = await demoLight.evalBoard(async (w, d) => {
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
      const hitText = await run('30 毫克');
      const hitWhy = await run('摆摊许可');
      const hitWas = await run('海报用蓝色');
      const missRawWord1 = await run('咖啡因要低');
      const missRawWord2 = await run('和杯子一个颜色');
      d.getElementById('search-close-btn').click();
      return { hitText, hitWhy, hitWas, missRawWord1, missRawWord2 };
    });
    assert.match(searchCheck.hitText, /\d+\s*\/\s*\d+/, `Search missed text: ${searchCheck.hitText}`);
    assert.match(searchCheck.hitWhy, /\d+\s*\/\s*\d+/, `Search missed why: ${searchCheck.hitWhy}`);
    assert.match(searchCheck.hitWas, /\d+\s*\/\s*\d+/, `Search missed was: ${searchCheck.hitWas}`);
    assert.doesNotMatch(searchCheck.missRawWord1, /\d+\s*\/\s*\d+/, `Search leaked raw word 1: ${searchCheck.missRawWord1}`);
    assert.doesNotMatch(searchCheck.missRawWord2, /\d+\s*\/\s*\d+/, `Search leaked raw word 2: ${searchCheck.missRawWord2}`);

    // Privacy check: localStorage, PNG export, Share text MUST NOT contain raw user words
    await demoLight.setLang('en');
    const zonesEn = await demoLight.evalBoard((w, d) => [...d.querySelectorAll('#sheet-zone-bar .sheet-zone-btn')].map(b => b.textContent.trim()));
    const iNeedsEn = zonesEn.indexOf('Requirements');
    const iThreadEn = zonesEn.indexOf('Idea trail');
    assert.ok(iNeedsEn >= 0 && iThreadEn > iNeedsEn, `Expected Requirements before Idea trail: ${JSON.stringify(zonesEn)}`);

    const privacyAndExport = await demoLight.evalBoard(async (w, d) => {
      const lsDump = JSON.stringify(Object.fromEntries(Object.keys(w.localStorage).map(k => [k, w.localStorage.getItem(k)])));
      // PNG Export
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

      // Share entire board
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
    assert.equal(privacyAndExport.pngOk, true, 'PNG export with Requirements failed');
    assert.equal(privacyAndExport.shareImgOk, true, 'Share image with Requirements failed');
    assert.ok(privacyAndExport.shareText.includes('[Requirements]'), 'Share text missing [Requirements]');
    for (const rawWord of ['咖啡因要低', '和杯子一个颜色', '进度如何', '别铺太开']) {
      assert.equal(privacyAndExport.lsDump.includes(rawWord), false, `localStorage leaked raw word: ${rawWord}`);
      assert.equal(privacyAndExport.shareText.includes(rawWord), false, `Share text leaked raw word: ${rawWord}`);
    }

    assert.deepEqual(demoLight.pageErrors, [], `demoLight pageErrors: ${demoLight.pageErrors.join('\n')}`);
    await demoLight.close();

    // Dark EN 1440 + Narrow 390 light ZH & dark EN shots
    const demoDarkEn = await openSession(cdp, `${hostUrl}?task=${taskDemo}&theme=dark`, 1440, 900);
    await demoDarkEn.setLang('en');
    const geomEn = await checkNeedsGeometry(demoDarkEn.evalBoard, 'needs demo 1440 dark en');
    assert.equal(geomEn.title, 'Requirements');
    assert.equal(geomEn.summary, '5 open');
    assert.equal(geomEn.footText, '2 done · 1 dropped');
    await demoDarkEn.shot('needs-1440-dark-en.png');
    assert.deepEqual(demoDarkEn.pageErrors, [], `demoDarkEn pageErrors: ${demoDarkEn.pageErrors.join('\n')}`);
    await demoDarkEn.close();

    const demo390Zh = await openSession(cdp, `${hostUrl}?task=${taskDemo}&theme=light`, 390, 844);
    await demo390Zh.setLang('zh');
    await demo390Zh.shot('needs-390-light-zh.png');
    assert.deepEqual(demo390Zh.pageErrors, [], `demo390Zh pageErrors: ${demo390Zh.pageErrors.join('\n')}`);
    await demo390Zh.close();

    const demo390En = await openSession(cdp, `${hostUrl}?task=${taskDemo}&theme=dark`, 390, 844);
    await demo390En.setLang('en');
    await demo390En.shot('needs-390-dark-en.png');
    assert.deepEqual(demo390En.pageErrors, [], `demo390En pageErrors: ${demo390En.pageErrors.join('\n')}`);
    await demo390En.close();
    console.log('PASS [1/3]: demo-needs board (cells, 2-word popup, history failure fallback, foot list/back, 3 close ways+focus, comment, zone order, search, privacy, PNG/Share, 1440/390 light/dark EN/ZH)');

    // =========================================================================
    // [2/3] Board B: 200 long requirements (60-char-wide + long English tokens), every item has `was`
    // =========================================================================
    const task200 = 'needs_200';
    // Create 200 items in 5 batches of 40, then update all 200 in 5 batches of 40 so every item has `was`
    await hostCall(hostUrl, task200, 'board_draw', {
      sheet: { zones: [{ key: 'z1', title: 'Scope' }, { key: 'z2', title: 'Delivery' }] },
      modules: [
        { key: 'h', kind: 'hero', title: '200-requirement stress check' },
        { key: 'm1', kind: 'table', zone: 'z1', title: 'Overview', cols: ['Area', 'Owner'], rows: [['API', 'Core'], ['UI', 'Design']] },
        { key: 'm2', kind: 'table', zone: 'z2', title: 'Schedule', cols: ['Phase', 'Window'], rows: [['Beta', 'Week 2']] },
      ],
    });
    for (let start = 0; start < 200; start += 40) {
      const batch = Array.from({ length: 40 }, (_, j) => {
        const i = start + j + 1;
        return { key: `r${i}`, text: `Initial draft requirement #${i} before final wording revision` };
      });
      await hostCall(hostUrl, task200, 'board_draw', { needs: batch });
    }
    for (let start = 0; start < 200; start += 40) {
      const batch = Array.from({ length: 40 }, (_, j) => {
        const i = start + j + 1;
        const text = i % 2 === 0
          ? `Req ${i}: SynchronizationEndpointConfigurationValidator must preserve idempotency across retries and log audit keys`
          : `第 ${i} 条长要求：导出与分享页面必须完整保留所有表格与模块对齐并确保中英文超长字段在窄屏与宽屏下均不发生截断或重叠`;
        return { key: `r${i}`, text, why: `Revised wording #${i}` };
      });
      await hostCall(hostUrl, task200, 'board_draw', { needs: batch });
    }

    const sess200 = await openSession(cdp, `${hostUrl}?task=${task200}&theme=light`, 1440, 900);
    await sess200.setLang('en');
    const geom200En = await checkNeedsGeometry(sess200.evalBoard, 'needs 200 1440 light en');
    const shown200 = geom200En.cellCount;
    assert.ok(shown200 >= 2 && shown200 <= 24, `Expected 2-24 cells shown, got ${shown200}`);
    assert.equal(geom200En.summary, `200 open, showing first ${shown200}`);
    assert.equal(geom200En.hasFoot, true, '200-item board should render foot for the remaining items');
    assert.ok(geom200En.footText.includes(String(200 - shown200)), `Foot should mention the remaining count: ${geom200En.footText}`);
    await sess200.shot('needs-200-1440-light-en.png');

    await sess200.setLang('zh');
    const geom200Zh = await checkNeedsGeometry(sess200.evalBoard, 'needs 200 1440 light zh');
    assert.equal(geom200Zh.summary, `还差 200 条，列出前 ${shown200} 条`);
    // Verify foot opens the remaining open items
    const foot200Count = await sess200.evalBoard(async (w, d) => {
      d.querySelector('.wb-need-foot').click();
      await new Promise(r => setTimeout(r, 80));
      const count = d.querySelectorAll('#thread-popover .tp-more-item').length;
      d.querySelector('#thread-popover .tp-close').click();
      return count;
    });
    assert.equal(foot200Count, 200 - shown200, `Expected ${200 - shown200} remaining open items in foot list, got ${foot200Count}`);
    assert.deepEqual(sess200.pageErrors, [], `sess200 pageErrors: ${sess200.pageErrors.join('\n')}`);
    await sess200.close();
    console.log('PASS [2/3]: 200 long requirements (60-char CJK + long English tokens, all with `was`, 0 overlaps, 0 overflow, foot lists the rest)');

    // =========================================================================
    // [3/3] Board C: All requirements completed/dropped (only `foot` in body)
    // =========================================================================
    const taskDone = 'needs_done';
    await hostCall(hostUrl, taskDone, 'board_draw', {
      modules: [{ key: 'h', kind: 'hero', title: '全部验收完成' }],
      needs: [
        { key: 'd1', text: '接口延迟低于 200ms', state: 'done', why: '压测 p95 140ms' },
        { key: 'd2', text: '深浅色对比度达标', state: 'done', why: '设计复核通过' },
        { key: 'd3', text: '旧版导出按钮', state: 'dropped', why: '已合并进统一导出菜单' },
      ],
    });
    const sessDone = await openSession(cdp, `${hostUrl}?task=${taskDone}&theme=light`, 1440, 900);
    await sessDone.setLang('zh');
    const geomDone = await checkNeedsGeometry(sessDone.evalBoard, 'needs all-done 1440 light zh', { allowZeroCells: true });
    assert.equal(geomDone.cellCount, 0);
    assert.equal(geomDone.summary, '还差 0 条');
    assert.equal(geomDone.footText, '做完 2 条 · 不要了 1 条');
    await sessDone.shot('needs-done-1440-light-zh.png');
    assert.deepEqual(sessDone.pageErrors, [], `sessDone pageErrors: ${sessDone.pageErrors.join('\n')}`);
    await sessDone.close();
    console.log('PASS [3/3]: All-done requirements board (0 cells, foot only) verified');

    console.log(`\nALL NEEDS VERIFICATION CHECKS PASSED (shots saved to ${SHOTS_DIR})`);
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
  console.error('NEEDS VERIFICATION FAILED:', err);
  process.exit(1);
});
