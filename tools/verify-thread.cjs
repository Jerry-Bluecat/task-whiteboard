#!/usr/bin/env node
'use strict';

// End-to-end headless browser verification & visual capture for 0.22.0 Idea Trail (思路线) & History Preview.
// Uses Playwright's dedicated chrome-headless-shell + simulated host work/agy-preview/task-host.cjs.
// Saves screenshots to ../../work/thread022/shots/ for visual inspection.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const SHOTS_DIR = process.env.SHOTS_DIR
  ? path.resolve(process.env.SHOTS_DIR)
  : path.join(os.tmpdir(), 'task-whiteboard-thread-shots');
const { calls: DEMO_CALLS } = require(path.join(FIXTURES_DIR, 'thread-demo.cjs'));
const GRAPH_FIXTURE = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'thread-graph.json'), 'utf8'));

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
  console.error(`THREAD VERIFICATION WATCHDOG EXCEEDED (${OVERALL_WATCHDOG_MS}ms); terminating children`);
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

  const evalHost = async (fn, ...args) => {
    const expr = `(${fn.toString()})(...${JSON.stringify(args)})`;
    const r = await cdp.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) {
      throw new Error(`evalHost error: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    }
    return r.result?.value;
  };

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
  // Wait for board iframe ready and elements rendered
  for (let i = 0; i < 60; i++) {
    const ok = await evalBoard((w, d) => Boolean(d && d.getElementById('layer-elements') && d.getElementById('layer-elements').children.length > 0)).catch(() => false);
    if (ok) break;
    await sleep(100);
  }
  await sleep(250);

  const setViewport = async (w, h) => {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: false }, sessionId);
    await evalBoard(async (win, doc) => {
      win.dispatchEvent(new Event('resize'));
      await new Promise(r => setTimeout(r, 120));
      doc.querySelector('#sheet-zone-bar [data-sheet-stop="all"]')?.click();
      await new Promise(r => setTimeout(r, 420));
    });
    await sleep(120);
  };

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

  return { sessionId, pageErrors, evalHost, evalBoard, setViewport, shot, setLang, close };
}

async function checkThreadGeometry(evalBoard, label) {
  const geom = await evalBoard((w, d) => {
    const mod = d.querySelector('.wb-module.kind-thread');
    if (!mod) return { missing: true };
    const mr = mod.getBoundingClientRect();
    const nodes = [...mod.querySelectorAll('.wb-thread-node')].map(el => {
      const r = el.getBoundingClientRect();
      return {
        id: el.dataset.threadNode,
        kind: el.dataset.threadKind,
        text: el.innerText.replace(/\n/g, ' | '),
        left: r.left, top: r.top, right: r.right, bottom: r.bottom,
        w: r.width, h: r.height,
      };
    });
    const outOfBounds = [];
    for (const n of nodes) {
      if (n.left < mr.left - 2 || n.right > mr.right + 2 || n.top < mr.top - 2 || n.bottom > mr.bottom + 2) {
        outOfBounds.push({ id: n.id, kind: n.kind, text: n.text });
      }
    }
    const overlaps = [];
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i], b = nodes[j];
        const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (ox > 2 && oy > 2) {
          overlaps.push([`${a.id}(${a.kind})`, `${b.id}(${b.kind})`, Math.round(ox), Math.round(oy)]);
        }
      }
    }
    return {
      missing: false,
      nodeCount: nodes.length,
      dotCount: mod.querySelectorAll('.wb-thread-dot').length,
      tmCount: mod.querySelectorAll('.wb-thread-tm').length,
      outOfBounds,
      overlaps,
    };
  });
  assert.equal(geom.missing, false, `${label}: missing .wb-module.kind-thread`);
  assert.ok(geom.nodeCount > 0, `${label}: expected thread nodes`);
  assert.deepEqual(geom.outOfBounds, [], `${label}: thread nodes out of module bounds: ${JSON.stringify(geom.outOfBounds)}`);
  assert.deepEqual(geom.overlaps, [], `${label}: thread node boxes overlapped: ${JSON.stringify(geom.overlaps)}`);
  return geom;
}

async function main() {
  const bin = findHeadlessShell();
  console.log(`Using Playwright headless shell: ${path.basename(bin)}`);

  const { child: hostProc, url: hostUrl } = await startTaskHost();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-thread-'));
  const { child: browserProc, browserWs } = await startBrowser(bin, userDataDir, 'zh-CN');
  const cdp = await CDP.connect(browserWs);

  try {
    // =========================================================================
    // [1/4] Board A: demo.cjs — multi-version modules, dropped refs, live jump,
    //       commenting, search, zone bar, PNG export, Share, EN/ZH + light/dark + 1440/390
    // =========================================================================
    const taskDemo = 'thread_demo';
    for (const callArgs of DEMO_CALLS) {
      await hostCall(hostUrl, taskDemo, 'board_draw', callArgs);
    }

    const demoLight = await openSession(cdp, `${hostUrl}?task=${taskDemo}&theme=light`, 1440, 900);
    await demoLight.setLang('zh');
    await checkThreadGeometry(demoLight.evalBoard, 'demo 1440 light zh');
    await demoLight.shot('demo-1440-light-zh.png');

    // Zone bar contains 思路线 in ZH, Idea trail in EN
    const zoneZh = await demoLight.evalBoard((w, d) => [...d.querySelectorAll('#sheet-zone-bar .sheet-zone-btn')].map(b => b.textContent.trim()));
    assert.ok(zoneZh.includes('思路线'), `Zone bar missing 思路线: ${JSON.stringify(zoneZh)}`);

    // Search finds idea name and dropped reason
    const searchRes = await demoLight.evalBoard(async (w, d) => {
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
      const c1 = await run('晚自习不犯困');
      const c2 = await run('隔壁降到八块');
      d.getElementById('search-close-btn').click();
      return { c1, c2 };
    });
    assert.match(searchRes.c1, /\d+\s*\/\s*\d+/, `Search failed to match idea name: ${searchRes.c1}`);
    assert.match(searchRes.c2, /\d+\s*\/\s*\d+/, `Search failed to match dropped why: ${searchRes.c2}`);

    // Click dropped node with refs (`cheap`) -> verify popup content, scaled module preview, screenshot, Escape close + focus return
    const droppedPop = await demoLight.evalBoard(async (w, d) => {
      const btn = d.querySelector('.wb-thread-node[data-thread-node="cheap"]');
      if (!btn) throw new Error('Missing cheap node');
      btn.click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        const pop = d.getElementById('thread-popover');
        if (pop && !pop.hidden && pop.querySelector('.tp-ref-viewport')) break;
      }
      const pop = d.getElementById('thread-popover');
      return {
        hidden: pop.hidden,
        text: pop.innerText,
        refCount: pop.querySelectorAll('.tp-ref-viewport').length,
        refHeights: [...pop.querySelectorAll('.tp-ref-viewport')].map(el => el.getBoundingClientRect().height),
        hasCommentBtn: Boolean(pop.querySelector('[data-thread-comment="cheap"]')),
      };
    });
    assert.equal(droppedPop.hidden, false);
    assert.ok(droppedPop.text.includes('学生价奶茶'), droppedPop.text);
    assert.ok(droppedPop.text.includes('隔壁降到八块，拼不过'), droppedPop.text);
    assert.ok(droppedPop.text.includes('为什么放弃'), droppedPop.text);
    assert.ok(droppedPop.text.includes('想捡回来，在这条上写评论发给 agent。'), droppedPop.text);
    assert.ok(droppedPop.refCount >= 1, `Expected scaled old module refs for cheap, got ${droppedPop.refCount}`);
    assert.ok(droppedPop.refHeights.every(h => h >= 48), `Ref viewport heights too small: ${JSON.stringify(droppedPop.refHeights)}`);
    assert.equal(droppedPop.hasCommentBtn, true);
    await demoLight.shot('demo-popover-dropped.png');

    // Close way 1: Escape + focus returns to clicked node
    const escFocus = await demoLight.evalBoard(async (w, d) => {
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 60));
      return {
        hidden: d.getElementById('thread-popover').hidden,
        focusedNode: d.activeElement?.dataset?.threadNode || null,
      };
    });
    assert.equal(escFocus.hidden, true, 'Escape should close thread popover');
    assert.equal(escFocus.focusedNode, 'cheap', 'Escape should restore focus to cheap node');

    // Click dropped node WITHOUT refs (`box`) -> verify "当时没有留下内容", then Close way 2: × button + focus return
    const noRefPop = await demoLight.evalBoard(async (w, d) => {
      const btn = d.querySelector('.wb-thread-node[data-thread-node="box"]');
      if (!btn) throw new Error('Missing box node');
      btn.click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        const pop = d.getElementById('thread-popover');
        if (pop && !pop.hidden && pop.querySelector('.tp-ref-empty')) break;
      }
      const pop = d.getElementById('thread-popover');
      const text = pop.innerText;
      pop.querySelector('.tp-close').click();
      await new Promise(r => setTimeout(r, 60));
      return {
        text,
        closedAfterX: pop.hidden,
        focusedNode: d.activeElement?.dataset?.threadNode || null,
      };
    });
    assert.ok(noRefPop.text.includes('当时没有留下内容'), `Missing empty ref notice: ${noRefPop.text}`);
    assert.equal(noRefPop.closedAfterX, true, '× button should close popover');
    assert.equal(noRefPop.focusedNode, 'box', '× close should restore focus to box node');

    // Click root (`q`) & close way 3: outside click
    const rootOutside = await demoLight.evalBoard(async (w, d) => {
      const btn = d.querySelector('.wb-thread-node[data-thread-node="q"]');
      if (!btn) throw new Error('Missing root q node');
      btn.click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        const pop = d.getElementById('thread-popover');
        if (pop && !pop.hidden && pop.querySelector('.tp-meta')) break;
      }
      const text = d.getElementById('thread-popover').innerText;
      d.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 10, clientY: 10 }));
      await new Promise(r => setTimeout(r, 60));
      return { text, closedAfterOutside: d.getElementById('thread-popover').hidden };
    });
    assert.ok(rootOutside.text.includes('新茶主打什么'), rootOutside.text);
    assert.equal(rootOutside.closedAfterOutside, true, 'Outside click should close popover');

    // Click `now` (`night`) -> verify live button "看现在这块" jumps & selects target module
    const liveJump = await demoLight.evalBoard(async (w, d) => {
      const btn = d.querySelector('.wb-thread-node[data-thread-node="night"]');
      if (!btn) throw new Error('Missing now night node');
      btn.click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (d.querySelector('#thread-popover .tp-live-btn')) break;
      }
      const liveBtn = d.querySelector('#thread-popover .tp-live-btn');
      if (!liveBtn) return { found: false };
      const targetKey = liveBtn.dataset.liveKey;
      liveBtn.click();
      await new Promise(r => setTimeout(r, 120));
      const selMod = d.querySelector('.wb-module.selected');
      return {
        found: true,
        targetKey,
        popoverClosed: d.getElementById('thread-popover').hidden,
        selectedModKey: selMod?.dataset?.modKey || null,
      };
    });
    assert.equal(liveJump.found, true, 'Expected live jump button on night');
    assert.equal(liveJump.popoverClosed, true, 'Clicking live button should close popover');
    assert.equal(liveJump.selectedModKey, liveJump.targetKey, 'Live jump should select target module');

    // Return camera to Overview so full board & `ask` card are cleanly framed for subsequent checks & shots
    await demoLight.evalBoard(async (w, d) => {
      d.querySelector('#sheet-zone-bar [data-sheet-stop="all"]')?.click();
      await new Promise(r => setTimeout(r, 420));
    });

    // Click "评论这条" from `cheap` popup -> opens comment on __thread with "想法：学生价奶茶\n" prefix, submit -> pinpoint pin appears
    const threadComment = await demoLight.evalBoard(async (w, d) => {
      d.querySelector('.wb-thread-node[data-thread-node="cheap"]').click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (d.querySelector('#thread-popover [data-thread-comment="cheap"]')) break;
      }
      d.querySelector('#thread-popover [data-thread-comment="cheap"]').click();
      await new Promise(r => setTimeout(r, 120));
      const ta = d.querySelector('#a-comment-panel .comment-input');
      const initialVal = ta?.value || '';
      if (ta) {
        ta.value = initialVal + '下个月再测一次';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        d.querySelector('#a-comment-panel .comment-submit-btn').click();
      }
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 100));
        if (d.querySelector('.wb-comment-pin[data-pin-kind="thread"]')) break;
      }
      const pin = d.querySelector('.wb-comment-pin[data-pin-kind="thread"]');
      // Close comment panel so board stays clean
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 80));
      return { initialVal, hasThreadPin: Boolean(pin) };
    });
    assert.equal(threadComment.initialVal, '想法：学生价奶茶\n', `Unexpected comment prefix: ${JSON.stringify(threadComment.initialVal)}`);
    assert.equal(threadComment.hasThreadPin, true, 'Expected pinpoint comment pin on thread module');

    // Comment tool (C) directly clicking on thread module opens new comment on __thread
    const commentToolOnThread = await demoLight.evalBoard(async (w, d) => {
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true }));
      await new Promise(r => setTimeout(r, 80));
      const mod = d.querySelector('.wb-module.kind-thread');
      const r = mod.getBoundingClientRect();
      const target = mod.querySelector('.wb-thread-stage') || mod;
      target.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, button: 0, pointerId: 9, pointerType: 'mouse',
        clientX: Math.round(r.left + r.width * 0.4), clientY: Math.round(r.top + r.height * 0.5),
      }));
      await new Promise(r => setTimeout(r, 100));
      const open = !d.getElementById('a-comment-panel').hidden;
      const selKind = d.querySelector('.wb-module.selected')?.dataset?.modKind || null;
      const popHidden = d.getElementById('thread-popover').hidden;
      // Close comment panel & return to select tool
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', bubbles: true }));
      await new Promise(r => setTimeout(r, 80));
      return { open, selKind, popHidden };
    });
    assert.equal(commentToolOnThread.open, true, 'Comment tool click on thread should open comment panel');
    assert.equal(commentToolOnThread.selKind, 'thread', 'Comment should anchor to thread module');
    assert.equal(commentToolOnThread.popHidden, true, 'Comment tool click must not open idea popover');

    // Return to Overview before history check so `ask` card & its `.is-old` badge are framed in demo-old-version.png
    await demoLight.evalBoard(async (w, d) => {
      d.querySelector('#sheet-zone-bar [data-sheet-stop="all"]')?.click();
      await new Promise(r => setTimeout(r, 420));
    });

    // Flip old versions (翻旧版): single-version module `b` has NO version controls; 3-version `ask` has ‹/›
    const historyCheck = await demoLight.evalBoard(async (w, d) => {
      // Single-version module `b`
      const modB = d.querySelector('.wb-module[data-mod-key="b"]');
      const rb = modB.getBoundingClientRect();
      modB.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 11, clientX: rb.left + 20, clientY: rb.top + 20 }));
      w.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 11, clientX: rb.left + 20, clientY: rb.top + 20 }));
      await new Promise(r => setTimeout(r, 250));
      const bHasHistory = Boolean(d.querySelector('#a-float-bar [data-bar-ctrl="module-history"]'));

      // Multi-version module `ask` (3 versions)
      const modAsk = d.querySelector('.wb-module[data-mod-key="ask"]');
      const ra = modAsk.getBoundingClientRect();
      modAsk.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 12, clientX: ra.left + 20, clientY: ra.top + 20 }));
      w.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 12, clientX: ra.left + 20, clientY: ra.top + 20 }));
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (d.querySelector('#a-float-bar [data-bar-ctrl="module-history"]')) break;
      }
      const initialLabel = d.querySelector('#a-float-bar [data-history-label]')?.textContent || '';
      const liveTitle = d.querySelector('.wb-module[data-mod-key="ask"] .wb-mod-title')?.textContent || '';

      // Step back to v2
      d.querySelector('#a-float-bar [data-history-action="prev"]').click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (d.querySelector('.wb-module[data-mod-key="ask"]')?.classList.contains('is-old')) break;
      }
      const v2Title = d.querySelector('.wb-module[data-mod-key="ask"] .wb-mod-title')?.textContent || '';
      const v2Badge = d.querySelector('.wb-module[data-mod-key="ask"] .wb-mod-old-badge')?.textContent || '';

      // Step back to v1
      d.querySelector('#a-float-bar [data-history-action="prev"]').click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        const t = d.querySelector('.wb-module[data-mod-key="ask"] .wb-mod-title')?.textContent || '';
        if (t && t !== v2Title) break;
      }
      const v1Title = d.querySelector('.wb-module[data-mod-key="ask"] .wb-mod-title')?.textContent || '';
      const prevDisabledAtV1 = d.querySelector('#a-float-bar [data-history-action="prev"]').disabled;
      return { bHasHistory, initialLabel, liveTitle, v2Title, v2Badge, v1Title, prevDisabledAtV1 };
    });
    assert.equal(historyCheck.bHasHistory, false, 'Single-version module b must NOT show version bar');
    assert.match(historyCheck.initialLabel, /第 3 版/, `Expected 第 3 版, got ${historyCheck.initialLabel}`);
    assert.equal(historyCheck.liveTitle, '第一周备多少杯');
    assert.equal(historyCheck.v2Title, '包装写提神还是写不熬夜');
    assert.ok(historyCheck.v2Badge.startsWith('旧版 · '), `Expected 旧版 badge, got ${historyCheck.v2Badge}`);
    assert.equal(historyCheck.v1Title, '先在哪几所学校试');
    assert.equal(historyCheck.prevDisabledAtV1, true, 'Prev button should be disabled at v1');
    await demoLight.shot('demo-old-version.png');

    // Step forward -> live, then flip to old -> Escape returns to live; flip to old -> drag exits old preview; flip to old -> agent edit exits old preview
    const historyExits = await demoLight.evalBoard(async (w, d) => {
      // Forward x2 -> live
      d.querySelector('#a-float-bar [data-history-action="next"]').click();
      await new Promise(r => setTimeout(r, 100));
      d.querySelector('#a-float-bar [data-history-action="next"]').click();
      await new Promise(r => setTimeout(r, 100));
      const backToLiveByNext = !d.querySelector('.wb-module[data-mod-key="ask"]').classList.contains('is-old');

      // Flip old -> Escape returns to live
      d.querySelector('#a-float-bar [data-history-action="prev"]').click();
      for (let i = 0; i < 20; i++) {
        await new Promise(r => setTimeout(r, 60));
        if (d.querySelector('.wb-module[data-mod-key="ask"]').classList.contains('is-old')) break;
      }
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 80));
      const backToLiveByEsc = !d.querySelector('.wb-module[data-mod-key="ask"]').classList.contains('is-old');

      // Flip old -> drag exits old preview immediately
      d.querySelector('#a-float-bar [data-history-action="prev"]').click();
      for (let i = 0; i < 20; i++) {
        await new Promise(r => setTimeout(r, 60));
        if (d.querySelector('.wb-module[data-mod-key="ask"]').classList.contains('is-old')) break;
      }
      const modAsk = d.querySelector('.wb-module[data-mod-key="ask"]');
      const ra = modAsk.getBoundingClientRect();
      modAsk.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 14, clientX: ra.left + 20, clientY: ra.top + 20 }));
      w.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 14, clientX: ra.left + 20, clientY: ra.top + 20 }));
      await new Promise(r => setTimeout(r, 80));
      const backToLiveByDrag = !d.querySelector('.wb-module[data-mod-key="ask"]').classList.contains('is-old');

      // Flip old again so host can push an agent edit while viewing old version
      d.querySelector('#a-float-bar [data-history-action="prev"]').click();
      for (let i = 0; i < 20; i++) {
        await new Promise(r => setTimeout(r, 60));
        if (d.querySelector('.wb-module[data-mod-key="ask"]').classList.contains('is-old')) break;
      }
      const isOldBeforeAgent = d.querySelector('.wb-module[data-mod-key="ask"]').classList.contains('is-old');
      return { backToLiveByNext, backToLiveByEsc, backToLiveByDrag, isOldBeforeAgent };
    });
    assert.equal(historyExits.backToLiveByNext, true);
    assert.equal(historyExits.backToLiveByEsc, true);
    assert.equal(historyExits.backToLiveByDrag, true);
    assert.equal(historyExits.isOldBeforeAgent, true);

    // Agent edits `ask` with `same: true` while user is viewing old version -> page watch immediately returns to live new version!
    await hostCall(hostUrl, taskDemo, 'board_draw', {
      modules: [{ key: 'ask', kind: 'decide', same: true, title: '第一周备多少杯（更新）', options: [{ name: '每天一百杯', recommend: true }, { name: '每天一百五十杯' }] }],
    });
    const afterAgentEdit = await demoLight.evalBoard(async (w, d) => {
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 100));
        const mod = d.querySelector('.wb-module[data-mod-key="ask"]');
        const title = mod?.querySelector('.wb-mod-title')?.textContent || '';
        if (mod && !mod.classList.contains('is-old') && title.includes('更新')) {
          return { isOld: false, title };
        }
      }
      const mod = d.querySelector('.wb-module[data-mod-key="ask"]');
      return { isOld: mod?.classList.contains('is-old'), title: mod?.querySelector('.wb-mod-title')?.textContent || '' };
    });
    assert.equal(afterAgentEdit.isOld, false, 'Agent update must exit old-version preview');
    assert.equal(afterAgentEdit.title, '第一周备多少杯（更新）');

    // Switch demoLight to EN -> verify English title "Idea trail", English zone nav, PNG export + Share
    await demoLight.setLang('en');
    await demoLight.evalBoard(async (w, d) => {
      // Dismiss any leftover agent banner, clear selection, and frame Overview cleanly
      d.querySelector('#notify-stack .toast-close, #agent-summary-pill button')?.click();
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 80));
      d.querySelector('#sheet-zone-bar [data-sheet-stop="all"]')?.click();
      await new Promise(r => setTimeout(r, 420));
    });
    await checkThreadGeometry(demoLight.evalBoard, 'demo 1440 light en');
    const enCheck = await demoLight.evalBoard((w, d) => ({
      threadTitle: d.querySelector('.wb-module.kind-thread .wb-mod-title')?.textContent?.trim(),
      legend: d.querySelector('.wb-module.kind-thread .wb-thread-key')?.textContent?.trim(),
      zones: [...d.querySelectorAll('#sheet-zone-bar .sheet-zone-btn')].map(b => b.textContent.trim()),
    }));
    assert.equal(enCheck.threadTitle, 'Idea trail');
    assert.ok(enCheck.legend.includes('Active') && enCheck.legend.includes('Dropped'), enCheck.legend);
    assert.ok(enCheck.zones.includes('Idea trail'), JSON.stringify(enCheck.zones));
    await demoLight.shot('demo-1440-light-en.png');

    // Export PNG & Share dialog on EN board with Idea trail
    const exportOk = await demoLight.evalBoard(async (w, d) => {
      d.getElementById('zoom-btn').click();
      await new Promise(r => setTimeout(r, 60));
      d.querySelector('[data-zoom-action="export-board-png"]').click();
      let ok = false;
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 120));
        const img = d.getElementById('export-png-img');
        if (img && !img.hidden && img.naturalWidth > 0) { ok = true; break; }
      }
      d.getElementById('export-png-close-btn').click();
      await new Promise(r => setTimeout(r, 80));
      // Share dialog (switch scope to the last option: Entire board / 整块白板 so Idea trail is included)
      d.getElementById('share-open-btn').click();
      let shareText = '';
      let shareImgOk = false;
      const scopeSel = d.getElementById('share-scope');
      if (scopeSel && scopeSel.options.length > 0) {
        const lastIdx = String(scopeSel.options.length - 1);
        if (scopeSel.value !== lastIdx) {
          scopeSel.value = lastIdx;
          scopeSel.dispatchEvent(new Event('change'));
        }
      }
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 120));
        shareText = d.getElementById('share-text')?.textContent || '';
        const simg = d.getElementById('share-img');
        shareImgOk = Boolean(simg && !simg.hidden && simg.naturalWidth > 0);
        if (shareText.includes('Idea trail') && shareImgOk) break;
      }
      d.getElementById('share-close-btn').click();
      return { ok, shareImgOk, hasTrail: shareText.includes('Idea trail') };
    });
    assert.equal(exportOk.ok, true, 'PNG export with Idea trail failed');
    assert.equal(exportOk.shareImgOk, true, 'Share image with Idea trail failed');
    assert.equal(exportOk.hasTrail, true, 'Share text should include Idea trail');

    // Narrow 390px light ZH session (fresh 390x844 viewport so genuine narrow layout & popover fit are verified)
    assert.deepEqual(demoLight.pageErrors, [], `demoLight pageErrors: ${demoLight.pageErrors.join('\n')}`);
    await demoLight.close();

    const demo390Light = await openSession(cdp, `${hostUrl}?task=${taskDemo}&theme=light`, 390, 844);
    await demo390Light.setLang('zh');
    const narrowCheck = await demo390Light.evalBoard(async (w, d) => {
      // Open dropped popover on 390px to verify it fits cleanly inside 390px viewport
      const btn = d.querySelector('.wb-thread-node[data-thread-node="cheap"]');
      btn?.click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (d.querySelector('#thread-popover .tp-ref-viewport')) break;
      }
      const pr = d.getElementById('thread-popover').getBoundingClientRect();
      d.querySelector('#thread-popover .tp-close')?.click();
      await new Promise(r => setTimeout(r, 80));
      d.activeElement?.blur?.();
      return { innerW: w.innerWidth, popLeft: pr.left, popRight: pr.right };
    });
    assert.equal(narrowCheck.innerW, 390, `Expected 390px narrow viewport, got ${narrowCheck.innerW}`);
    assert.ok(narrowCheck.popLeft >= 0 && narrowCheck.popRight <= 390.5, `Popover overflowed 390px: ${JSON.stringify(narrowCheck)}`);
    await demo390Light.shot('demo-390-light-zh.png');
    assert.deepEqual(demo390Light.pageErrors, [], `demo390Light pageErrors: ${demo390Light.pageErrors.join('\n')}`);
    await demo390Light.close();

    // Dark theme 1440 ZH + genuine 390 EN shots on demo board
    const demoDark = await openSession(cdp, `${hostUrl}?task=${taskDemo}&theme=dark`, 1440, 900);
    await demoDark.setLang('zh');
    await demoDark.shot('demo-1440-dark-zh.png');
    assert.deepEqual(demoDark.pageErrors, [], `demoDark pageErrors: ${demoDark.pageErrors.join('\n')}`);
    await demoDark.close();

    const demo390Dark = await openSession(cdp, `${hostUrl}?task=${taskDemo}&theme=dark`, 390, 844);
    await demo390Dark.setLang('en');
    await demo390Dark.shot('demo-390-dark-en.png');
    assert.deepEqual(demo390Dark.pageErrors, [], `demo390Dark pageErrors: ${demo390Dark.pageErrors.join('\n')}`);
    await demo390Dark.close();
    console.log('PASS [1/4]: demo.cjs board (popovers, 3 close ways + focus, live jump, comment, search, zone bar, old-version flip + exits, PNG/Share, 1440/390 light/dark EN/ZH)');

    // =========================================================================
    // [2/4] Board B: graph.json fuller multi-lane board (1440/390 light/dark EN/ZH)
    // =========================================================================
    const taskGraph = 'thread_graph';
    const graphThreadBatch1 = GRAPH_FIXTURE.ideas.slice(0, 11).map(({ at, ...rest }) => rest);
    const graphThreadBatch2 = GRAPH_FIXTURE.ideas.slice(11).map(({ at, ...rest }) => rest);
    await hostCall(hostUrl, taskGraph, 'board_draw', {
      sheet: { zones: [{ key: 'z1', title: '人群' }, { key: 'z2', title: '卖点' }, { key: 'z3', title: '备选' }, { key: 'z4', title: '怎么试', tone: 'focus' }] },
      thread: graphThreadBatch1,
      modules: [
        { key: 'h', kind: 'hero', title: '先定人群再定卖点，主打晚自习不犯困', sub: '高三与考研人群、晚上八点后场景' },
        { key: 'd1', kind: 'decide', title: '包装写哪句', options: [{ name: '写不熬夜', recommend: true }, { name: '写提神' }] },
        { key: 't1', kind: 'table', zone: 'z1', title: '目标人群', cols: ['群体', '诉求'], rows: [['高三', '课间快速提神'], ['考研', '晚自习不犯困']] },
        { key: 't2', kind: 'table', zone: 'z2', title: '核心卖点', cols: ['卖点', '依据'], rows: [['低糖', '不怕长胖'], ['提神', '八点也能喝']] },
        { key: 't3', kind: 'table', zone: 'z3', title: '季节线', cols: ['礼盒', '节奏'], rows: [['开学礼盒', '九月限定']] },
        { key: 't4', kind: 'table', zone: 'z4', title: '试卖点', cols: ['地点', '方式'], rows: [['图书馆', '门口摊位'], ['宿舍区', '晚间自提']] },
      ],
    });
    await hostCall(hostUrl, taskGraph, 'board_draw', { thread: graphThreadBatch2 });

    const graphLight = await openSession(cdp, `${hostUrl}?task=${taskGraph}&theme=light`, 1440, 900);
    await graphLight.setLang('zh');
    await checkThreadGeometry(graphLight.evalBoard, 'graph 1440 light zh');
    // Verify `ask` node (m3) and `dot` node (d) popups work
    const askDotOk = await graphLight.evalBoard(async (w, d) => {
      const askBtn = d.querySelector('.wb-thread-node.is-ask[data-thread-node="m3"]');
      if (!askBtn) throw new Error('Missing ask node m3');
      askBtn.click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (d.querySelector('#thread-popover .tp-meta')) break;
      }
      const askText = d.getElementById('thread-popover').innerText;
      d.querySelector('#thread-popover .tp-close').click();
      await new Promise(r => setTimeout(r, 60));

      const dotBtn = d.querySelector('.wb-thread-dot[data-thread-kind="dot"]');
      if (!dotBtn) throw new Error('Missing dot node');
      dotBtn.click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (d.querySelector('#thread-popover .tp-meta')) break;
      }
      const dotText = d.getElementById('thread-popover').innerText;
      d.querySelector('#thread-popover .tp-close').click();
      return { askText, dotText };
    });
    assert.ok(askDotOk.askText.includes('等你定'), askDotOk.askText);
    assert.ok(askDotOk.dotText.length > 4, askDotOk.dotText);
    await graphLight.evalBoard((w, d) => { d.activeElement?.blur?.(); });
    await graphLight.shot('graph-1440-light-zh.png');
    assert.deepEqual(graphLight.pageErrors, [], `graphLight pageErrors: ${graphLight.pageErrors.join('\n')}`);
    await graphLight.close();

    const graph390 = await openSession(cdp, `${hostUrl}?task=${taskGraph}&theme=light`, 390, 844);
    await graph390.setLang('zh');
    await graph390.shot('graph-390-light-zh.png');
    assert.deepEqual(graph390.pageErrors, [], `graph390 pageErrors: ${graph390.pageErrors.join('\n')}`);
    await graph390.close();

    const graphDark = await openSession(cdp, `${hostUrl}?task=${taskGraph}&theme=dark`, 1440, 900);
    await graphDark.setLang('en');
    await checkThreadGeometry(graphDark.evalBoard, 'graph 1440 dark en');
    await graphDark.shot('graph-1440-dark-en.png');
    assert.deepEqual(graphDark.pageErrors, [], `graphDark pageErrors: ${graphDark.pageErrors.join('\n')}`);
    await graphDark.close();
    console.log('PASS [2/4]: graph.json fuller board (ask/dot popovers, 0 overlaps, 0 out-of-bounds, 1440/390 light/dark EN/ZH)');

    // =========================================================================
    // [3/4] Board C: `more` node folding + `dropped` with `n` (no count on label, inside list in popup)
    // =========================================================================
    const taskMore = 'thread_more';
    await hostCall(hostUrl, taskMore, 'board_draw', {
      sheet: { zones: [{ key: 'z1', title: '一' }, { key: 'z2', title: '二' }] },
      thread: [
        { key: 'q', name: '方案怎么定' },
        { key: 's1', name: '第一轮试错', after: 'q' },
        { key: 'd1', name: '早期方案一', after: 'q', state: 'dropped', why: '成本太高' },
        { key: 'd2', name: '早期方案二', after: 'q', state: 'dropped', why: '周期太长' },
        { key: 'd3', name: '早期方案三', after: 'q', state: 'dropped', why: '人手不够' },
        { key: 'd4', name: '早期方案四', after: 'q', state: 'dropped', why: '依赖外部' },
        { key: 'd5', name: '早期方案五', after: 's1', state: 'dropped', why: '转化不好' },
        { key: 'd6', name: '早期方案六', after: 's1', state: 'dropped', why: '售后太重' },
        { key: 'd7', name: '早期方案七', after: 's1', state: 'dropped', why: '渠道不认' },
        { key: 'd8', name: '嵌套父放弃', after: 's1', state: 'dropped', why: '整条线砍掉' },
        { key: 'd8a', name: '子想法甲', after: 'd8', state: 'dropped', why: '跟着一起停' },
        { key: 'd8b', name: '子想法乙', after: 'd8', state: 'dropped', why: '不再推进' },
      ],
      modules: [
        { key: 'h', kind: 'hero', title: '收敛到主方案' },
        { key: 'm1', kind: 'table', zone: 'z1', title: '表一', cols: ['项', '值'], rows: [['A', '1']] },
        { key: 'm2', kind: 'table', zone: 'z2', title: '表二', cols: ['项', '值'], rows: [['B', '2']] },
      ],
    });
    await hostCall(hostUrl, taskMore, 'board_draw', {
      thread: [
        { key: 'd9', name: '早期方案九', after: 's1', state: 'dropped', why: '预算不够' },
        { key: 'd10', name: '早期方案十', after: 's1', state: 'dropped', why: '合规不通过' },
        { key: 'cur', name: '最终保留主线', after: 's1', why: '稳妥可执行' },
      ],
    });

    const moreSess = await openSession(cdp, `${hostUrl}?task=${taskMore}&theme=light`, 1440, 900);
    await moreSess.setLang('zh');
    const moreRes = await moreSess.evalBoard(async (w, d) => {
      const moreBtn = d.querySelector('.wb-thread-node[data-thread-kind="more"]');
      if (!moreBtn) throw new Error('Expected folded more node');
      const moreLabel = moreBtn.querySelector('b')?.textContent || '';
      // Click more -> list -> click item -> detail -> back
      moreBtn.click();
      await new Promise(r => setTimeout(r, 80));
      const listItems = [...d.querySelectorAll('#thread-popover .tp-more-item')].map(el => el.innerText.trim());
      d.querySelector('#thread-popover .tp-more-item').click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (d.querySelector('#thread-popover .tp-meta')) break;
      }
      const detailText = d.getElementById('thread-popover').innerText;
      const backBtn = d.querySelector('#thread-popover .tp-back');
      backBtn.click();
      await new Promise(r => setTimeout(r, 60));
      const returnedToList = d.querySelectorAll('#thread-popover .tp-more-item').length > 0;
      d.querySelector('#thread-popover .tp-close').click();

      // Check dropped with nested children `d8` (if visible as dropped, label has NO count suffix; if folded, open from more)
      let d8LabelNoCount = true;
      let d8InsideText = '';
      const d8Node = d.querySelector('.wb-thread-node[data-thread-node="d8"]');
      if (d8Node) {
        const txt = d8Node.querySelector('b')?.textContent || '';
        d8LabelNoCount = txt === '嵌套父放弃';
        d8Node.click();
      } else {
        moreBtn.click();
        await new Promise(r => setTimeout(r, 80));
        const item = d.querySelector('#thread-popover .tp-more-item[data-more-idea-key="d8"]');
        if (item) item.click();
      }
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (d.querySelector('#thread-popover .tp-inside')) break;
      }
      d8InsideText = d.querySelector('#thread-popover .tp-inside')?.innerText || '';
      d.querySelector('#thread-popover .tp-close')?.click();
      return { moreLabel, listItems, detailText, returnedToList, d8LabelNoCount, d8InsideText };
    });
    assert.match(moreRes.moreLabel, /^更早放弃的 \d+ 条$/, `Bad more label: ${moreRes.moreLabel}`);
    assert.ok(moreRes.listItems.length >= 2, `Expected >=2 items in more list: ${JSON.stringify(moreRes.listItems)}`);
    assert.ok(moreRes.listItems[0].includes('早期方案一') && moreRes.listItems[0].includes('成本太高'), moreRes.listItems[0]);
    assert.ok(moreRes.detailText.includes('为什么放弃'), moreRes.detailText);
    assert.equal(moreRes.returnedToList, true, 'Back button should return to more list');
    assert.equal(moreRes.d8LabelNoCount, true, 'dropped node with n must NOT append count to label');
    assert.ok(moreRes.d8InsideText.includes('子想法甲') && moreRes.d8InsideText.includes('子想法乙'), `Popup should list inside dropped items: ${moreRes.d8InsideText}`);
    assert.deepEqual(moreSess.pageErrors, [], `moreSess pageErrors: ${moreSess.pageErrors.join('\n')}`);
    await moreSess.close();
    console.log('PASS [3/4]: `more` folding list/detail/back & `dropped` with nested `n` verified');

    // =========================================================================
    // [4/4] Board D: Empty `graph.nodes` (all questions `done`) -> title + "没有在走的问题" / "No open questions"
    // =========================================================================
    const taskEmpty = 'thread_empty';
    await hostCall(hostUrl, taskEmpty, 'board_draw', {
      thread: [{ key: 'q', name: '已完成问题', state: 'done' }],
      modules: [{ key: 'h', kind: 'hero', title: '收尾结论' }],
    });
    const emptySess = await openSession(cdp, `${hostUrl}?task=${taskEmpty}&theme=light`, 1440, 900);
    await emptySess.setLang('zh');
    const emptyZh = await emptySess.evalBoard((w, d) => ({
      title: d.querySelector('.wb-module.kind-thread .wb-mod-title')?.textContent?.trim(),
      empty: d.querySelector('.wb-module.kind-thread .wb-thread-empty')?.textContent?.trim(),
      stageCount: d.querySelectorAll('.wb-module.kind-thread .wb-thread-stage').length,
      legendCount: d.querySelectorAll('.wb-module.kind-thread .wb-thread-key').length,
    }));
    assert.equal(emptyZh.title, '思路线');
    assert.equal(emptyZh.empty, '没有在走的问题');
    assert.equal(emptyZh.stageCount, 0);
    assert.equal(emptyZh.legendCount, 0);

    await emptySess.setLang('en');
    const emptyEn = await emptySess.evalBoard((w, d) => ({
      title: d.querySelector('.wb-module.kind-thread .wb-mod-title')?.textContent?.trim(),
      empty: d.querySelector('.wb-module.kind-thread .wb-thread-empty')?.textContent?.trim(),
    }));
    assert.equal(emptyEn.title, 'Idea trail');
    assert.equal(emptyEn.empty, 'No open questions');
    assert.deepEqual(emptySess.pageErrors, [], `emptySess pageErrors: ${emptySess.pageErrors.join('\n')}`);
    await emptySess.close();
    console.log('PASS [4/4]: Empty thread state ("没有在走的问题" / "No open questions") verified');

    console.log(`\nALL THREAD VERIFICATION CHECKS PASSED (shots saved to ${SHOTS_DIR})`);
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
  console.error('THREAD VERIFICATION FAILED:', err);
  process.exit(1);
});
