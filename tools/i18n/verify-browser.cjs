#!/usr/bin/env node
'use strict';

// Repeatable headless browser verification for Task Whiteboard v0.21.0 bilingual UI.
// Uses Playwright's dedicated chrome-headless-shell (never regular Chrome) + simulated host
// work/agy-preview/task-host.cjs (never real user data).
// Protected by per-call CDP timeouts, socket close/error rejection, and a hard overall watchdog
// so it can never hang or leave child processes running.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const CDP_CALL_TIMEOUT_MS = 12_000;
const OVERALL_WATCHDOG_MS = 90_000;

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
  console.error(`BROWSER VERIFICATION WATCHDOG EXCEEDED (${OVERALL_WATCHDOG_MS}ms); terminating children`);
  killAllChildren();
  process.exit(124);
}, OVERALL_WATCHDOG_MS);
watchdog.unref();

process.on('SIGINT', () => { killAllChildren(); process.exit(130); });
process.on('SIGTERM', () => { killAllChildren(); process.exit(143); });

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

function startBrowser(bin, userDataDir, lang = 'en-US') {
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
    const failAll = (reason) => {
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
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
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
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error('CDP closed'));
    }
    this.pending.clear();
    try { this.ws.close(); } catch {}
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function hostCall(hostUrl, task, tool, args = {}, caller = 'model') {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 10_000);
  try {
    const res = await fetch(`${hostUrl}call`, {
      method: 'POST',
      body: JSON.stringify({ task, tool, args, caller }),
      signal: ac.signal,
    });
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function runWithBrowser(bin, hostUrl, lang, fn) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-headless-'));
  let browserProc = null;
  let cdp = null;
  try {
    const started = await startBrowser(bin, userDataDir, lang);
    browserProc = started.child;
    cdp = await CDP.connect(started.browserWs);
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Emulation.setLocaleOverride', { locale: lang }, sessionId).catch(() => {});
    const uaInfo = await cdp.send('Browser.getVersion', {}).catch(() => ({ userAgent: 'Mozilla/5.0' }));
    await cdp.send('Emulation.setUserAgentOverride', { userAgent: uaInfo.userAgent || 'Mozilla/5.0', acceptLanguage: lang }, sessionId).catch(() => {});
    const pageErrors = [];
    cdp.on('Runtime.exceptionThrown', params => {
      const desc = params?.exceptionDetails?.exception?.description || params?.exceptionDetails?.text || JSON.stringify(params);
      pageErrors.push(desc);
    });
    const evalInBoard = async (expr) => {
      const res = await cdp.send('Runtime.evaluate', {
        expression: `(async () => {
          const f = document.getElementById('f');
          const w = f ? f.contentWindow : window;
          const d = f ? f.contentDocument : document;
          return await (${expr})(w, d);
        })()`,
        awaitPromise: true,
        returnByValue: true,
      }, sessionId);
      if (res.exceptionDetails) throw new Error('Eval failed: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
      return res.result.value;
    };
    const setViewport = async (width, height) => {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 560 }, sessionId);
      await sleep(120);
    };
    const openUrl = async (url) => {
      await cdp.send('Page.navigate', { url }, sessionId);
      await sleep(750);
      for (let i = 0; i < 20; i++) {
        const ready = await evalInBoard((w, d) => Boolean(d && d.getElementById('lang-toggle-btn') && d.getElementById('sync-label')?.textContent)).catch(() => false);
        if (ready) break;
        await sleep(120);
      }
      await sleep(200);
    };
    await fn({ cdp, sessionId, evalInBoard, setViewport, openUrl, pageErrors, hostUrl });
    assert.deepEqual(pageErrors, [], `Unexpected pageerror(s): ${pageErrors.join(' | ')}`);
  } finally {
    if (cdp) cdp.close();
    if (browserProc && !browserProc.killed) {
      try { browserProc.kill('SIGTERM'); } catch {}
      await sleep(150);
      if (browserProc.exitCode === null) { try { browserProc.kill('SIGKILL'); } catch {} }
    }
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

async function main() {
  const bin = findHeadlessShell();
  console.log('Using Playwright headless shell:', path.basename(bin));
  const { child: hostProc, url: hostUrl } = await startTaskHost();
  try {
    // 1. Auto-detect (en-US / zh-CN), desktop (1440px) & narrow (390px) toggle + reload persistence + mixed EN/ZH user content unchanged
    await runWithBrowser(bin, hostUrl, 'en-US', async ({ evalInBoard, setViewport, openUrl }) => {
      const task = 'i18n-mixed';
      assert.equal((await hostCall(hostUrl, task, 'board_open')).structuredContent.ok, true);
      const mixedText = 'Release Checklist · 发布核对清单';
      assert.equal((await hostCall(hostUrl, task, 'board_write', {
        writes: [{ op: 'set', collection: 'elements', doc_id: 'e1', data: { type: 'shape', kind: 'rounded', x: 100, y: 120, w: 260, h: 90, text: mixedText } }],
      })).structuredContent.ok, true);

      await setViewport(1440, 900);
      await openUrl(`${hostUrl}?task=${task}&theme=light`);
      const init = await evalInBoard((w, d) => ({
        lang: d.documentElement.lang,
        btnText: d.getElementById('lang-toggle-btn')?.textContent?.trim(),
        whereText: d.getElementById('topbar')?.innerText?.trim(),
        elText: d.querySelector('[data-doc-id="e1"]')?.innerText?.trim(),
        overflowX: d.documentElement.scrollWidth > d.documentElement.clientWidth,
      }));
      assert.equal(init.lang, 'en');
      assert.equal(init.btnText, 'ZH');
      assert.ok(init.whereText.includes('This conversation only'), `Expected "This conversation only" in topbar: ${init.whereText}`);
      assert.equal(init.elText, mixedText, 'Mixed EN/ZH user block must stay verbatim');
      assert.equal(init.overflowX, false);

      // Click #lang-toggle-btn -> switches live to Chinese & persists across reload
      const afterZh = await evalInBoard(async (w, d) => {
        d.getElementById('lang-toggle-btn').click();
        await new Promise(r => setTimeout(r, 120));
        return {
          lang: d.documentElement.lang,
          btnText: d.getElementById('lang-toggle-btn')?.textContent?.trim(),
          saved: w.localStorage.getItem('task-whiteboard:lang'),
          elText: d.querySelector('[data-doc-id="e1"]')?.innerText?.trim(),
        };
      });
      assert.equal(afterZh.lang, 'zh-CN');
      assert.equal(afterZh.btnText, 'EN');
      assert.equal(afterZh.saved, 'zh');
      assert.equal(afterZh.elText, mixedText, 'Mixed user text must never be overwritten on toggle');

      await openUrl(`${hostUrl}?task=${task}&theme=light`);
      const reloadZh = await evalInBoard((w, d) => ({ lang: d.documentElement.lang, saved: w.localStorage.getItem('task-whiteboard:lang') }));
      assert.equal(reloadZh.lang, 'zh-CN');
      assert.equal(reloadZh.saved, 'zh');

      // Narrow 390px: toggle back to English & confirm persistence across reload
      await setViewport(390, 780);
      const narrowEn = await evalInBoard(async (w, d) => {
        d.getElementById('lang-toggle-btn').click();
        await new Promise(r => setTimeout(r, 120));
        const r = d.getElementById('lang-toggle-btn').getBoundingClientRect();
        return {
          lang: d.documentElement.lang,
          btnText: d.getElementById('lang-toggle-btn')?.textContent?.trim(),
          saved: w.localStorage.getItem('task-whiteboard:lang'),
          btnVisible: r.width > 0 && r.height > 0 && r.right <= window.innerWidth + 1,
          overflowX: d.documentElement.scrollWidth > d.documentElement.clientWidth,
        };
      });
      assert.equal(narrowEn.lang, 'en');
      assert.equal(narrowEn.btnText, 'ZH');
      assert.equal(narrowEn.saved, 'en');
      assert.equal(narrowEn.btnVisible, true);
      assert.equal(narrowEn.overflowX, false);

      await openUrl(`${hostUrl}?task=${task}&theme=light`);
      const reloadEn = await evalInBoard((w, d) => ({ lang: d.documentElement.lang, saved: w.localStorage.getItem('task-whiteboard:lang') }));
      assert.equal(reloadEn.lang, 'en');
      assert.equal(reloadEn.saved, 'en');
      console.log('PASS [1/4]: en-US auto-detect, 1440px/390px live toggle & reload persistence, mixed user data intact');
    });

    // 2. zh-CN browser locale auto-detect
    await runWithBrowser(bin, hostUrl, 'zh-CN', async ({ evalInBoard, setViewport, openUrl }) => {
      await setViewport(1440, 900);
      await openUrl(`${hostUrl}?task=i18n-zh-auto&theme=light`);
      const st = await evalInBoard((w, d) => ({ lang: d.documentElement.lang, btnText: d.getElementById('lang-toggle-btn')?.textContent?.trim() }));
      assert.equal(st.lang, 'zh-CN');
      assert.equal(st.btnText, 'EN');
      console.log('PASS [2/4]: zh-CN auto-detect defaults to Chinese');
    });

    // 3. Real examples/system-architecture.json & examples/agent-collaboration.json (flow single-line nodes, zone nav, unit spacing, zero CJK)
    await runWithBrowser(bin, hostUrl, 'en-US', async ({ evalInBoard, setViewport, openUrl }) => {
      await setViewport(1440, 900);
      const examples = [
        {
          file: 'examples/system-architecture.json',
          expectZones: ['Slowest steps', 'What to change'],
          expectSingleLineNodes: ['User asks', 'Policy check', 'Output check', 'Reply sent'],
          expectText: ['900 ms', 'Source: Illustrative data.'],
        },
        {
          file: 'examples/agent-collaboration.json',
          expectZones: ["What's done", 'Who does what'],
          expectSingleLineNodes: ['Read the board', 'Claim one item', 'Do the work', 'Hand off'],
          expectText: ['Recommended', 'Decide: who can download'],
        },
      ];

      for (const spec of examples) {
        const task = `ex-${path.basename(spec.file, '.json')}`;
        const data = JSON.parse(fs.readFileSync(path.join(ROOT, spec.file), 'utf8'));
        assert.equal((await hostCall(hostUrl, task, 'board_open')).structuredContent.ok, true, spec.file);
        const dr = await hostCall(hostUrl, task, 'board_draw', data);
        assert.equal(dr?.structuredContent?.ok, true, `${spec.file} draw: ${JSON.stringify(dr)}`);

        await openUrl(`${hostUrl}?task=${task}&theme=light`);
        await sleep(250);
        const res = await evalInBoard((w, d) => {
          const navLabels = [...d.querySelectorAll('#sheet-zone-bar .sheet-zone-btn')].map(b => b.textContent.trim());
          const flowNodeTexts = [...d.querySelectorAll('.wb-mod-flow-wrap svg text')].map(t => {
            const spans = [...t.querySelectorAll('tspan')].map(ts => ts.textContent);
            const joined = (spans.length ? spans.join(' ') : t.textContent).trim();
            return { text: joined, lines: Math.max(1, spans.length) };
          });
          const svgAll = flowNodeTexts.map(x => x.text).join('\n');
          const bodyAll = d.body.innerText + '\n' + svgAll;
          const barVals = [...d.querySelectorAll('.wb-mod-bar-val')].map(el => el.textContent.trim());
          const rec = d.querySelector('.wb-mod-opt-rec');
          return {
            navLabels,
            flowNodeTexts,
            bodyAll,
            barVals,
            recText: rec ? rec.textContent.trim() : null,
            recClipped: rec ? rec.scrollWidth > rec.clientWidth + 2 : false,
          };
        });
        assert.equal(CJK_RE.test(res.bodyAll), false, `${spec.file} leaked CJK: ${res.bodyAll.match(/[\u4e00-\u9fff]+/g)?.slice(0, 8)}`);
        for (const zt of spec.expectZones) {
          assert.ok(res.navLabels.includes(zt), `${spec.file} zone nav truncated "${zt}": got ${JSON.stringify(res.navLabels)}`);
        }
        for (const nodeTxt of spec.expectSingleLineNodes) {
          const hit = res.flowNodeTexts.find(n => n.text === nodeTxt);
          assert.ok(hit, `${spec.file} missing flow node "${nodeTxt}"`);
          assert.equal(hit.lines, 1, `${spec.file} flow node "${nodeTxt}" wrapped to ${hit.lines} lines!`);
        }
        for (const needle of spec.expectText) {
          assert.ok(res.bodyAll.includes(needle), `${spec.file} missing "${needle}"`);
        }
        if (res.recText) assert.equal(res.recClipped, false, `${spec.file} Recommended badge clipped`);
      }

      // Also verify "Where we stand" zone title & % unit (no space) vs ms unit (with space)
      const taskUnit = 'ex-where-unit';
      assert.equal((await hostCall(hostUrl, taskUnit, 'board_open')).structuredContent.ok, true);
      assert.equal((await hostCall(hostUrl, taskUnit, 'board_draw', {
        sheet: { zones: [{ key: 'z1', title: 'Where we stand' }, { key: 'z2', title: 'Next step', tone: 'case' }], arrows: true },
        modules: [
          { key: 'c1', kind: 'chart', zone: 'z1', title: 'Conversion holds at 28%', chart: 'bar', unit: '%', source: 'Telemetry Q1', items: [{ name: 'Trial', value: 28, mark: 'focus' }, { name: 'Direct', value: 14 }] },
          { key: 'c2', kind: 'chart', zone: 'z2', title: 'Latency sits at 900 ms', chart: 'bar', unit: 'ms', source: 'Edge Metrics', items: [{ name: 'Tools', value: 900, mark: 'focus' }, { name: 'Auth', value: 60 }] },
        ],
      })).structuredContent.ok, true);
      await openUrl(`${hostUrl}?task=${taskUnit}&theme=light`);
      await sleep(200);
      const unitCheck = await evalInBoard((w, d) => ({
        navLabels: [...d.querySelectorAll('#sheet-zone-bar .sheet-zone-btn')].map(b => b.textContent.trim()),
        barVals: [...d.querySelectorAll('.wb-mod-bar-val')].map(el => el.textContent.trim()),
        caseBadge: d.querySelector('.wb-sheet-zone.tone-case .wb-sheet-zone-num')?.textContent?.trim(),
        bodyText: d.body.innerText,
      }));
      assert.ok(unitCheck.navLabels.includes('Where we stand'), `Zone nav truncated "Where we stand": ${JSON.stringify(unitCheck.navLabels)}`);
      assert.ok(unitCheck.barVals.includes('28%'), `Expected "28%" without space: ${JSON.stringify(unitCheck.barVals)}`);
      assert.ok(unitCheck.barVals.includes('900 ms'), `Expected "900 ms" with space: ${JSON.stringify(unitCheck.barVals)}`);
      assert.equal(unitCheck.caseBadge, 'Ex.');
      assert.equal(CJK_RE.test(unitCheck.bodyText), false);
      console.log('PASS [3/4]: system-architecture.json & agent-collaboration.json (1-line flow nodes, full zone nav, 900 ms / 28%, 0 CJK)');
    });

    // 4. File cards (legacy 340px + default 320px in EN & ZH) + Bilingual Progress zone (EN & ZH)
    await runWithBrowser(bin, hostUrl, 'en-US', async ({ evalInBoard, setViewport, openUrl }) => {
      await setViewport(1440, 900);
      const task = 'file-and-progress';
      const op = await hostCall(hostUrl, task, 'board_open', { board: 'project' });
      assert.equal(op.structuredContent.ok, true);

      // Write legacy 340px file card, default 320px file card, and user text block containing `key: \`retry_limit\`` (Sol Blocker 1 regression)
      const userConfigProse = 'Draw using config key: `retry_limit` (default: 4).';
      const wr = await hostCall(hostUrl, task, 'board_write', {
        writes: [
          { op: 'set', collection: 'elements', doc_id: 'e1', data: { type: 'file', x: 900, y: 80, w: 340, h: 180, kind: 'markdown', path: 'docs/plan.md', title: 'plan.md', preview: 'Legacy 340px file card' } },
          { op: 'set', collection: 'elements', doc_id: 'e2', data: { type: 'file', x: 900, y: 300, w: 320, h: 180, kind: 'code', path: 'src/retry.js', title: 'retry.js', preview: 'Default 320px file card' } },
          { op: 'set', collection: 'elements', doc_id: 'e3', data: { type: 'text', x: 900, y: 520, wrap: 400, text: userConfigProse } },
        ],
      });
      assert.equal(wr.structuredContent.ok, true, JSON.stringify(wr));

      // Create bilingual progress zone using English stage alias 'build' + 'unverified'
      const curSeq = wr.structuredContent.seq;
      const pr = await hostCall(hostUrl, task, 'board_progress', {
        boardKey: op.structuredContent.boardKey,
        expectedSeq: curSeq,
        project: 'Billing',
        goal: 'Ship CSV retry fix',
        specVersion: 'v2.0',
        stage: 'build',
        conclusion: 'Retry fix ready',
        nextStep: 'Run smoke tests',
        owner: 'Codex',
        pending: 'Admins only?',
        verifiedVersion: 'unverified',
        verifiedScope: 'unverified',
        evidence: 'unverified',
      });
      assert.equal(pr?.structuredContent?.ok, true, JSON.stringify(pr));

      // Real combined event path: passed(Sign in) -> blocked(QA gate) -> failed(QA gate)
      const getRecVer = async () => (await hostCall(hostUrl, task, 'board_read', { op: 'get', collection: 'elements', doc_id: pr.structuredContent.targets.recordId })).structuredContent.docs[0].version;
      let seqNow = pr.structuredContent.seq;
      const ev1 = await hostCall(hostUrl, task, 'board_progress', {
        boardKey: op.structuredContent.boardKey, expectedSeq: seqNow, project: 'Billing',
        event: {
          requestId: 'br-ev-pass-1', itemId: 'sign-in', recordId: pr.structuredContent.targets.recordId, recordVersion: await getRecVer(),
          kind: 'passed', title: 'Sign in', nextStep: 'Run QA gate', owner: 'Codex',
          source: 'ci-run-101', checkedAt: '2026-12-29T10:10:00Z', version: 'v2.0', scope: 'auth-smoke', stage: 'verify',
        },
      });
      assert.equal(ev1?.structuredContent?.ok, true, JSON.stringify(ev1));
      seqNow = ev1.structuredContent.seq;

      const ev2 = await hostCall(hostUrl, task, 'board_progress', {
        boardKey: op.structuredContent.boardKey, expectedSeq: seqNow, project: 'Billing',
        event: {
          requestId: 'br-ev-block-1', itemId: 'qa-gate', recordId: pr.structuredContent.targets.recordId, recordVersion: await getRecVer(),
          kind: 'blocked', title: 'QA gate', nextStep: 'Fix token leak', owner: 'Codex',
          source: 'qa-report-201', checkedAt: '2026-12-29T10:15:00Z',
        },
      });
      assert.equal(ev2?.structuredContent?.ok, true, JSON.stringify(ev2));
      seqNow = ev2.structuredContent.seq;

      const ev3 = await hostCall(hostUrl, task, 'board_progress', {
        boardKey: op.structuredContent.boardKey, expectedSeq: seqNow, project: 'Billing',
        event: {
          requestId: 'br-ev-fail-1', itemId: 'qa-gate', recordId: pr.structuredContent.targets.recordId, recordVersion: await getRecVer(),
          kind: 'failed', title: 'QA gate', nextStep: 'Re-run after fix', owner: 'Codex',
          source: 'qa-report-202', checkedAt: '2026-12-29T10:20:00Z', version: 'v2.0', scope: 'full-suite', stage: 'verify',
        },
      });
      assert.equal(ev3?.structuredContent?.ok, true, JSON.stringify(ev3));

      await openUrl(`${hostUrl}?task=${task}&theme=light`);
      await sleep(250);

      const checkCardsAndProgress = async () => evalInBoard((w, d) => {
        const cards = ['e1', 'e2'].map(id => {
          const card = d.querySelector(`[data-doc-id="${id}"]`);
          const cr = card.getBoundingClientRect();
          const btns = [...card.querySelectorAll('.wb-file-btn')].map(b => {
            const br = b.getBoundingClientRect();
            return {
              action: b.dataset.fileAction,
              text: b.textContent.trim(),
              w: br.width,
              h: br.height,
              fitsInside: br.left >= cr.left - 1 && br.right <= cr.right + 1 && br.top >= cr.top - 1 && br.bottom <= cr.bottom + 1,
            };
          });
          return { id, cardW: cr.width, btns };
        });
        const progText = [...d.querySelectorAll('[data-prog-role]')].map(el => el.innerText.trim()).join('\n');
        const allCanvasText = [...d.querySelectorAll('.wb-el')].map(el => el.innerText.trim()).join('\n');
        return { lang: d.documentElement.lang, cards, progText, allCanvasText, bodyText: d.body.innerText };
      });

      const enState = await checkCardsAndProgress();
      assert.equal(enState.lang, 'en');
      for (const c of enState.cards) {
        assert.equal(c.btns.length, 4, `${c.id} should have 4 buttons`);
        for (const b of c.btns) {
          assert.ok(b.w > 10 && b.h > 10, `${c.id} EN button ${b.action} must have visible size`);
          assert.equal(b.fitsInside, true, `${c.id} EN button "${b.text}" overflowed card (cardW=${c.cardW})`);
        }
      }
      assert.ok(enState.progText.includes('Billing · Current progress'), `EN progress container title: ${enState.progText}`);
      assert.ok(enState.progText.includes('QA gate: Failed (agent report) (blocker open)'), `EN failed+blocker missing: ${enState.progText}`);
      assert.ok(enState.progText.includes('Sign in: Passed (agent report)'), `EN passed item missing: ${enState.progText}`);
      assert.ok(enState.allCanvasText.includes('Delivery path'), `EN Delivery path missing: ${enState.allCanvasText}`);
      assert.ok(enState.progText.includes('Ship CSV retry fix') && enState.progText.includes('Admins only?'), 'User progress text must stay intact');
      assert.doesNotMatch(enState.bodyText, /未Passed/);
      assert.equal(CJK_RE.test(enState.bodyText), false, `EN file+progress leaked CJK: ${enState.bodyText.match(/[\u4e00-\u9fff]+/g)?.slice(0, 8)}`);

      // Verify Share dialog #share-text in EN mode: English header, exact failed/passed/Delivery path, user `key: \`retry_limit\`` intact, zero CJK, Copy button present & works
      const shareEn = await evalInBoard(async (w, d) => {
        let copied = null;
        let stubbed = false;
        try {
          Object.defineProperty(w.navigator, 'clipboard', {
            configurable: true,
            value: { writeText: async txt => { copied = txt; }, write: async () => {} },
          });
          stubbed = true;
        } catch {}
        const origExec = d.execCommand?.bind(d);
        d.execCommand = function(cmd, ...rest) {
          if (cmd === 'copy' && d.activeElement?.tagName === 'TEXTAREA') {
            copied = d.activeElement.value;
            return true;
          }
          return origExec ? origExec(cmd, ...rest) : false;
        };
        try {
          const openBtn = d.getElementById('share-open-btn');
          if (!openBtn) throw new Error('Missing #share-open-btn');
          openBtn.click();
          let text = '';
          let copyBtn = null;
          let imgReady = false;
          for (let i = 0; i < 50; i++) {
            await new Promise(r => setTimeout(r, 120));
            text = d.getElementById('share-text')?.textContent || '';
            copyBtn = d.getElementById('share-copy-text');
            const img = d.getElementById('share-img');
            imgReady = !!(img && !img.hidden && img.naturalWidth > 0);
            if (text.length > 40 && copyBtn && !copyBtn.disabled && imgReady) break;
          }
          const hasCopyBtn = !!copyBtn;
          const copyEnabled = !!(copyBtn && !copyBtn.disabled);
          if (copyEnabled) copyBtn.click();
          let copyStatus = '';
          for (let i = 0; i < 25; i++) {
            await new Promise(r => setTimeout(r, 80));
            copyStatus = d.getElementById('share-status')?.textContent || '';
            if (copied !== null && copyStatus) break;
          }
          const closeBtn = d.getElementById('share-close-btn');
          if (!closeBtn) throw new Error('Missing #share-close-btn');
          closeBtn.click();
          return { text, copied, stubbed, hasCopyBtn, copyEnabled, imgReady, copyStatus };
        } finally {
          if (origExec) d.execCommand = origExec;
        }
      });
      assert.equal(shareEn.hasCopyBtn, true, 'EN Share missing #share-copy-text button');
      assert.equal(shareEn.copyEnabled, true, 'EN Share #share-copy-text button stayed disabled');
      assert.equal(shareEn.imgReady, true, 'EN Share #share-img did not become visible');
      assert.match(shareEn.text, /^# Task Whiteboard$/m, `EN Share header should be English:\n${shareEn.text}`);
      assert.match(shareEn.text, /From Task Whiteboard \(/, `EN Share source line should be English:\n${shareEn.text}`);
      assert.ok(shareEn.text.includes('QA gate: Failed (agent report) (blocker open)'), `EN Share failed+blocker:\n${shareEn.text}`);
      assert.ok(shareEn.text.includes('Sign in: Passed (agent report)'), `EN Share passed:\n${shareEn.text}`);
      assert.ok(shareEn.text.includes('Delivery path'), `EN Share Delivery path:\n${shareEn.text}`);
      assert.ok(shareEn.text.includes(userConfigProse), `EN Share corrupted user key prose:\n${shareEn.text}`);
      assert.equal(shareEn.copied, shareEn.text, 'Copied share text must be captured and equal preview');
      assert.doesNotMatch(shareEn.text, /未Passed|board_read/);
      assert.equal(CJK_RE.test(shareEn.text), false, `EN Share leaked CJK:\n${shareEn.text}`);

      // Verify PNG Export renders cleanly and intercepts Canvas 2D fillText to confirm zero "交付路线" / "未Passed"
      const exportTexts = await evalInBoard(async (w, d) => {
        const seen = [];
        const origFill = w.CanvasRenderingContext2D.prototype.fillText;
        w.CanvasRenderingContext2D.prototype.fillText = function(txt, ...rest) {
          seen.push(String(txt));
          return origFill.call(this, txt, ...rest);
        };
        try {
          d.getElementById('zoom-btn').click();
          await new Promise(r => setTimeout(r, 80));
          d.querySelector('[data-zoom-action="export-board-png"]').click();
          for (let i = 0; i < 35; i++) {
            await new Promise(r => setTimeout(r, 150));
            const img = d.getElementById('export-png-img');
            if (img && !img.hidden && img.naturalWidth > 0) break;
          }
          const closeBtn = d.getElementById('export-png-close-btn');
          if (!closeBtn) throw new Error('Missing #export-png-close-btn');
          closeBtn.click();
          return seen;
        } finally {
          w.CanvasRenderingContext2D.prototype.fillText = origFill;
        }
      });
      const joinedExport = exportTexts.join(' ');
      assert.ok(joinedExport.includes('Delivery path'), `PNG export should render "Delivery path", got: ${joinedExport.slice(0, 300)}`);
      assert.equal(joinedExport.includes('交付路线'), false, `PNG export leaked "交付路线": ${joinedExport.slice(0, 300)}`);
      assert.equal(joinedExport.includes('未Passed'), false, `PNG export leaked "未Passed": ${joinedExport.slice(0, 300)}`);

      // Switch to ZH: verify file cards + Billing progress UI + REOPEN Share dialog -> must render Chinese system labels (Blocker 2) + intact user text + simulated Send
      await evalInBoard(async (w, d) => { d.getElementById('lang-toggle-btn').click(); await new Promise(r => setTimeout(r, 150)); });
      const zhState = await checkCardsAndProgress();
      assert.equal(zhState.lang, 'zh-CN');
      for (const c of zhState.cards) {
        for (const b of c.btns) {
          assert.equal(b.fitsInside, true, `${c.id} ZH button "${b.text}" overflowed card`);
        }
      }
      assert.ok(zhState.progText.includes('Billing · 当前进度') && zhState.progText.includes('QA gate：未通过（Agent 报告）（阻塞未解除）'), `ZH progress labels missing: ${zhState.progText}`);
      assert.ok(zhState.allCanvasText.includes('交付路线'), `ZH track heading missing: ${zhState.allCanvasText}`);

      const beforeInboxLen = (await fetch(`${hostUrl}inbox`).then(r => r.json())).length;
      const shareZh = await evalInBoard(async (w, d) => {
        const openBtn = d.getElementById('share-open-btn');
        if (!openBtn) throw new Error('Missing #share-open-btn');
        openBtn.click();
        let text = '';
        let targetBtn = null;
        let imgReady = false;
        for (let i = 0; i < 60; i++) {
          await new Promise(r => setTimeout(r, 120));
          text = d.getElementById('share-text')?.textContent || '';
          targetBtn = [...d.querySelectorAll('#share-list .share-target')].find(el => !el.disabled) || null;
          const img = d.getElementById('share-img');
          imgReady = !!(img && !img.hidden && img.naturalWidth > 0);
          if (text.length > 40 && targetBtn && imgReady) break;
        }
        const hasTargetBtn = !!targetBtn;
        const noteEl = d.getElementById('share-note');
        const sendBtn = d.getElementById('share-send');
        const closeBtn = d.getElementById('share-close-btn');
        if (!hasTargetBtn) throw new Error('Missing available simulated recipient .share-target');
        if (!noteEl) throw new Error('Missing #share-note');
        if (!sendBtn) throw new Error('Missing #share-send');
        if (!closeBtn) throw new Error('Missing #share-close-btn');
        // Select first available simulated recipient, type an English note, and wait until #share-send is enabled
        targetBtn.click();
        noteEl.value = 'Please review Billing status';
        noteEl.dispatchEvent(new Event('input'));
        for (let i = 0; i < 40; i++) {
          if (!sendBtn.disabled) break;
          await new Promise(r => setTimeout(r, 100));
        }
        const canSend = !sendBtn.disabled;
        if (canSend) sendBtn.click();
        let status = '';
        for (let i = 0; i < 40; i++) {
          await new Promise(r => setTimeout(r, 120));
          status = d.getElementById('share-status')?.textContent || '';
          if (status.includes('已发给') || status.includes('已在')) break;
        }
        closeBtn.click();
        return { text, imgReady, canSend, status };
      });
      assert.equal(shareZh.imgReady, true, 'ZH Share #share-img did not become visible before send');
      assert.equal(shareZh.canSend, true, 'ZH #share-send button should be enabled after picking target');
      assert.ok(shareZh.status.includes('已发给') || shareZh.status.includes('已在'), `ZH share status should confirm sent: ${shareZh.status}`);
      assert.match(shareZh.text, /^# 任务白板$/m, `ZH Share on Billing must use Chinese heading:\n${shareZh.text}`);
      assert.match(shareZh.text, /来自任务白板「/, `ZH Share on Billing must use Chinese source line:\n${shareZh.text}`);
      assert.ok(shareZh.text.includes('QA gate：未通过（Agent 报告）（阻塞未解除）'), `ZH Share failed+blocker:\n${shareZh.text}`);
      assert.ok(shareZh.text.includes('Sign in：通过（Agent 报告）'), `ZH Share passed:\n${shareZh.text}`);
      assert.ok(shareZh.text.includes('交付路线'), `ZH Share track heading:\n${shareZh.text}`);
      assert.ok(shareZh.text.includes(userConfigProse), `ZH Share corrupted user key prose:\n${shareZh.text}`);
      assert.doesNotMatch(shareZh.text, /Current progress|Failed \(agent report\)|Passed \(agent report\)|Delivery path|board_read/);

      // Poll simulated host /inbox until target count arrives, then verify sent payload kept user prose intact & honored ZH UI lang
      let inbox = [];
      for (let i = 0; i < 40; i++) {
        inbox = await fetch(`${hostUrl}inbox`).then(r => r.json());
        if (inbox.length >= beforeInboxLen + 1) break;
        await sleep(100);
      }
      assert.ok(inbox.length >= beforeInboxLen + 1, `Expected simulated share send in /inbox (got ${inbox.length}, expected >= ${beforeInboxLen + 1})`);
      const lastSent = inbox[inbox.length - 1];
      assert.match(lastSent.text, /附：任务白板/, `ZH Send wrapper should be Chinese: ${lastSent.text}`);
      assert.ok(lastSent.context.includes(userConfigProse), `Sent inbox context corrupted user key prose:\n${lastSent.context}`);
      assert.ok(lastSent.context.includes('QA gate：未通过（Agent 报告）（阻塞未解除）'), `Sent inbox context missing ZH status:\n${lastSent.context}`);
      assert.equal(lastSent.attachments?.[0]?.name, '白板.png', `ZH Send PNG attachment name should be 白板.png`);
      console.log('PASS [4/4]: 340px & 320px file cards + Billing EN/ZH Share (preview/copy/send) + user key prose preservation + PNG export verified');
    });

    console.log('\nALL BROWSER I18N CHECKS PASSED');
  } finally {
    clearTimeout(watchdog);
    if (hostProc && !hostProc.killed) {
      try { hostProc.kill('SIGTERM'); } catch {}
      await sleep(150);
      if (hostProc.exitCode === null) { try { hostProc.kill('SIGKILL'); } catch {} }
    }
    killAllChildren();
  }
}

main().catch(err => {
  clearTimeout(watchdog);
  killAllChildren();
  console.error('BROWSER VERIFICATION FAILED:', err);
  process.exit(1);
});
