'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');
const { createBoardBackend } = require('../main.js');
const { createFakeHost } = require('../../work/agy-preview/fake-host.cjs');

const ROOT = path.resolve(__dirname, '../..');
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

function makeBackendEnv(t) {
  const host = createFakeHost();
  const inbox = [];
  host.tasks = { capabilities: () => ({ messageContext: true, autoTitle: true, messageAttachments: { kinds: ['image', 'file'] } }) };
  host.targets = {
    list: async () => ({ targets: [{ kind: 'task', id: 'review', label: 'Design Review', detail: '/tmp/proj' }] }),
    resolve: async () => ({ kind: 'task', id: 'review', label: 'Design Review' }),
    send: async input => { inbox.push(input); return { taskId: 'review', accepted: true, delivery: 'queue' }; },
  };
  const backend = createBoardBackend(host, { taskBoards: true });
  t.after(() => host.close());
  const ctx = (sid = 'sess-en') => ({
    session_id: sid,
    workdir: host.workdir,
    workdir_is_local: true,
    workdir_is_read_only: false,
  });
  const call = (tool, args = {}, sid = 'sess-en') => backend.handle({
    tool,
    callId: `c-${Math.random().toString(36).slice(2, 8)}`,
    args: { ...args, session_context: ctx(sid) },
  });
  return { host, backend, call, inbox };
}

test('i18n audit: strict programmatic omission, version 0.22.0 sync, and leak check pass', () => {
  const res = spawnSync(process.execPath, [path.join(ROOT, 'tools/i18n/audit.cjs'), '--strict'], { encoding: 'utf8' });
  assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /Audit PASSED \(0\.22\.0/);
});

test('i18n locales & bridge bundle: English title/metadata, zero CJK in en.json, page.js synced with page.src.mjs', () => {
  const ghost = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin/ghost.json'), 'utf8'));
  const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin/locales/en.json'), 'utf8'));
  const zh = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin/locales/zh-CN.json'), 'utf8'));
  assert.equal(ghost.version, '0.22.0');
  assert.equal(ghost.name, 'Task Whiteboard');
  assert.equal(en.name, 'Task Whiteboard');
  assert.equal(zh.name, '任务白板');
  assert.equal(CJK_RE.test(JSON.stringify(en)), false, 'en.json must not contain CJK');
  assert.equal(/Chinese only/i.test(JSON.stringify(en)), false);

  const pageJs = fs.readFileSync(path.join(ROOT, 'bridge/daily/app/page.js'), 'utf8');
  assert.ok(pageJs.includes('task-whiteboard:lang'), 'page.js should persist language via task-whiteboard:lang');
  assert.ok(pageJs.includes('langToggle:"ZH"') || pageJs.includes('langToggle: "ZH"') || pageJs.includes("langToggle: 'ZH'"), 'page.js EN gate button uses ZH (no CJK)');
  assert.equal(pageJs.includes('</script'), false);
});

test('i18n frontend logic: auto-detect locale, toggle EN<->ZH without CJK in EN mode, persist across reload, format system labels', () => {
  const html = fs.readFileSync(path.join(ROOT, 'plugin/ui/board.html'), 'utf8');
  const dictStart = html.indexOf('/* i18n-dict:start */');
  const dictEnd = html.indexOf('/* i18n-dict:end */');
  assert.ok(dictStart > 0 && dictEnd > dictStart, 'i18n-dict block must exist in board.html');
  const dictCode = html.slice(dictStart, dictEnd + '/* i18n-dict:end */'.length);
  const zoneFnMatch = /function getSheetZoneNumberLabels\(content\) \{[\s\S]*?\n  \}/.exec(html);
  assert.ok(zoneFnMatch, 'getSheetZoneNumberLabels must exist in board.html');

  function bootEnv({ browserLang = 'en-US', search = '', savedLang = null } = {}) {
    const store = new Map();
    if (savedLang) store.set('task-whiteboard:lang', savedLang);
    const events = [];
    const langBtn = { textContent: 'ZH', title: '', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
    const docEl = { lang: 'en', dataset: {} };
    const sandbox = {
      globalThis: {},
      location: { search },
      navigator: { language: browserLang, languages: [browserLang] },
      localStorage: {
        getItem: k => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(k, String(v)); },
      },
      document: {
        documentElement: docEl,
        title: '',
        querySelectorAll: () => [],
        getElementById: id => (id === 'lang-toggle-btn' ? langBtn : null),
      },
      window: {
        dispatchEvent: ev => { events.push(ev); },
      },
      CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
      URLSearchParams,
    };
    vm.createContext(sandbox);
    vm.runInContext(dictCode + '\n' + zoneFnMatch[0] + '\n;this.__api = { wbI18n, tr, bi, formatWhereLabel, formatFlowAskLabel, formatProgressEventSuffixForLang, formatProgressDisplayText, getSheetZoneNumberLabels, ZH_EN };', sandbox);
    return { ...sandbox.__api, store, langBtn, docEl, events };
  }

  // 1. Auto-detect: non-Chinese -> en, Chinese -> zh
  const fr = bootEnv({ browserLang: 'fr-FR' });
  assert.equal(fr.wbI18n.lang, 'en');
  assert.equal(fr.docEl.lang, 'en');
  assert.equal(fr.langBtn.textContent, 'ZH');
  assert.equal(CJK_RE.test(fr.langBtn.textContent), false, 'EN mode button must contain zero CJK');
  assert.equal(CJK_RE.test(fr.langBtn.title), false, 'EN mode button title must contain zero CJK');

  const zh = bootEnv({ browserLang: 'zh-CN' });
  assert.equal(zh.wbI18n.lang, 'zh');
  assert.equal(zh.docEl.lang, 'zh-CN');
  assert.equal(zh.langBtn.textContent, 'EN');

  // 2. Host context sync works when user has not explicitly picked a language
  assert.equal(fr.wbI18n.syncFromHost({ locale: 'zh-CN' }), true);
  assert.equal(fr.wbI18n.lang, 'zh');
  assert.equal(fr.wbI18n.syncFromHost({ locale: 'en-US' }), true);
  assert.equal(fr.wbI18n.lang, 'en');

  // 3. toggle() works, fires wb:langchange, persists to localStorage, and survives reload despite host/browser locale
  assert.equal(typeof fr.wbI18n.toggle, 'function');
  fr.wbI18n.toggle();
  assert.equal(fr.wbI18n.lang, 'zh');
  assert.equal(fr.store.get('task-whiteboard:lang'), 'zh');
  assert.equal(fr.langBtn.textContent, 'EN');
  assert.ok(fr.events.some(e => e.type === 'wb:langchange' && e.detail.lang === 'zh'));

  const reloaded = bootEnv({ browserLang: 'en-US', savedLang: fr.store.get('task-whiteboard:lang') });
  assert.equal(reloaded.wbI18n.lang, 'zh');
  assert.equal(reloaded.wbI18n.syncFromHost({ locale: 'en-US' }), false, 'persisted user preference must not be overridden by host locale');
  reloaded.wbI18n.toggle();
  assert.equal(reloaded.wbI18n.lang, 'en');
  assert.equal(reloaded.store.get('task-whiteboard:lang'), 'en');
  assert.equal(reloaded.langBtn.textContent, 'ZH');

  // 4. Dynamic label formatters in both EN and ZH (including legacy Chinese board inputs & bilingual progress)
  assert.equal(reloaded.formatWhereLabel('只在这个对话'), 'This conversation only');
  assert.equal(reloaded.formatWhereLabel('伙伴自己的'), "Companion's own board");
  assert.equal(reloaded.formatWhereLabel('项目：demo'), 'Project: demo');
  assert.equal(reloaded.formatFlowAskLabel('你定：Split cache?', undefined), 'Decide: Split cache?');
  assert.deepEqual(reloaded.getSheetZoneNumberLabels({ zones: [{ key: 'a' }, { key: 'b', tone: 'case' }, { key: 'c' }] }), ['1', 'Ex.', '2']);
  assert.equal(reloaded.formatProgressDisplayText('station', '分批做'), 'Build');
  assert.equal(reloaded.formatProgressDisplayText('container', 'Billing · 当前进度'), 'Billing · Current progress');
  assert.equal(reloaded.formatProgressDisplayText('decision', '**要你定的 · 暂无**'), '**No pending decisions**');
  assert.equal(reloaded.formatProgressDisplayText('record', '**当前记录**\n阶段：分批做\n最近核验：待验证'), '**Current status**\nStage: Build\nLast verified: Unverified');
  assert.equal(reloaded.formatProgressDisplayText('track', '交付路线'), 'Delivery path');

  // Exact anchored event-suffix matching: passed, failed, open blocker, ref tail, and zero corruption of user text
  const suffixCases = [
    ['QA gate：未通过（Agent 报告）', false, 'QA gate: Failed (agent report)'],
    ['QA gate：通过（Agent 报告）', false, 'QA gate: Passed (agent report)'],
    ['QA gate：未通过（Agent 报告）（阻塞未解除）', false, 'QA gate: Failed (agent report) (blocker open)'],
    ['Sign in：通过（Agent 报告）（阻塞未解除）', false, 'Sign in: Passed (agent report) (blocker open)'],
    ['Retry fix：已交付待验收（阻塞未解除）', false, 'Retry fix: Delivered (pending review) (blocker open)'],
    ['QA gate：阻塞中', false, 'QA gate: Blocked'],
    ['QA gate：阻塞已解除', false, 'QA gate: Unblocked'],
    ['QA gate：待复核', false, 'QA gate: Needs review'],
    ['含：的标题：未通过（Agent 报告）', false, '含：的标题: Failed (agent report)'],
    ['QA gate：未通过（Agent 报告）（阻塞未解除） [e3]', true, 'QA gate: Failed (agent report) (blocker open) [e3]'],
    // User prose that happens to contain identical Chinese phrases must stay verbatim untouched
    ['通过（Agent 报告）已归档', false, '通过（Agent 报告）已归档'],
    ['处理未通过（Agent 报告）逻辑', false, '处理未通过（Agent 报告）逻辑'],
    ['未通过（Agent 报告）', false, '未通过（Agent 报告）'],
    ['说明：包含未通过（Agent 报告）字样', false, '说明：包含未通过（Agent 报告）字样'],
    ['自定义说明（阻塞未解除）', false, '自定义说明（阻塞未解除）'],
    ['QA gate：阻塞中（阻塞未解除）', false, 'QA gate：阻塞中（阻塞未解除）'],
    ['标题：自定义内容 [e3]', true, '标题：自定义内容 [e3]'],
  ];
  for (const [input, allowRefTail, expected] of suffixCases) {
    assert.equal(reloaded.formatProgressEventSuffixForLang(input, { allowRefTail }), expected, `UI suffix case: ${input}`);
  }
  const fullRecord = [
    '**当前记录**',
    '阶段：总验收',
    '结论：QA gate：未通过（Agent 报告）（阻塞未解除） [e3]',
    '下一步：Fix token leak',
    '最近核验：v2.0',
    '**事项进展**',
    '· QA gate：未通过（Agent 报告）（阻塞未解除）',
    '· Sign in：通过（Agent 报告）',
  ].join('\n');
  const enRecord = reloaded.formatProgressDisplayText('record', fullRecord);
  assert.ok(enRecord.includes('Conclusion: QA gate: Failed (agent report) (blocker open) [e3]'), enRecord);
  assert.ok(enRecord.includes('· QA gate: Failed (agent report) (blocker open)'), enRecord);
  assert.ok(enRecord.includes('· Sign in: Passed (agent report)'), enRecord);
  assert.doesNotMatch(enRecord, /未Passed/);

  // Verify PNG export path in board.html also formats track heading ("交付路线")
  assert.ok(html.includes('const exportText = isProgressTrackHeadingDoc(doc) ? formatProgressDisplayText("track", d.text || "") : (d.text || "");'),
    'renderFullBoardForExport must localize progress track heading');

  reloaded.wbI18n.set('zh');
  assert.equal(reloaded.formatWhereLabel('This conversation only'), '只在这个对话');
  assert.equal(reloaded.formatWhereLabel("Companion's own board"), '伙伴自己的');
  assert.equal(reloaded.formatWhereLabel('Project: demo'), '项目：demo');
  assert.equal(reloaded.formatFlowAskLabel('Decide: Split cache?', undefined), '你定：Split cache?');
  assert.deepEqual(reloaded.getSheetZoneNumberLabels({ zones: [{ key: 'a' }, { key: 'b', tone: 'case' }, { key: 'c' }] }), ['1', '例', '2']);
  assert.equal(reloaded.formatProgressDisplayText('station', '分批做'), '分批做');
});

test('i18n board_draw: all 6 horizontal English sample types render cleanly with zero Chinese system annotations, and legacy Chinese boards stay intact', async t => {
  const samples = [
    {
      name: '1-architecture-flow',
      sheet: { zones: [{ key: 'context', title: 'Context' }, { key: 'decision', title: 'Decision', tone: 'focus' }], arrows: true },
      modules: [
        { key: 'h1', kind: 'hero', title: 'Split write traffic before Q3 peak', sub: 'Isolate async workers for <120ms P99 latency.', stats: [{ value: '118ms', label: 'P99', mark: 'focus' }] },
        { key: 'd1', kind: 'decide', title: 'Choose rollout gate', options: [{ name: 'Canary 10%', recommend: true, text: 'Fast rollback' }, { name: 'Blue-Green', text: 'Higher infra cost' }] },
        { key: 'f1', kind: 'flow', zone: 'context', wide: true, title: 'Checkout write path', mermaid: 'flowchart LR\nclient[Client] --> api(API Gateway)\napi --> queue(Queue)\nqueue --> worker(Worker)', asks: { queue: 'Set retry cap' } },
      ],
    },
    {
      name: '2-comparison-table',
      sheet: { zones: [{ key: 'compare', title: 'Comparison' }, { key: 'pilot', title: 'Pilot Plan', tone: 'case' }], arrows: true },
      modules: [
        { key: 't1', kind: 'table', zone: 'compare', title: 'Storage engines under 50k ops/s', cols: ['Engine', 'P99 Latency', 'Monthly Cost'], rows: [['Engine A', '18ms', '$1,400'], ['Engine B', '42ms', '$900']], focus: 'Engine A' },
        { key: 's1', kind: 'steps', zone: 'pilot', title: 'Two-week shadow test', items: [{ name: 'Mirror 5%', mark: 'ok', text: 'Zero schema diffs' }, { name: 'Failover', mark: 'focus', text: 'Scheduled Thursday' }, { name: 'Cut over', text: 'After soak test' }] },
      ],
    },
    {
      name: '3-roadmap-timeline',
      sheet: { zones: [{ key: 'milestones', title: 'Roadmap' }] },
      modules: [
        { key: 'tl1', kind: 'timeline', zone: 'milestones', wide: true, title: 'Q2 launch milestones', items: [
          { at: 'May 05', name: 'Schema freeze', text: 'Lock API contracts', mark: 'ok' },
          { at: 'May 19', name: 'Public beta', text: '12 design partners', mark: 'focus' },
          { at: 'Jun 02', name: 'GA release', text: 'Full rollout' },
        ] },
      ],
    },
    {
      name: '4-analytics-charts',
      sheet: { zones: [{ key: 'growth', title: 'Activation' }, { key: 'retention', title: 'Retention' }] },
      modules: [
        { key: 'c1', kind: 'chart', zone: 'growth', title: 'Trial-to-paid funnel holds at 28%', chart: 'funnel', unit: '', source: 'Telemetry Warehouse Q1', items: [{ name: 'Visits', value: 12000 }, { name: 'Signups', value: 3600 }, { name: 'Activated', value: 1800 }, { name: 'Paid', value: 1008 }] },
        { key: 'c2', kind: 'chart', zone: 'retention', title: 'Day-30 retention climbed 9 pts', chart: 'line', unit: '%', source: 'Cohort Report Mar 2026', labels: ['Jan', 'Feb', 'Mar', 'Apr'], series: [{ name: 'Self-Serve', values: [31, 34, 38, 40] }, { name: 'Enterprise', values: [58, 60, 62, 64] }], points: [{ at: 'Mar', text: 'Onboarding v2' }] },
      ],
    },
    {
      name: '5-mindmap-breakdown',
      sheet: { zones: [{ key: 'scope', title: 'Launch Scope' }] },
      modules: [
        { key: 'm1', kind: 'mindmap', zone: 'scope', title: 'Mobile launch readiness', root: 'v2.0 Launch', branches: [
          { name: 'Core Flows', items: [{ name: 'Offline sync' }, { name: 'Push alerts' }] },
          { name: 'Quality', items: [{ name: 'Crash-free > 99.7%' }, { name: 'Cold start < 1.2s' }] },
          { name: 'Support', items: [{ name: 'Help center docs' }, { name: 'Escalation playbook' }] },
        ] },
      ],
    },
    {
      name: '6-incident-retro',
      sheet: { zones: [{ key: 'impact', title: 'Impact' }, { key: 'actions', title: 'Actions', tone: 'focus' }] },
      modules: [
        { key: 'c3', kind: 'chart', zone: 'impact', title: 'Errors spiked 8x during deploy window', chart: 'bar', unit: 'err/m', source: 'Edge Metrics', items: [{ name: '10:00', value: 12 }, { name: '10:05', value: 96, mark: 'bad' }, { name: '10:10', value: 14, mark: 'ok' }] },
        { key: 's2', kind: 'steps', zone: 'actions', title: 'Prevent recurrence', items: [{ name: 'Circuit cap', mark: 'ok', text: 'Block cascading retries' }, { name: 'Auto abort', mark: 'focus', text: 'Stop bad canary fast' }, { name: 'Retry audit', text: 'Trim client backoff' }] },
      ],
    },
  ];

  for (const sample of samples) {
    const { call, inbox } = makeBackendEnv(t);
    const sid = `sess-${sample.name}`;
    const open = await call('board_open', {}, sid);
    assert.equal(open.ok, true, sample.name);
    const res = await call('board_draw', { sheet: sample.sheet, modules: sample.modules }, sid);
    assert.equal(res.ok, true, `${sample.name}: ${JSON.stringify(res)}`);

    const read = await call('board_read', { op: 'list', peek: true }, sid);
    assert.equal(read.ok, true, sample.name);
    // Verify zero Chinese system labels leaked into stored English modules or flow asks
    const modEls = (read.docs || []).filter(el => el.data?.type === 'module');
    assert.ok(modEls.length >= sample.modules.length, `${sample.name} wrote modules`);
    for (const el of modEls) {
      assert.equal(CJK_RE.test(JSON.stringify(el.data)), false, `${sample.name} module ${el.doc_id} leaked CJK: ${JSON.stringify(el.data).slice(0, 200)}`);
    }
    if (sample.name === '1-architecture-flow') {
      const flowMod = modEls.find(el => el.data.kind === 'flow');
      const askedNode = flowMod.data.content.graph.nodes.find(n => n.id === 'queue');
      assert.equal(askedNode.ask, 'Decide: Set retry cap');
    }

    // Verify English share text & send message
    const snap = await call('board_page_share', { expectedSession: sid, board: open.board, action: 'text', label: 'Full board' }, sid);
    assert.equal(snap.ok, true, `${sample.name} share text: ${JSON.stringify(snap)}`);
    assert.equal(CJK_RE.test(snap.text), false, `${sample.name} English share text leaked CJK: ${snap.text.slice(0, 200)}`);
    assert.ok(snap.text.includes('From Task Whiteboard'), `${sample.name} share header should be English: ${snap.text.slice(0, 120)}`);
    if (sample.name === '1-architecture-flow') {
      const sent = await call('board_page_share', {
        expectedSession: sid,
        board: open.board,
        action: 'send',
        target: { kind: 'task', id: 'review' },
        requestKey: 'share-en-sample-0001',
        content: snap.text,
      }, sid);
      assert.equal(sent.ok, true, JSON.stringify(sent));
      assert.equal(inbox.length, 1);
      assert.equal(CJK_RE.test(inbox[0].text), false, `English share send message leaked CJK: ${inbox[0].text}`);
    }
  }

  // Legacy Chinese board compatibility: Chinese board_draw keeps Chinese ask prefix & Chinese share snapshot
  const { call } = makeBackendEnv(t);
  const zhSid = 'sess-legacy-zh';
  const zhOpen = await call('board_open', {}, zhSid);
  const zhDraw = await call('board_draw', {
    sheet: { zones: [{ key: 'z1', title: '现状' }] },
    modules: [
      { key: 'h1', kind: 'hero', title: '先拆主链路再做分流', sub: '把慢查询隔离开' },
      { key: 'f1', kind: 'flow', zone: 'z1', title: '核心请求路径', mermaid: 'flowchart LR\na[入口] --> b(队列)', asks: { b: '确认重试上限' } },
    ],
  }, zhSid);
  assert.equal(zhDraw.ok, true, JSON.stringify(zhDraw));
  const zhRead = await call('board_read', { op: 'list', peek: true }, zhSid);
  const zhFlow = (zhRead.docs || []).find(el => el.data?.kind === 'flow');
  assert.equal(zhFlow.data.content.graph.nodes.find(n => n.id === 'b').ask, '你定：确认重试上限');
  const zhSnap = await call('board_page_share', { expectedSession: zhSid, board: zhOpen.board, action: 'text', label: '整张白板' }, zhSid);
  assert.equal(zhSnap.ok, true, JSON.stringify(zhSnap));
  assert.ok(zhSnap.text.includes('来自任务白板'), `Legacy Chinese share header preserved: ${zhSnap.text.slice(0, 100)}`);

  // Real repository English example files render cleanly through board_draw with zero CJK
  for (const exFile of ['examples/system-architecture.json', 'examples/agent-collaboration.json']) {
    const ex = JSON.parse(fs.readFileSync(path.join(ROOT, exFile), 'utf8'));
    const exEnv = makeBackendEnv(t);
    const sid = `sess-${path.basename(exFile, '.json')}`;
    const op = await exEnv.call('board_open', {}, sid);
    assert.equal(op.ok, true, exFile);
    const dr = await exEnv.call('board_draw', ex, sid);
    assert.equal(dr.ok, true, `${exFile}: ${JSON.stringify(dr)}`);
    const sh = await exEnv.call('board_page_share', { expectedSession: sid, board: op.board, action: 'text', lang: 'en', label: 'Full board' }, sid);
    assert.equal(sh.ok, true, exFile);
    assert.equal(CJK_RE.test(sh.text), false, `${exFile} share text leaked CJK`);
  }
});

test('i18n share preservation & explicit lang: preserves user key/backtick/CJK/table prose while omitting internal hints, and honors explicit lang on text & send', async t => {
  const { call, inbox } = makeBackendEnv(t);
  const sid = 'sess-share-preserve';
  const op = await call('board_open', {}, sid);
  assert.equal(op.ok, true);

  const userTextEn = 'Draw using config key: `retry_limit` (default: 4).';
  const userTextMixed = '配置 key：`alpha` 与 key: `beta`，核查用 `board_read get e1` 原文';
  const wr = await call('board_write', {
    writes: [
      { op: 'set', collection: 'elements', doc_id: 'e1', data: { type: 'text', x: 0, y: 0, wrap: 420, text: userTextEn } },
      { op: 'set', collection: 'elements', doc_id: 'e2', data: { type: 'shape', kind: 'rounded', x: 0, y: 120, w: 360, h: 90, text: userTextMixed } },
      { op: 'set', collection: 'elements', doc_id: 'e3', data: { type: 'table', x: 0, y: 260, head: true, cols: { c1: { i: 0, w: 160 }, c2: { i: 1, w: 220 } }, rows: { r1: { i: 0, c1: 'Field', c2: 'Spec' }, r2: { i: 1, c1: 'key: `max_conn`', c2: '参数 key：`pool_size`' } } } },
      { op: 'set', collection: 'elements', doc_id: 'e4', data: { type: 'arrow', from: [0, 420], to: [200, 420], label: 'free-arrow' } },
      { op: 'set', collection: 'elements', doc_id: 'e5', data: { type: 'illustration', x: 460, y: 0, w: 240, h: 160, alt: 'Arch sketch', svg: '<svg viewBox="0 0 100 100"><rect width="100" height="100"/></svg>' } },
    ],
  }, sid);
  assert.equal(wr.ok, true, JSON.stringify(wr));

  // Add a module whose internal `key: \`hero_internal\`` MUST be omitted in share
  const dr = await call('board_draw', {
    modules: [{ key: 'hero_internal', kind: 'hero', title: 'Keep user text intact', sub: 'Uses key: `timeout_ms` in subtitle' }],
  }, sid);
  assert.equal(dr.ok, true, JSON.stringify(dr));

  // 1. Explicit EN share: preserves ALL user key/backtick/table prose, omits internal module key & plugin board_read hints
  const enShare = await call('board_page_share', { expectedSession: sid, board: op.board, action: 'text', lang: 'en' }, sid);
  assert.equal(enShare.ok, true, JSON.stringify(enShare));
  assert.match(enShare.text, /^# Task Whiteboard$/m);
  assert.ok(enShare.text.includes(userTextEn), `EN share corrupted user text:\n${enShare.text}`);
  assert.ok(enShare.text.includes(userTextMixed), `EN share corrupted mixed CJK/key text:\n${enShare.text}`);
  assert.ok(enShare.text.includes('key: `max_conn`') && enShare.text.includes('参数 key：`pool_size`'), `EN share corrupted table cell:\n${enShare.text}`);
  assert.ok(enShare.text.includes('Uses key: `timeout_ms` in subtitle'), `EN share corrupted module subtitle:\n${enShare.text}`);
  assert.equal(enShare.text.includes('hero_internal'), false, `EN share leaked internal module key:\n${enShare.text}`);

  // 2. Explicit ZH share: preserves ALL user prose, omits internal module key & plugin board_read hints
  const zhShare = await call('board_page_share', { expectedSession: sid, board: op.board, action: 'text', lang: 'zh' }, sid);
  assert.equal(zhShare.ok, true, JSON.stringify(zhShare));
  assert.match(zhShare.text, /^# 任务白板$/m);
  assert.ok(zhShare.text.includes(userTextEn), `ZH share corrupted user text:\n${zhShare.text}`);
  assert.ok(zhShare.text.includes(userTextMixed), `ZH share corrupted mixed CJK/key text:\n${zhShare.text}`);
  assert.ok(zhShare.text.includes('key: `max_conn`') && zhShare.text.includes('参数 key：`pool_size`'), `ZH share corrupted table cell:\n${zhShare.text}`);
  assert.equal(zhShare.text.includes('hero_internal'), false, `ZH share leaked internal module key:\n${zhShare.text}`);
  assert.equal(zhShare.text.includes('完整内容用 `board_read'), false, `ZH share leaked plugin illustration board_read hint:\n${zhShare.text}`);
  assert.equal(zhShare.text.includes('完整坐标用 `board_read'), false, `ZH share leaked plugin arrow board_read hint:\n${zhShare.text}`);

  // 3. Explicit lang on share send overrides note & content language
  const sendZh = await call('board_page_share', {
    expectedSession: sid, board: op.board, action: 'send', lang: 'zh',
    target: { kind: 'task', id: 'review' }, requestKey: 'share-lang-zh-0001',
    note: 'Please review', content: enShare.text,
  }, sid);
  assert.equal(sendZh.ok, true, JSON.stringify(sendZh));
  assert.match(inbox.at(-1).text, /附：任务白板/);
  assert.ok(inbox.at(-1).context.includes(userTextEn));

  const sendEn = await call('board_page_share', {
    expectedSession: sid, board: op.board, action: 'send', lang: 'en',
    target: { kind: 'task', id: 'review' }, requestKey: 'share-lang-en-0002',
    note: '请帮我看一下', content: zhShare.text,
  }, sid);
  assert.equal(sendEn.ok, true, JSON.stringify(sendEn));
  assert.match(inbox.at(-1).text, /Attached from Task Whiteboard/);
  assert.ok(inbox.at(-1).context.includes(userTextEn));
});
