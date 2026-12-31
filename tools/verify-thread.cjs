#!/usr/bin/env node
'use strict';

// End-to-end headless browser verification for Idea Trail (0.23.0 v2 + 0.22 legacy fallback) & History Preview.
// Uses Playwright's dedicated chrome-headless-shell + simulated host work/agy-preview/task-host.cjs.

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

async function hostPlant(hostUrl, id, data) {
  const res = await fetch(`${hostUrl}plant`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id, data }),
  });
  const body = await res.json();
  if (!body?.ok) throw new Error(`hostPlant failed: ${JSON.stringify(body)}`);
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

async function checkLegacyThreadGeometry(evalBoard, label) {
  const geom = await evalBoard((w, d) => {
    const mod = d.querySelector('.wb-module.kind-thread:not(.is-v2)');
    if (!mod) return { missing: true };
    const mr = mod.getBoundingClientRect();
    const nodes = [...mod.querySelectorAll('.wb-thread-node')].map(el => {
      const r = el.getBoundingClientRect();
      return {
        id: el.dataset.threadNode,
        kind: el.dataset.threadKind,
        text: el.innerText.replace(/\n/g, ' | '),
        left: r.left, top: r.top, right: r.right, bottom: r.bottom,
      };
    });
    const outOfBounds = nodes.filter(n => n.left < mr.left - 2 || n.right > mr.right + 2 || n.top < mr.top - 2 || n.bottom > mr.bottom + 2);
    const overlaps = [];
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i], b = nodes[j];
        const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (ox > 2 && oy > 2) overlaps.push([a.id, b.id]);
      }
    }
    return { missing: false, nodeCount: nodes.length, outOfBounds, overlaps };
  });
  assert.equal(geom.missing, false, `${label}: missing legacy .wb-module.kind-thread`);
  assert.ok(geom.nodeCount > 0, `${label}: expected legacy thread nodes`);
  assert.deepEqual(geom.outOfBounds, [], `${label}: out of bounds: ${JSON.stringify(geom.outOfBounds)}`);
  assert.deepEqual(geom.overlaps, [], `${label}: overlaps: ${JSON.stringify(geom.overlaps)}`);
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
    // [1/5] Board A: thread-demo.cjs (0.23.0 v2 tail + bottom line + old-version flip)
    // =========================================================================
    const taskDemo = 'thread_demo';
    for (const callArgs of DEMO_CALLS) {
      await hostCall(hostUrl, taskDemo, 'board_draw', callArgs);
    }

    const demoLight = await openSession(cdp, `${hostUrl}?task=${taskDemo}&theme=light`, 1440, 900);
    await demoLight.setLang('zh');

    // Zone bar does NOT include v2 thread; bottom line renders height 56
    const v2Summary = await demoLight.evalBoard((w, d) => ({
      zones: [...d.querySelectorAll('#sheet-zone-bar .sheet-zone-btn')].map(b => b.textContent.trim()),
      v2LineH: d.querySelector('.wb-module.kind-thread.is-v2')?.offsetHeight || 0,
      v2Text: d.querySelector('.wb-thread-v2-btn')?.textContent?.trim() || '',
      tailIdeas: [...d.querySelectorAll('.wb-mod-tail-seg')].map(s => s.dataset.tailIdea),
    }));
    assert.ok(!v2Summary.zones.includes('思路线'), `v2 thread should not appear in zone bar: ${JSON.stringify(v2Summary.zones)}`);
    assert.equal(v2Summary.v2LineH, 56);
    assert.ok(v2Summary.v2Text.includes('点开看'), v2Summary.v2Text);
    assert.ok(v2Summary.tailIdeas.includes('box'), `Expected box attached as newest gray tail: ${JSON.stringify(v2Summary.tailIdeas)}`);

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

    // Click gray tail `box` (no refs) -> verify empty ref message + Escape close + focus return
    const boxPop = await demoLight.evalBoard(async (w, d) => {
      const seg = d.querySelector('.wb-mod-tail-seg[data-tail-idea="box"]');
      if (!seg) throw new Error('Missing box tail seg');
      seg.click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (!d.getElementById('thread-popover').hidden && d.querySelector('#thread-popover .tp-ref-empty')) break;
      }
      const pop = d.getElementById('thread-popover');
      const text = pop.innerText;
      w.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 60));
      return { text, closed: pop.hidden, focused: d.activeElement?.dataset?.tailIdea || null };
    });
    assert.ok(boxPop.text.includes('当时没有留下内容'), boxPop.text);
    assert.equal(boxPop.closed, true);
    assert.equal(boxPop.focused, 'box');

    // Click `更早还有` -> pick `cheap` -> verify scaled old module refs + Back + × close
    const droppedPop = await demoLight.evalBoard(async (w, d) => {
      const moreBtn = d.querySelector('.wb-mod-tail-more');
      if (!moreBtn) throw new Error('Missing tail more button');
      moreBtn.click();
      await new Promise(r => setTimeout(r, 80));
      const cheapItem = d.querySelector('#thread-popover .tp-more-item[data-more-idea-key="cheap"]');
      if (!cheapItem) throw new Error('Missing cheap in more list');
      cheapItem.click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (!d.getElementById('thread-popover').hidden && d.querySelector('#thread-popover .tp-ref-viewport')) break;
      }
      const pop = d.getElementById('thread-popover');
      const text = pop.innerText;
      const refCount = pop.querySelectorAll('.tp-ref-viewport').length;
      d.querySelector('#thread-popover .tp-close').click();
      await new Promise(r => setTimeout(r, 60));
      return { text, refCount, closed: pop.hidden };
    });
    assert.ok(droppedPop.text.includes('学生价奶茶') && droppedPop.text.includes('隔壁降到八块，拼不过'), droppedPop.text);
    assert.ok(droppedPop.refCount >= 1, 'Expected scaled old module ref for cheap');
    assert.equal(droppedPop.closed, true);

    // Open all-ideas list via bottom line -> `night` (live jump)
    const allChecks = await demoLight.evalBoard(async (w, d) => {
      d.querySelector('.wb-thread-v2-btn').click();
      await new Promise(r => setTimeout(r, 80));
      d.querySelector('#thread-popover .tp-all-item[data-all-idea-key="night"]').click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (d.querySelector('#thread-popover .tp-live-btn')) break;
      }
      const liveBtn = d.querySelector('#thread-popover .tp-live-btn');
      const targetKey = liveBtn?.dataset?.liveKey || null;
      liveBtn?.click();
      await new Promise(r => setTimeout(r, 120));
      const selModKey = d.querySelector('.wb-module.selected')?.dataset?.modKey || null;
      return { targetKey, selModKey, popClosed: d.getElementById('thread-popover').hidden };
    });
    assert.equal(allChecks.popClosed, true);
    assert.equal(allChecks.selModKey, allChecks.targetKey);

    // Flip old versions on `ask` (3 versions + exits by next / Escape / drag / agent edit)
    const historyCheck = await demoLight.evalBoard(async (w, d) => {
      d.querySelector('#sheet-zone-bar [data-sheet-stop="all"]')?.click();
      await new Promise(r => setTimeout(r, 380));
      const modAsk = d.querySelector('.wb-module[data-mod-key="ask"]');
      const ra = modAsk.getBoundingClientRect();
      modAsk.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 12, clientX: ra.left + 20, clientY: ra.top + 20 }));
      w.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 12, clientX: ra.left + 20, clientY: ra.top + 20 }));
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (d.querySelector('#a-float-bar [data-bar-ctrl="module-history"]')) break;
      }
      const initialLabel = d.querySelector('#a-float-bar [data-history-label]')?.textContent || '';
      d.querySelector('#a-float-bar [data-history-action="prev"]').click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (d.querySelector('.wb-module[data-mod-key="ask"]')?.classList.contains('is-old')) break;
      }
      const v2Title = d.querySelector('.wb-module[data-mod-key="ask"] .wb-mod-title')?.textContent || '';
      d.querySelector('#a-float-bar [data-history-action="prev"]').click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        const t = d.querySelector('.wb-module[data-mod-key="ask"] .wb-mod-title')?.textContent || '';
        if (t && t !== v2Title) break;
      }
      const v1Title = d.querySelector('.wb-module[data-mod-key="ask"] .wb-mod-title')?.textContent || '';
      return { initialLabel, v2Title, v1Title };
    });
    assert.match(historyCheck.initialLabel, /第 3 版/);
    assert.equal(historyCheck.v2Title, '包装写提神还是写不熬夜');
    assert.equal(historyCheck.v1Title, '先在哪几所学校试');

    // Agent edit exits old-version preview immediately
    await hostCall(hostUrl, taskDemo, 'board_draw', {
      modules: [{ key: 'ask', kind: 'decide', same: true, title: '第一周备多少杯（更新）', options: [{ name: '每天一百杯', recommend: true }, { name: '每天一百五十杯' }] }],
    });
    const afterAgentEdit = await demoLight.evalBoard(async (w, d) => {
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 100));
        const mod = d.querySelector('.wb-module[data-mod-key="ask"]');
        const title = mod?.querySelector('.wb-mod-title')?.textContent || '';
        if (mod && !mod.classList.contains('is-old') && title.includes('更新')) return { isOld: false, title };
      }
      const mod = d.querySelector('.wb-module[data-mod-key="ask"]');
      return { isOld: mod?.classList.contains('is-old'), title: mod?.querySelector('.wb-mod-title')?.textContent || '' };
    });
    assert.equal(afterAgentEdit.isOld, false);
    assert.equal(afterAgentEdit.title, '第一周备多少杯（更新）');

    // EN mode + PNG export + Share
    await demoLight.setLang('en');
    const enExport = await demoLight.evalBoard(async (w, d) => {
      const v2En = d.querySelector('.wb-thread-v2-btn')?.textContent?.trim() || '';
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
      let shareImgOk = false;
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 120));
        const simg = d.getElementById('share-img');
        if (simg && !simg.hidden && simg.naturalWidth > 0) { shareImgOk = true; break; }
      }
      d.getElementById('share-close-btn').click();
      return { v2En, pngOk, shareImgOk };
    });
    assert.ok(enExport.v2En.includes('View all'), enExport.v2En);
    assert.equal(enExport.pngOk, true);
    assert.equal(enExport.shareImgOk, true);
    assert.deepEqual(demoLight.pageErrors, [], `demoLight pageErrors: ${demoLight.pageErrors.join('\n')}`);
    await demoLight.close();
    console.log('PASS [1/5]: demo.cjs v2 (tail, bottom line, search, refs, live jump, old-version flip, EN, PNG/Share)');

    // =========================================================================
    // [2/5] Board B: graph.json fuller board -> grouped all-ideas popover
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

    const graphSess = await openSession(cdp, `${hostUrl}?task=${taskGraph}&theme=light`, 1440, 900);
    await graphSess.setLang('zh');
    const graphCheck = await graphSess.evalBoard(async (w, d) => {
      d.querySelector('.wb-thread-v2-btn').click();
      await new Promise(r => setTimeout(r, 80));
      const count = d.querySelectorAll('#thread-popover .tp-all-item').length;
      const askItem = d.querySelector('#thread-popover .tp-all-item[data-all-idea-key="m3"]');
      askItem.click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (d.querySelector('#thread-popover .tp-meta')) break;
      }
      const askText = d.getElementById('thread-popover').innerText;
      d.querySelector('#thread-popover .tp-close').click();
      return { count, askText };
    });
    assert.equal(graphCheck.count, GRAPH_FIXTURE.ideas.filter(it => it.after !== undefined).length);
    assert.ok(graphCheck.askText.includes('等你定'), graphCheck.askText);
    assert.deepEqual(graphSess.pageErrors, [], `graphSess pageErrors: ${graphSess.pageErrors.join('\n')}`);
    await graphSess.close();
    console.log('PASS [2/5]: graph.json fuller board v2');

    // =========================================================================
    // [3/5] Board C: nested dropped ideas (`d8` with `inside` list in detail)
    // =========================================================================
    const taskMore = 'thread_more';
    await hostCall(hostUrl, taskMore, 'board_draw', {
      sheet: { zones: [{ key: 'z1', title: '一' }, { key: 'z2', title: '二' }] },
      thread: [
        { key: 'q', name: '方案怎么定' },
        { key: 's1', name: '第一轮试错', after: 'q' },
        { key: 'd1', name: '早期方案一', after: 'q', state: 'dropped', why: '成本太高' },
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
    const moreSess = await openSession(cdp, `${hostUrl}?task=${taskMore}&theme=light`, 1440, 900);
    await moreSess.setLang('zh');
    const nestedCheck = await moreSess.evalBoard(async (w, d) => {
      d.querySelector('.wb-thread-v2-btn').click();
      await new Promise(r => setTimeout(r, 80));
      d.querySelector('#thread-popover .tp-all-item[data-all-idea-key="d8"]').click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (d.querySelector('#thread-popover .tp-inside')) break;
      }
      const insideTxt = d.querySelector('#thread-popover .tp-inside')?.innerText || '';
      d.querySelector('#thread-popover .tp-back').click();
      await new Promise(r => setTimeout(r, 60));
      const backOk = d.querySelectorAll('#thread-popover .tp-all-item').length >= 5;
      d.querySelector('#thread-popover .tp-close').click();
      return { insideTxt, backOk };
    });
    assert.ok(nestedCheck.insideTxt.includes('子想法甲') && nestedCheck.insideTxt.includes('子想法乙'), nestedCheck.insideTxt);
    assert.equal(nestedCheck.backOk, true);
    assert.deepEqual(moreSess.pageErrors, [], `moreSess pageErrors: ${moreSess.pageErrors.join('\n')}`);
    await moreSess.close();
    console.log('PASS [3/5]: nested dropped ideas & Back navigation');

    // =========================================================================
    // [4/5] Board D: settled question keeps ideas accessible via bottom line
    // =========================================================================
    const taskSettled = 'thread_settled';
    await hostCall(hostUrl, taskSettled, 'board_draw', {
      thread: [
        { key: 'q', name: '买两杯送什么', state: 'done' },
        { key: 'mat', name: '送杯垫', after: 'q', why: '印店名，能带走' },
        { key: 'bag', name: '送茶包', after: 'q', state: 'dropped', why: '成本高一倍' },
      ],
      modules: [{ key: 'h', kind: 'hero', title: '收尾结论' }],
    });
    const settledSess = await openSession(cdp, `${hostUrl}?task=${taskSettled}&theme=light`, 1440, 900);
    await settledSess.setLang('zh');
    const settledZh = await settledSess.evalBoard((w, d) => d.querySelector('.wb-thread-v2-btn')?.textContent?.trim() || '');
    assert.equal(settledZh, '另外放弃过 1 条想法，图上没有对应的模块 · 点开看');
    await settledSess.setLang('en');
    const settledEn = await settledSess.evalBoard((w, d) => d.querySelector('.wb-thread-v2-btn')?.textContent?.trim() || '');
    assert.equal(settledEn, '1 other dropped idea not attached to any block · View all');
    assert.deepEqual(settledSess.pageErrors, [], `settledSess pageErrors: ${settledSess.pageErrors.join('\n')}`);
    await settledSess.close();
    console.log('PASS [4/5]: settled question bottom line (ZH & EN)');

    // =========================================================================
    // [5/5] Board E: Legacy 0.22 data (`graph.v !== 2`, planted via host.plant)
    //       Must render identically to 0.22 Idea Trail card + zone bar + clickable nodes!
    // =========================================================================
    const taskLegacy = 'thread_legacy_022';
    await hostCall(hostUrl, taskLegacy, 'board_draw', {
      sheet: { zones: [{ key: 'z1', title: '方案' }] },
      thread: [
        { key: 'q', name: '旧版思路问题' },
        { key: 'a', name: '旧版保留方案', after: 'q', covers: ['m1'], why: '一直保留' },
        { key: 'b', name: '旧版放弃方案', after: 'q', state: 'dropped', why: '当时没选' },
      ],
      modules: [
        { key: 'h', kind: 'hero', title: '旧版 0.22 兼容测试' },
        { key: 'm1', kind: 'table', zone: 'z1', title: '方案表', cols: ['项', '值'], rows: [['一', '二']] },
      ],
    });
    const readLegacy = await hostCall(hostUrl, taskLegacy, 'board_read', { op: 'list', peek: true });
    const legacyThreadEl = (readLegacy.docs || []).find(e => e.data?.type === 'module' && e.data?.kind === 'thread');
    assert.ok(legacyThreadEl, 'Missing __thread element to plant');
    const nowTs = Date.now();
    const legacyData = {
      ...legacyThreadEl.data,
      h: 460,
      content: {
        title: '思路线',
        ideas: legacyThreadEl.data.content.ideas,
        wide: legacyThreadEl.data.content.wide,
        fit: { px: 48 },
        graph: {
          w: 1400,
          h: 320,
          now: 1120,
          nodes: [
            { id: 'q', kind: 'root', x: 80, y: 120, text: '旧版思路问题', at: nowTs - 7200_000 },
            { id: 'a', kind: 'now', x: 1120, y: 120, text: '旧版保留方案', why: '一直保留', at: nowTs - 3600_000 },
            { id: 'b', kind: 'dropped', x: 520, y: 240, text: '旧版放弃方案', why: '当时没选', at: nowTs - 5400_000 },
          ],
          lines: [
            { from: [80, 120], to: [1120, 120], off: false },
            { from: [80, 120], to: [520, 240], off: true },
          ],
        },
      },
    };
    await hostPlant(hostUrl, legacyThreadEl.doc_id, legacyData);

    const legSess = await openSession(cdp, `${hostUrl}?task=${taskLegacy}&theme=light`, 1440, 900);
    await legSess.setLang('zh');
    await checkLegacyThreadGeometry(legSess.evalBoard, 'legacy 0.22 ZH');
    const legCheck = await legSess.evalBoard(async (w, d) => {
      const zonesZh = [...d.querySelectorAll('#sheet-zone-bar .sheet-zone-btn')].map(b => b.textContent.trim());
      const titleZh = d.querySelector('.wb-module.kind-thread .wb-mod-title')?.textContent?.trim();
      const hasStage = Boolean(d.querySelector('.wb-module.kind-thread .wb-thread-stage'));
      const isV2 = Boolean(d.querySelector('.wb-module.kind-thread.is-v2'));
      // Click dropped node in legacy graph
      d.querySelector('.wb-thread-node[data-thread-node="b"]').click();
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 80));
        if (!d.getElementById('thread-popover').hidden && d.querySelector('#thread-popover .tp-why')) break;
      }
      const popText = d.getElementById('thread-popover').innerText;
      d.querySelector('#thread-popover .tp-close').click();
      return { zonesZh, titleZh, hasStage, isV2, popText };
    });
    assert.equal(legCheck.isV2, false, 'Legacy 0.22 thread must NOT have .is-v2 class');
    assert.equal(legCheck.hasStage, true, 'Legacy 0.22 thread must render classic stage');
    assert.equal(legCheck.titleZh, '思路线');
    assert.ok(legCheck.zonesZh.includes('思路线'), `Legacy 0.22 thread must remain in zone bar: ${JSON.stringify(legCheck.zonesZh)}`);
    assert.ok(legCheck.popText.includes('旧版放弃方案') && legCheck.popText.includes('当时没选'), legCheck.popText);

    await legSess.setLang('en');
    const legEnTitle = await legSess.evalBoard((w, d) => d.querySelector('.wb-module.kind-thread .wb-mod-title')?.textContent?.trim());
    assert.equal(legEnTitle, 'Idea trail');
    assert.deepEqual(legSess.pageErrors, [], `legSess pageErrors: ${legSess.pageErrors.join('\n')}`);
    await legSess.close();
    console.log('PASS [5/5]: Legacy 0.22 thread (graph.v !== 2 via host.plant) renders classic Idea Trail + zone bar + popover');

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
