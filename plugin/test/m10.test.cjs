'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createBoardBackend } = require('../main.js');
const { createFakeHost } = require('../../work/agy-preview/fake-host.cjs');

function makeEnv(t) {
  const rawFake = createFakeHost();
  t.after(() => rawFake.close());

  let failMdWrites = false;
  const fake = Object.create(rawFake, {
    fs: {
      value: async request => {
        if (failMdWrites && request?.op === 'write' && typeof request.path === 'string' && request.path.endsWith('.md')) {
          return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Simulated snapshot write failure' };
        }
        return rawFake.fs(request);
      },
    },
  });

  const backend = createBoardBackend(fake);
  let callSeq = 0;

  const ctxFor = (sessionId, extra = {}) => ({
    session_id: sessionId,
    workdir: rawFake.workdir,
    workdir_is_local: true,
    workdir_is_read_only: false,
    ...extra,
  });

  const call = (tool, args = {}, ctx = ctxFor('sess-a')) => {
    const callId = `m10-${++callSeq}`;
    rawFake.activeCalls.add(callId);
    return backend.handle({ tool, callId, args: { ...args, session_context: ctx } });
  };

  const baseProgress = (boardKey, expectedSeq, overrides = {}) => ({
    boardKey,
    expectedSeq,
    project: '北岸订单',
    goal: '核对重复订单并完成导出',
    specVersion: 'r4.0',
    stage: '分批做',
    conclusion: '等待首轮事件更新',
    nextStep: '等待 Agent 提交节点事件',
    owner: '林舟',
    pending: '是否保留旧导出',
    verifiedVersion: '待验证',
    verifiedScope: '待验证',
    evidence: '待验证',
    ...overrides,
  });

  async function initBoundZone(ctx, progressOverrides = {}) {
    const opened = await call('board_open', {}, ctx);
    assert.equal(opened.ok, true);
    const created = await call('board_progress', baseProgress(opened.boardKey, opened.seq, progressOverrides), ctx);
    assert.equal(created.ok, true, `initBoundZone failed: ${JSON.stringify(created)}`);
    const rec = await getDoc(created.targets.recordId, ctx);
    return {
      boardKey: opened.boardKey,
      seq: created.seq,
      targets: created.targets,
      recordId: created.targets.recordId,
      recordVersion: rec.version,
    };
  }

  async function getDoc(docId, ctx, collection = 'elements') {
    const res = await call('board_read', { op: 'get', collection, doc_id: docId }, ctx);
    assert.equal(res.ok, true, `getDoc(${collection}/${docId}) failed: ${JSON.stringify(res)}`);
    return res.docs[0] || null;
  }

  async function currentState(recordId, ctx) {
    const opened = await call('board_open', {}, ctx);
    const rec = await getDoc(recordId, ctx);
    return { boardKey: opened.boardKey, seq: opened.seq, recordVersion: rec?.version ?? null, recordDoc: rec };
  }

  return {
    fake,
    rawFake,
    backend,
    ctxFor,
    call,
    baseProgress,
    initBoundZone,
    getDoc,
    currentState,
    setFailMdWrites(flag) { failMdWrites = Boolean(flag); },
  };
}

function findProgressEvent(handoff, itemId) {
  assert.ok(Array.isArray(handoff?.progressEvents), `handoff.progressEvents must be an array, got ${JSON.stringify(handoff?.progressEvents)}`);
  return handoff.progressEvents.find(ev => ev && ev.itemId === itemId) || null;
}

// ===== 1. Code Project Full Lifecycle + Multi-Item Merge + Handoff Summary & Truncation =====

test('M10 Code project: event lifecycle (delivered/blocked/unblocked/passed/review/failed), multi-item merge, invariant preservation, and handoff summary/truncation', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const ctxUser = env.ctxFor('sess-user');
  const ctxReader = env.ctxFor('sess-reader');

  const zone = await env.initBoundZone(ctxA);
  const { boardKey, targets, recordId } = zone;

  // Snapshot original invariant elements & add an existing comment thread
  const goalBefore = (await env.getDoc(targets.goalId, ctxA)).data.text;
  const titleBefore = (await env.getDoc(targets.titleId, ctxA)).data.text;
  const decisionBefore = (await env.getDoc(targets.decisionId, ctxA)).data.text;

  const commentRes = await env.call('board_page_comment', {
    expectedSession: 'sess-user',
    action: 'create',
    on: recordId,
    at: { x: 80, y: 180 },
    text: '普通讨论：导出字段暂不改',
  }, ctxUser);
  assert.equal(commentRes.ok, true);
  const threadId = commentRes.thread_id;
  const commentVersionBefore = (await env.getDoc(threadId, ctxA, 'comments')).version;

  // Establish reader changes cursor before events so we can prove handoff never advances cursor
  const initialChanges = await env.call('board_read', { op: 'changes', sinceSeq: 0 }, ctxReader);
  assert.equal(initialChanges.ok, true);

  // 1) delivered on item1 (stage omitted -> must preserve current stage '分批做')
  let st = await env.currentState(recordId, ctxA);
  const r1 = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'req1',
      itemId: 'item1',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'delivered',
      title: '重复订单导出',
      nextStep: '执行隔离回归验证',
      owner: '林舟',
      source: 'ev-exp-1',
      checkedAt: '2026-12-13T10:00:00.000Z',
    },
  }, ctxA);
  assert.equal(r1.ok, true, `delivered event failed: ${JSON.stringify(r1)}`);
  assert.ok(r1.seq > st.seq, 'delivered event must advance seq');

  // Verify screen conclusion, record, invariants, stage preservation, and comments untouched
  const conc1 = (await env.getDoc(targets.conclusionId, ctxA)).data.text;
  const rec1 = (await env.getDoc(recordId, ctxA)).data.text;
  assert.match(conc1, /重复订单导出/, `conclusion should reflect delivered item: ${conc1}`);
  assert.match(rec1, /执行隔离回归验证/, `current record should reflect nextStep: ${rec1}`);
  assert.match(rec1, /阶段：分批做/, 'omitted stage must keep original stage');
  assert.equal((await env.getDoc(targets.goalId, ctxA)).data.text, goalBefore, 'event must NOT alter goal');
  assert.equal((await env.getDoc(targets.titleId, ctxA)).data.text, titleBefore, 'event must NOT alter specVersion title');
  assert.equal((await env.getDoc(targets.decisionId, ctxA)).data.text, decisionBefore, 'event must NOT alter pending decisions');
  const commentAfter1 = await env.getDoc(threadId, ctxA, 'comments');
  assert.equal(commentAfter1.version, commentVersionBefore, 'event must NOT alter comments');

  // Verify board/progress persists merged item & handoff surfaces progressEvents without advancing seq/cursor
  const seqBeforeHandoff = (await env.call('board_open', {}, ctxA)).seq;
  const ho1 = await env.call('board_read', { op: 'handoff' }, ctxReader);
  assert.equal(ho1.ok, true);
  assert.equal((await env.call('board_open', {}, ctxA)).seq, seqBeforeHandoff, 'handoff must be strictly read-only');
  const pe1 = findProgressEvent(ho1, 'item1');
  assert.ok(pe1, 'handoff.progressEvents must include item1');
  assert.equal(pe1.kind, 'delivered');
  const ho1Json = JSON.stringify(ho1.progressEvents);
  assert.ok(ho1Json.includes('ev-exp-1'), 'handoff progressEvents must expose source');
  assert.ok(ho1Json.includes('2026-12-13T10:00:00.000Z'), 'handoff progressEvents must expose checkedAt');

  // Reader changes cursor must NOT have been consumed by handoff
  const unreadAfterHandoff = await env.call('board_read', { op: 'changes' }, ctxReader);
  assert.equal(unreadAfterHandoff.ok, true);
  assert.ok(unreadAfterHandoff.changes.some(c => c.seq === r1.seq), 'handoff must not advance changes cursor');

  // 2) blocked on item2 -> merges alongside item1 without erasing item1
  st = await env.currentState(recordId, ctxA);
  const r2 = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'req2',
      itemId: 'item2',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'blocked',
      title: '满板压测',
      nextStep: '等待合成数据就绪',
      owner: '林舟',
      source: 'ev-blk-2',
      checkedAt: '2026-12-13T10:05:00.000Z',
    },
  }, ctxA);
  assert.equal(r2.ok, true, `blocked event failed: ${JSON.stringify(r2)}`);

  const ho2 = await env.call('board_read', { op: 'handoff' }, ctxA);
  assert.equal(findProgressEvent(ho2, 'item1')?.kind, 'delivered', 'item1 must be preserved when item2 is added');
  assert.equal(findProgressEvent(ho2, 'item2')?.kind, 'blocked', 'item2 must show blocked');

  // 3) unblocked on item2
  st = await env.currentState(recordId, ctxA);
  const r3 = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'req3',
      itemId: 'item2',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'unblocked',
      title: '满板压测',
      nextStep: '补跑 800 元素压测',
      owner: '林舟',
      source: 'ev-unblk-3',
      checkedAt: '2026-12-13T10:10:00.000Z',
    },
  }, ctxA);
  assert.equal(r3.ok, true, `unblocked event failed: ${JSON.stringify(r3)}`);
  const ho3 = await env.call('board_read', { op: 'handoff' }, ctxA);
  assert.equal(findProgressEvent(ho3, 'item2')?.kind, 'unblocked');
  assert.equal(findProgressEvent(ho3, 'item1')?.kind, 'delivered');

  // 4) passed on item1 WITH version, scope, and explicit stage='总验收' -> marks Agent reported & moves stage pill
  st = await env.currentState(recordId, ctxA);
  const r4 = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'req4',
      itemId: 'item1',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'passed',
      title: '重复订单导出',
      nextStep: '等待满板压测结果',
      owner: '林舟',
      source: 'ev-pass-4',
      checkedAt: '2026-12-13T10:15:00.000Z',
      version: '0.10.0',
      scope: '重复订单导出回归',
      stage: '总验收',
    },
  }, ctxA);
  assert.equal(r4.ok, true, `passed event failed: ${JSON.stringify(r4)}`);

  const rec4 = (await env.getDoc(recordId, ctxA)).data.text;
  assert.match(rec4, /阶段：总验收/, 'explicit stage must update record stage');
  assert.match(rec4, /0\.10\.0/, 'passed event version should appear in record');
  assert.match(rec4, /重复订单导出回归/, 'passed event scope should appear in record');
  // Station pill 6 ('总验收') should now be highlighted yellow
  const pill6 = (await env.getDoc(targets.stationIds[6], ctxA)).data;
  assert.equal(pill6.color, 'yellow');
  assert.equal(Boolean(pill6.hollow), false);

  const ho4 = await env.call('board_read', { op: 'handoff' }, ctxA);
  const pe4 = findProgressEvent(ho4, 'item1');
  assert.equal(pe4?.kind, 'passed');
  const ho4Text = JSON.stringify(ho4);
  assert.ok(ho4Text.includes('Agent') || ho4Text.includes('报告'), 'passed report must indicate Agent-reported status (plugin does not independently verify)');

  // 5) review then failed on item2 (with version & scope)
  st = await env.currentState(recordId, ctxA);
  const r5 = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'req5',
      itemId: 'item2',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'review',
      title: '满板压测',
      nextStep: '复核满板渲染耗时',
      owner: '林舟',
      source: 'ev-rev-5',
      checkedAt: '2026-12-13T10:20:00.000Z',
    },
  }, ctxA);
  assert.equal(r5.ok, true, `review event failed: ${JSON.stringify(r5)}`);
  assert.equal(findProgressEvent(await env.call('board_read', { op: 'handoff' }, ctxA), 'item2')?.kind, 'review');

  st = await env.currentState(recordId, ctxA);
  const r6 = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'req6',
      itemId: 'item2',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'failed',
      title: '满板压测',
      nextStep: '优化渲染并重测 800 元素',
      owner: '林舟',
      source: 'ev-fail-6',
      checkedAt: '2026-12-13T10:25:00.000Z',
      version: '0.10.0',
      scope: '800元素压测',
    },
  }, ctxA);
  assert.equal(r6.ok, true, `failed event failed: ${JSON.stringify(r6)}`);

  const ho6 = await env.call('board_read', { op: 'handoff' }, ctxA);
  assert.equal(findProgressEvent(ho6, 'item1')?.kind, 'passed', 'item1 passed state must stay intact after item2 fails');
  assert.equal(findProgressEvent(ho6, 'item2')?.kind, 'failed');
  assert.equal((await env.getDoc(targets.goalId, ctxA)).data.text, goalBefore);
  assert.equal((await env.getDoc(targets.titleId, ctxA)).data.text, titleBefore);
  assert.equal((await env.getDoc(targets.decisionId, ctxA)).data.text, decisionBefore);
  assert.equal((await env.getDoc(threadId, ctxA, 'comments')).version, commentVersionBefore);

  // 6) handoff maxBytes budget & truncation guidance (readHandoff clamps min maxBytes to 4096)
  for (let i = 3; i <= 20; i++) {
    st = await env.currentState(recordId, ctxA);
    const sec = String(i).padStart(2, '0');
    const rMore = await env.call('board_progress', {
      boardKey,
      expectedSeq: st.seq,
      project: '北岸订单',
      event: {
        requestId: `reqm${i}`,
        itemId: `item${i}`,
        recordId,
        recordVersion: st.recordVersion,
        kind: i % 2 === 0 ? 'blocked' : 'delivered',
        title: `扩展项${i}`,
        nextStep: `核对第${i}批导出数据边界与回归`,
        owner: '林舟',
        source: `ev-handoff-budget-item-${i}`,
        checkedAt: `2026-12-13T10:30:${sec}.000Z`,
      },
    }, ctxA);
    assert.equal(rMore.ok, true, `event item${i} failed: ${JSON.stringify(rMore)}`);
  }
  const hoSmall = await env.call('board_read', { op: 'handoff', maxBytes: 4096 }, ctxA);
  assert.equal(hoSmall.ok, true);
  assert.ok(Buffer.byteLength(JSON.stringify(hoSmall), 'utf8') <= 4096, 'handoff with maxBytes=4096 must respect byte budget');
  assert.ok(Array.isArray(hoSmall.progressEvents), 'truncated handoff must still include progressEvents array');
  if (hoSmall.truncated) {
    assert.ok(hoSmall.continue && typeof hoSmall.continue === 'object', 'truncated handoff must provide continue guidance');
  }
});

// ===== 2. Non-Code Document Project, Mixed Historical Board, and Legacy board_progress Compatibility =====

test('M10 Non-code document project & mixed historical zone: events preserve historical zone and legacy board_progress updates do not erase progressEvents', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const ctxUser = env.ctxFor('sess-user');

  const zone = await env.initBoundZone(ctxA, {
    project: '春季手册',
    goal: '交付印刷定稿',
    specVersion: 'r4.0',
    stage: '总验收',
    conclusion: '等待印刷稿签收',
    nextStep: '核对印厂签收回执',
    owner: '陈雨',
    pending: '是否加印',
  });
  const { boardKey, targets, recordId } = zone;

  // Add an unrelated historical zone with its own "当前记录" OUTSIDE the bound container
  const histAdd = await env.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [
      { op: 'set', collection: 'elements', doc_id: 'e900', data: { type: 'container', x: 2400, y: 40, w: 600, h: 320, text: '旧展厅区 · 历史' } },
      { op: 'set', collection: 'elements', doc_id: 'e901', data: { type: 'text', x: 2440, y: 120, wrap: 400, text: '**当前记录**\n目标：旧展厅陈列\n阶段：收尾\n结论：已归档' } },
    ],
  }, ctxUser);
  assert.equal(histAdd.ok, true);
  const histRecBefore = (await env.getDoc('e901', ctxA)).data.text;

  // 1) Document project passed event (non-code version 'v2')
  let st = await env.currentState(recordId, ctxA);
  const rDoc1 = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '春季手册',
    event: {
      requestId: 'dreq1',
      itemId: 'doc1',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'passed',
      title: '印刷稿签收',
      nextStep: '与印厂核对加印数量',
      owner: '陈雨',
      source: 'signoff-v2',
      checkedAt: '2026-12-13T11:00:00.000Z',
      version: 'v2',
      scope: '印刷稿签收',
    },
  }, ctxA);
  assert.equal(rDoc1.ok, true, `document passed event failed: ${JSON.stringify(rDoc1)}`);
  assert.equal((await env.getDoc('e901', ctxA)).data.text, histRecBefore, 'unrelated historical zone must never be modified');

  const hoAfterDoc1 = await env.call('board_read', { op: 'handoff' }, ctxA);
  assert.equal(findProgressEvent(hoAfterDoc1, 'doc1')?.kind, 'passed');

  // 2) Second document event (doc2 delivered)
  st = await env.currentState(recordId, ctxA);
  const rDoc2 = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '春季手册',
    event: {
      requestId: 'dreq2',
      itemId: 'doc2',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'delivered',
      title: '封面校色',
      nextStep: '等待色样签收',
      owner: '陈雨',
      source: 'color-v2',
      checkedAt: '2026-12-13T11:10:00.000Z',
    },
  }, ctxA);
  assert.equal(rDoc2.ok, true, `doc2 event failed: ${JSON.stringify(rDoc2)}`);

  // 3) Legacy ordinary board_progress update MUST stay compatible AND MUST NOT silently wipe progressEvents
  st = await env.currentState(recordId, ctxA);
  const legacyUpd = await env.call('board_progress', env.baseProgress(boardKey, st.seq, {
    project: '春季手册',
    goal: '交付印刷定稿',
    stage: '收尾',
    conclusion: '印刷稿与封面准备就绪',
    nextStep: '确认最终印量后下单',
    owner: '陈雨',
    pending: '是否加印',
    verifiedVersion: 'v2',
    verifiedScope: '印刷稿签收',
    evidence: 'signoff-v2',
  }), ctxA);
  assert.equal(legacyUpd.ok, true, `legacy board_progress update broke: ${JSON.stringify(legacyUpd)}`);

  const hoAfterLegacy = await env.call('board_read', { op: 'handoff' }, ctxA);
  assert.equal(findProgressEvent(hoAfterLegacy, 'doc1')?.kind, 'passed', 'legacy board_progress update MUST NOT silently erase doc1 event');
  assert.equal(findProgressEvent(hoAfterLegacy, 'doc2')?.kind, 'delivered', 'legacy board_progress update MUST NOT silently erase doc2 event');
  assert.equal((await env.getDoc('e901', ctxA)).data.text, histRecBefore, 'historical zone remains untouched');
});

// ===== 3. Strict Input Validation & Anti-Forgery =====

test('M10 Validation & anti-forgery: rejects missing/placeholder passed/failed fields, bad IDs/timestamps, overlong/newline text, and disallowed overrides with zero writes', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const zone = await env.initBoundZone(ctxA);
  const { boardKey, recordId } = zone;

  const baseEvent = (recordVersion, overrides = {}) => ({
    requestId: 'vreq1',
    itemId: 'vitem1',
    recordId,
    recordVersion,
    kind: 'delivered',
    title: '校验测试',
    nextStep: '继续验证输入边界',
    owner: '林舟',
    source: 'ev-val-1',
    checkedAt: '2026-12-13T12:00:00.000Z',
    ...overrides,
  });

  const st0 = await env.currentState(recordId, ctxA);
  const badCases = [
    ['passed without version', { event: baseEvent(st0.recordVersion, { requestId: 'vreq1', kind: 'passed', scope: '导出回归' }) }],
    ['passed without scope', { event: baseEvent(st0.recordVersion, { requestId: 'vreq2', kind: 'passed', version: '0.10.0' }) }],
    ['failed without version', { event: baseEvent(st0.recordVersion, { requestId: 'vreq3', kind: 'failed', scope: '压测范围' }) }],
    ['failed without scope', { event: baseEvent(st0.recordVersion, { requestId: 'vreq4', kind: 'failed', version: '0.10.0' }) }],
    ['passed with placeholder version 待验证', { event: baseEvent(st0.recordVersion, { requestId: 'vreq5', kind: 'passed', version: '待验证', scope: '导出回归' }) }],
    ['passed with placeholder scope 待验证', { event: baseEvent(st0.recordVersion, { requestId: 'vreq6', kind: 'passed', version: '0.10.0', scope: '待验证' }) }],
    ['passed with placeholder source 待验证', { event: baseEvent(st0.recordVersion, { requestId: 'vreq7', kind: 'passed', version: '0.10.0', scope: '导出回归', source: '待验证' }) }],
    ['passed with placeholder version 无', { event: baseEvent(st0.recordVersion, { requestId: 'vreq8', kind: 'passed', version: '无', scope: '导出回归' }) }],
    ['failed with placeholder scope 无', { event: baseEvent(st0.recordVersion, { requestId: 'vreq9', kind: 'failed', version: '0.10.0', scope: '无' }) }],
    ['invalid kind', { event: baseEvent(st0.recordVersion, { requestId: 'vreq10', kind: 'approved' }) }],
    ['title > 10 chars', { event: baseEvent(st0.recordVersion, { requestId: 'vreq11', title: '一二三四五六七八九十超' }) }],
    ['nextStep > 32 chars', { event: baseEvent(st0.recordVersion, { requestId: 'vreq12', nextStep: '一'.repeat(33) }) }],
    ['owner > 20 chars', { event: baseEvent(st0.recordVersion, { requestId: 'vreq13', owner: '林'.repeat(21) }) }],
    ['source > 40 chars', { event: baseEvent(st0.recordVersion, { requestId: 'vreq14', source: 's'.repeat(41) }) }],
    ['newline injection in title', { event: baseEvent(st0.recordVersion, { requestId: 'vreq15', title: '首行\n次行' }) }],
    ['U+2028 injection in nextStep', { event: baseEvent(st0.recordVersion, { requestId: 'vreq16', nextStep: '下一步\u2028换行' }) }],
    ['non-ASCII requestId', { event: baseEvent(st0.recordVersion, { requestId: '请求1' }) }],
    ['space in itemId', { event: baseEvent(st0.recordVersion, { requestId: 'vreq17', itemId: 'item 1' }) }],
    ['non-UTC checkedAt (+08:00)', { event: baseEvent(st0.recordVersion, { requestId: 'vreq18', checkedAt: '2026-12-13T12:00:00+08:00' }) }],
    ['invalid checkedAt string', { event: baseEvent(st0.recordVersion, { requestId: 'vreq19', checkedAt: '2026-12-13' }) }],
    ['unknown stage', { event: baseEvent(st0.recordVersion, { requestId: 'vreq20', stage: '已上线' }) }],
    ['missing source', { event: baseEvent(st0.recordVersion, { requestId: 'vreq21', source: '' }) }],
    ['attempt to pass goal alongside event', { goal: '偷偷改目标', event: baseEvent(st0.recordVersion, { requestId: 'vreq22' }) }],
    ['attempt to pass pending alongside event', { pending: '偷偷清待定', event: baseEvent(st0.recordVersion, { requestId: 'vreq23' }) }],
    ['attempt to pass specVersion alongside event', { specVersion: 'r9.9', event: baseEvent(st0.recordVersion, { requestId: 'vreq24' }) }],
  ];

  for (const [label, extra] of badCases) {
    const res = await env.call('board_progress', {
      boardKey,
      expectedSeq: st0.seq,
      project: '北岸订单',
      ...extra,
    }, ctxA);
    assert.equal(res.ok, false, `case "${label}" MUST be rejected, got ${JSON.stringify(res)}`);
  }

  // Zero writes across all 25 rejected calls
  assert.equal((await env.call('board_open', {}, ctxA)).seq, st0.seq, 'rejected calls must leave board seq untouched');

  // Positive control: a valid event on the same board must succeed (prevents false-pass on pre-M10 backend)
  const validRes = await env.call('board_progress', {
    boardKey,
    expectedSeq: st0.seq,
    project: '北岸订单',
    event: baseEvent(st0.recordVersion, { requestId: 'vreq99', itemId: 'vitem99' }),
  }, ctxA);
  assert.equal(validRes.ok, true, `valid control event must succeed: ${JSON.stringify(validRes)}`);
});

// ===== 4. Protection Gates (Unbound/No Auto-Adopt, Wrong Key, Stale Seq/Version, User Edit, Lock, Editing, Ambiguity) =====

test('M10 Protection gates: rejects unbound board (no auto-adopt), wrong boardKey, stale seq/recordVersion, manual edit, lock, active editing, and same-zone ambiguity', async t => {
  const ctxA = 'sess-a';
  const ctxUser = 'sess-user';

  // (a) Empty unbound board -> MUST reject, never auto-create
  {
    const env = makeEnv(t);
    const opened = await env.call('board_open', {}, env.ctxFor(ctxA));
    const res = await env.call('board_progress', {
      boardKey: opened.boardKey,
      expectedSeq: 0,
      project: '北岸订单',
      event: {
        requestId: 'greq1',
        itemId: 'gitem1',
        recordId: 'e1',
        recordVersion: 1,
        kind: 'delivered',
        title: '未绑定写',
        nextStep: '应被拒绝',
        owner: '林舟',
        source: 'ev-1',
        checkedAt: '2026-12-13T12:10:00.000Z',
      },
    }, env.ctxFor(ctxA));
    assert.equal(res.ok, false, 'event on empty unbound board must fail');
    assert.equal((await env.call('board_open', {}, env.ctxFor(ctxA))).seq, 0);
  }

  // (b) Board with unmanaged "当前记录" -> MUST reject, NEVER auto-adopt
  {
    const env = makeEnv(t);
    const opened = await env.call('board_open', {}, env.ctxFor(ctxA));
    const seeded = await env.call('board_page_commit', {
      expectedSession: ctxUser,
      writes: [{
        op: 'set', collection: 'elements', doc_id: 'e10',
        data: { type: 'text', x: 40, y: 40, wrap: 400, text: '**当前记录**\n目标：未接管目标\n规格版本：r4.0\n阶段：分批做\n结论：旧结论\n下一步：旧步骤\n负责人：林舟\n待定：无' },
      }],
    }, env.ctxFor(ctxUser));
    assert.equal(seeded.ok, true);
    const res = await env.call('board_progress', {
      boardKey: opened.boardKey,
      expectedSeq: seeded.seq,
      project: '北岸订单',
      event: {
        requestId: 'greq2',
        itemId: 'gitem2',
        recordId: 'e10',
        recordVersion: 1,
        kind: 'delivered',
        title: '禁止接管',
        nextStep: '不得自动接管',
        owner: '林舟',
        source: 'ev-2',
        checkedAt: '2026-12-13T12:11:00.000Z',
      },
    }, env.ctxFor(ctxA));
    assert.equal(res.ok, false, 'event on unmanaged progress record must NOT auto-adopt');
    assert.equal((await env.call('board_open', {}, env.ctxFor(ctxA))).seq, seeded.seq);
  }

  // (c) Bound zone protection gates
  {
    const env = makeEnv(t);
    const aCtx = env.ctxFor(ctxA);
    const uCtx = env.ctxFor(ctxUser);
    const zone = await env.initBoundZone(aCtx);
    const { boardKey, targets, recordId } = zone;

    const validEv = (recordVersion, reqId) => ({
      requestId: reqId,
      itemId: 'gitem3',
      recordId,
      recordVersion,
      kind: 'delivered',
      title: '保护门禁',
      nextStep: '门禁测试下一步',
      owner: '林舟',
      source: 'ev-gate-1',
      checkedAt: '2026-12-13T12:12:00.000Z',
    });

    // 1. Wrong boardKey
    let st = await env.currentState(recordId, aCtx);
    const rBadKey = await env.call('board_progress', {
      boardKey: '0000000000000000',
      expectedSeq: st.seq,
      project: '北岸订单',
      event: validEv(st.recordVersion, 'greq3'),
    }, aCtx);
    assert.equal(rBadKey.ok, false, 'wrong boardKey must fail');

    // 2. Stale expectedSeq
    const rBadSeq = await env.call('board_progress', {
      boardKey,
      expectedSeq: Math.max(0, st.seq - 1),
      project: '北岸订单',
      event: validEv(st.recordVersion, 'greq4'),
    }, aCtx);
    assert.equal(rBadSeq.ok, false, 'stale expectedSeq must fail');

    // 3. Wrong recordId
    const rBadRecId = await env.call('board_progress', {
      boardKey,
      expectedSeq: st.seq,
      project: '北岸订单',
      event: { ...validEv(st.recordVersion, 'greq5'), recordId: targets.conclusionId },
    }, aCtx);
    assert.equal(rBadRecId.ok, false, 'mismatched recordId must fail');

    // 4. Stale recordVersion
    const rBadRecVer = await env.call('board_progress', {
      boardKey,
      expectedSeq: st.seq,
      project: '北岸订单',
      event: validEv(st.recordVersion + 5, 'greq6'),
    }, aCtx);
    assert.equal(rBadRecVer.ok, false, 'mismatched recordVersion must fail');
    assert.equal((await env.call('board_open', {}, aCtx)).seq, st.seq);

    // 5. Active user editing managed element via board_sync_view
    await env.call('board_sync_view', {
      expectedSession: ctxUser,
      viewContext: { selected: [recordId], selection: [recordId], viewport: { x: 0, y: 0, w: 1200, h: 800 }, editing: recordId, edits: 1 },
    }, uCtx);
    const rEditing = await env.call('board_progress', {
      boardKey,
      expectedSeq: st.seq,
      project: '北岸订单',
      event: validEv(st.recordVersion, 'greq7'),
    }, aCtx);
    assert.equal(rEditing.ok, false, 'active user editing managed block must reject event');
    await env.call('board_sync_view', {
      expectedSession: ctxUser,
      viewContext: { selected: [], selection: [], viewport: { x: 0, y: 0, w: 1200, h: 800 }, editing: null, edits: 2 },
    }, uCtx);

    // 6. Locked managed element
    const concDoc = await env.getDoc(targets.conclusionId, aCtx);
    const locked = await env.call('board_page_commit', {
      expectedSession: ctxUser,
      writes: [{ op: 'update', collection: 'elements', doc_id: targets.conclusionId, if_version: concDoc.version, data: { locked: true } }],
    }, uCtx);
    assert.equal(locked.ok, true);
    st = await env.currentState(recordId, aCtx);
    const rLocked = await env.call('board_progress', {
      boardKey,
      expectedSeq: st.seq,
      project: '北岸订单',
      event: validEv(st.recordVersion, 'greq8'),
    }, aCtx);
    assert.equal(rLocked.ok, false, 'locked managed element must reject event');
    assert.equal((await env.call('board_open', {}, aCtx)).seq, st.seq);

    // Unlock conclusionId -> positive control: event succeeds before manual edit
    const unlocked = await env.call('board_page_commit', {
      expectedSession: ctxUser,
      writes: [{ op: 'update', collection: 'elements', doc_id: targets.conclusionId, if_version: locked.versions[`elements/${targets.conclusionId}`], data: { locked: false } }],
    }, uCtx);
    assert.equal(unlocked.ok, true);
    st = await env.currentState(recordId, aCtx);
    const rUnlockedOk = await env.call('board_progress', {
      boardKey,
      expectedSeq: st.seq,
      project: '北岸订单',
      event: validEv(st.recordVersion, 'greq8ok'),
    }, aCtx);
    assert.equal(rUnlockedOk.ok, true, `valid event after unlocking must succeed: ${JSON.stringify(rUnlockedOk)}`);

    // 7. User manual edit on managed conclusion -> MUST reject even with fresh seq & recordVersion, preserving manual text
    const manualText = '用户亲手改写的首屏结论';
    const concAfterOk = await env.getDoc(targets.conclusionId, aCtx);
    const edited = await env.call('board_page_commit', {
      expectedSession: ctxUser,
      writes: [{ op: 'update', collection: 'elements', doc_id: targets.conclusionId, if_version: concAfterOk.version, data: { text: manualText } }],
    }, uCtx);
    assert.equal(edited.ok, true);
    st = await env.currentState(recordId, aCtx);
    const rModified = await env.call('board_progress', {
      boardKey,
      expectedSeq: st.seq,
      project: '北岸订单',
      event: validEv(st.recordVersion, 'greq9'),
    }, aCtx);
    assert.equal(rModified.ok, false, 'manually edited managed zone must reject event');
    assert.equal((await env.getDoc(targets.conclusionId, aCtx)).data.text, manualText, 'manual edit must never be overwritten');
    assert.equal((await env.call('board_open', {}, aCtx)).seq, st.seq);
  }

  // (d) Same-zone duplicate "当前记录" -> ambiguity MUST reject event
  {
    const env = makeEnv(t);
    const aCtx = env.ctxFor(ctxA);
    const uCtx = env.ctxFor(ctxUser);
    const zone = await env.initBoundZone(aCtx);
    const container = (await env.getDoc(zone.targets.containerId, aCtx)).data;
    const dupRes = await env.call('board_page_commit', {
      expectedSession: ctxUser,
      writes: [{
        op: 'set', collection: 'elements', doc_id: 'e555',
        data: {
          type: 'text',
          x: container.x + 24,
          y: container.y + 40,
          wrap: 400,
          text: '**当前记录**\n目标：同区冲突记录\n规格版本：r4.0\n阶段：分批做\n结论：冲突\n下一步：人工确认\n负责人：林舟\n待定：无',
        },
      }],
    }, uCtx);
    assert.equal(dupRes.ok, true);
    const st = await env.currentState(zone.recordId, aCtx);
    const rAmb = await env.call('board_progress', {
      boardKey: zone.boardKey,
      expectedSeq: st.seq,
      project: '北岸订单',
      event: {
        requestId: 'greq10',
        itemId: 'gitem10',
        recordId: zone.recordId,
        recordVersion: st.recordVersion,
        kind: 'delivered',
        title: '同区歧义',
        nextStep: '应当拒写',
        owner: '林舟',
        source: 'ev-amb-1',
        checkedAt: '2026-12-13T12:15:00.000Z',
      },
    }, aCtx);
    assert.equal(rAmb.ok, false, 'same-zone duplicate current record must reject event');
    assert.equal((await env.call('board_open', {}, aCtx)).seq, st.seq);
  }
});

// ===== 5. Unrelated Changes & Concurrent Event Writes =====

test('M10 Unrelated changes & concurrency: unrelated edits do not break managed zone; racing events never overwrite each other', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const ctxB = env.ctxFor('sess-b');
  const ctxUser = env.ctxFor('sess-user');

  const zone = await env.initBoundZone(ctxA);
  const { boardKey, recordId } = zone;
  const seqBeforeUnrelated = zone.seq;

  // User adds an unrelated note shape outside the progress zone
  const noteRes = await env.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e777', data: { type: 'shape', kind: 'rect', x: 2200, y: 120, w: 180, h: 120, color: 'yellow', text: '无关便利贴' } }],
  }, ctxUser);
  assert.equal(noteRes.ok, true);

  // Stale expectedSeq before unrelated change must be rejected
  const staleRes = await env.call('board_progress', {
    boardKey,
    expectedSeq: seqBeforeUnrelated,
    project: '北岸订单',
    event: {
      requestId: 'creq0',
      itemId: 'citem0',
      recordId,
      recordVersion: zone.recordVersion,
      kind: 'delivered',
      title: '过期序号',
      nextStep: '必须拒绝',
      owner: '林舟',
      source: 'ev-stale-0',
      checkedAt: '2026-12-13T13:00:00.000Z',
    },
  }, ctxA);
  assert.equal(staleRes.ok, false, 'stale expectedSeq after unrelated change must fail');

  // Fresh expectedSeq with unchanged recordVersion succeeds and preserves unrelated note
  const st = await env.currentState(recordId, ctxA);
  const evA = {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'creq1',
      itemId: 'citem1',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'delivered',
      title: '并发项甲',
      nextStep: '验证并发项甲',
      owner: '林舟',
      source: 'ev-conc-1',
      checkedAt: '2026-12-13T13:01:00.000Z',
    },
  };
  const evB = {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'creq2',
      itemId: 'citem2',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'blocked',
      title: '并发项乙',
      nextStep: '等待并发项乙解除',
      owner: '陈雨',
      source: 'ev-conc-2',
      checkedAt: '2026-12-13T13:02:00.000Z',
    },
  };

  // Race two distinct sessions on the exact same expectedSeq & recordVersion
  const [resA, resB] = await Promise.all([
    env.call('board_progress', evA, ctxA),
    env.call('board_progress', evB, ctxB),
  ]);
  const okCount = [resA, resB].filter(r => r.ok).length;
  assert.equal(okCount, 1, `exactly one concurrent writer may win, got resA=${JSON.stringify(resA)} resB=${JSON.stringify(resB)}`);
  assert.equal((await env.getDoc('e777', ctxA)).data.text, '无关便利贴', 'unrelated sticky note must stay intact');

  // Loser re-reads latest seq & recordVersion and retries -> BOTH items must coexist in handoff.progressEvents
  const loserArgs = resA.ok ? evB : evA;
  const loserCtx = resA.ok ? ctxB : ctxA;
  const stAfterRace = await env.currentState(recordId, loserCtx);
  const retryRes = await env.call('board_progress', {
    ...loserArgs,
    expectedSeq: stAfterRace.seq,
    event: { ...loserArgs.event, recordVersion: stAfterRace.recordVersion },
  }, loserCtx);
  assert.equal(retryRes.ok, true, `loser retry failed: ${JSON.stringify(retryRes)}`);

  const ho = await env.call('board_read', { op: 'handoff' }, ctxA);
  assert.equal(findProgressEvent(ho, 'citem1')?.kind, 'delivered');
  assert.equal(findProgressEvent(ho, 'citem2')?.kind, 'blocked');
});

// ===== 6. Dry-Run, 3x Idempotent Replay, Old-Replay Non-Rollback, Same-ID Mutation, Semantic No-op, & Bounded Capacity =====

test('M10 Dry-run, 3x replay, non-rollback, same-requestId mutation rejection, semantic no-op, and bounded capacity without silent dedupe eviction', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const zone = await env.initBoundZone(ctxA);
  const { boardKey, recordId } = zone;

  const mdPath = path.join(env.rawFake.workdir, 'docs/board.md');
  const mdBeforePreview = fs.readFileSync(mdPath, 'utf8');

  // 1) dryRun: true -> preview without writing board/md or consuming requestId
  const st0 = await env.currentState(recordId, ctxA);
  const ev1 = {
    requestId: 'rreq1',
    itemId: 'ritem1',
    recordId,
    recordVersion: st0.recordVersion,
    kind: 'delivered',
    title: '重放验证',
    nextStep: '等待重放与验收',
    owner: '林舟',
    source: 'ev-rep-1',
    checkedAt: '2026-12-13T14:00:00.000Z',
  };
  const preview = await env.call('board_progress', {
    boardKey,
    expectedSeq: st0.seq,
    project: '北岸订单',
    dryRun: true,
    event: ev1,
  }, ctxA);
  assert.equal(preview.ok, true, `dryRun preview failed: ${JSON.stringify(preview)}`);
  assert.equal(preview.dryRun, true);
  assert.equal((await env.call('board_open', {}, ctxA)).seq, st0.seq, 'dryRun must NOT write board');
  assert.equal(fs.readFileSync(mdPath, 'utf8'), mdBeforePreview, 'dryRun must NOT overwrite docs/board.md');

  // 2) Replay the exact same request 3 times -> writes ONLY ONCE
  const payload1 = { boardKey, expectedSeq: st0.seq, project: '北岸订单', event: ev1 };
  const commit1 = await env.call('board_progress', payload1, ctxA);
  assert.equal(commit1.ok, true, `first real commit failed: ${JSON.stringify(commit1)}`);
  const seqAfter1 = (await env.call('board_open', {}, ctxA)).seq;
  assert.ok(seqAfter1 > st0.seq);

  const replay2 = await env.call('board_progress', payload1, ctxA);
  assert.equal(replay2.ok, true, `second replay should succeed idempotently: ${JSON.stringify(replay2)}`);
  assert.equal((await env.call('board_open', {}, ctxA)).seq, seqAfter1, 'second replay must NOT write board');

  const replay3 = await env.call('board_progress', payload1, ctxA);
  assert.equal(replay3.ok, true, `third replay should succeed idempotently: ${JSON.stringify(replay3)}`);
  assert.equal((await env.call('board_open', {}, ctxA)).seq, seqAfter1, 'third replay must NOT write board');

  // 3) Advance item1 to passed (rreq2)
  const st1 = await env.currentState(recordId, ctxA);
  const ev2 = {
    requestId: 'rreq2',
    itemId: 'ritem1',
    recordId,
    recordVersion: st1.recordVersion,
    kind: 'passed',
    title: '重放验证',
    nextStep: '准备进入收尾',
    owner: '林舟',
    source: 'ev-rep-2',
    checkedAt: '2026-12-13T14:05:00.000Z',
    version: '0.10.0',
    scope: '重放与防回滚',
  };
  const commit2 = await env.call('board_progress', {
    boardKey,
    expectedSeq: st1.seq,
    project: '北岸订单',
    event: ev2,
  }, ctxA);
  assert.equal(commit2.ok, true, `second distinct commit failed: ${JSON.stringify(commit2)}`);
  const seqAfter2 = (await env.call('board_open', {}, ctxA)).seq;
  assert.ok(seqAfter2 > seqAfter1);

  // 4) Replay OLD request rreq1 (delivered) -> MUST NOT roll back item1 from passed to delivered, and MUST NOT write
  const oldReplay = await env.call('board_progress', payload1, ctxA);
  assert.equal(oldReplay.ok, true, `replaying old completed request should return idempotent receipt: ${JSON.stringify(oldReplay)}`);
  assert.equal((await env.call('board_open', {}, ctxA)).seq, seqAfter2, 'old request replay must NOT write board');
  assert.equal(findProgressEvent(await env.call('board_read', { op: 'handoff' }, ctxA), 'ritem1')?.kind, 'passed', 'old request replay MUST NOT roll back newer passed state');

  // 5) Same requestId with mutated payload -> MUST reject with zero writes
  const st2 = await env.currentState(recordId, ctxA);
  const mutatedSameId = await env.call('board_progress', {
    boardKey,
    expectedSeq: st2.seq,
    project: '北岸订单',
    event: { ...ev1, recordVersion: st2.recordVersion, kind: 'blocked', title: '篡改同号' },
  }, ctxA);
  assert.equal(mutatedSameId.ok, false, 'mutating payload under existing requestId MUST be rejected');
  assert.equal((await env.call('board_open', {}, ctxA)).seq, seqAfter2);
  assert.equal(findProgressEvent(await env.call('board_read', { op: 'handoff' }, ctxA), 'ritem1')?.kind, 'passed');

  // 6) Semantic no-op: new requestId + new checkedAt, all substantive fields identical to ev2 -> NO board write
  const noopRes = await env.call('board_progress', {
    boardKey,
    expectedSeq: st2.seq,
    project: '北岸订单',
    event: {
      ...ev2,
      requestId: 'rreq3',
      recordVersion: st2.recordVersion,
      checkedAt: '2026-12-13T14:20:00.000Z',
    },
  }, ctxA);
  assert.equal(noopRes.ok, true, `semantic no-op should succeed cleanly: ${JSON.stringify(noopRes)}`);
  assert.equal((await env.call('board_open', {}, ctxA)).seq, seqAfter2, 'changing only checkedAt/requestId must NOT write board');

  // 7) Bounded capacity: keep sending distinct items/requests -> must eventually reject cleanly,
  // and earliest requestId (capreq1) MUST STILL reject mutation (no silent eviction of dedupe receipts)
  const capEnv = makeEnv(t);
  const capCtx = capEnv.ctxFor('sess-cap');
  const capZone = await capEnv.initBoundZone(capCtx, { project: '容量测试' });
  let firstCapEvent = null;
  let rejectedAt = null;
  const MAX_PROBE = 260;

  for (let i = 1; i <= MAX_PROBE; i++) {
    const cur = await capEnv.currentState(capZone.recordId, capCtx);
    const sec = String(i % 60).padStart(2, '0');
    const min = String(Math.floor(i / 60)).padStart(2, '0');
    const ev = {
      requestId: `capreq${i}`,
      itemId: `capitem${i}`,
      recordId: capZone.recordId,
      recordVersion: cur.recordVersion,
      kind: i % 2 === 0 ? 'blocked' : 'delivered',
      title: `容量项${i}`,
      nextStep: `处理容量测试第 ${i} 项`,
      owner: '林舟',
      source: `ev-cap-${i}`,
      checkedAt: `2026-12-13T15:${min}:${sec}.000Z`,
    };
    if (i === 1) firstCapEvent = ev;
    const res = await capEnv.call('board_progress', {
      boardKey: capZone.boardKey,
      expectedSeq: cur.seq,
      project: '容量测试',
      event: ev,
    }, capCtx);
    if (!res.ok) {
      rejectedAt = i;
      break;
    }
  }
  assert.ok(rejectedAt !== null && rejectedAt > 1, `bounded capacity must reject before ${MAX_PROBE} items/receipts (got rejectedAt=${rejectedAt})`);

  // Verify dedupe receipt for capreq1 was NOT silently dropped when capacity was reached
  const curFull = await capEnv.currentState(capZone.recordId, capCtx);
  const reuseOldId = await capEnv.call('board_progress', {
    boardKey: capZone.boardKey,
    expectedSeq: curFull.seq,
    project: '容量测试',
    event: { ...firstCapEvent, recordVersion: curFull.recordVersion, title: '篡改首号', nextStep: '篡改内容' },
  }, capCtx);
  assert.equal(reuseOldId.ok, false, 'earliest requestId must remain protected against mutation (no silent dedupe eviction)');
  assert.equal((await capEnv.call('board_open', {}, capCtx)).seq, curFull.seq);
});

// ===== 7. Snapshot Failure Feedback & syncOnly Recovery =====

test('M10 Snapshot failure & syncOnly recovery: reports board updated on md write failure, retries snapshot only without writing board/comments or advancing cursors', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const ctxUser = env.ctxFor('sess-user');
  const ctxReader = env.ctxFor('sess-reader');

  const zone = await env.initBoundZone(ctxA);
  const { boardKey, recordId } = zone;
  const mdPath = path.join(env.rawFake.workdir, 'docs/board.md');
  assert.ok(fs.existsSync(mdPath), 'initial docs/board.md should exist');

  // Create a comment and set reader's changes cursor before event
  const cRes = await env.call('board_page_comment', {
    expectedSession: 'sess-user',
    action: 'create',
    on: recordId,
    at: { x: 60, y: 160 },
    text: '快照恢复前评论',
  }, ctxUser);
  assert.equal(cRes.ok, true);
  const cId = cRes.thread_id;
  const cVerBefore = (await env.getDoc(cId, ctxA, 'comments')).version;

  const initRead = await env.call('board_read', { op: 'changes', sinceSeq: 0 }, ctxReader);
  assert.equal(initRead.ok, true);
  const mdBeforeFail = fs.readFileSync(mdPath, 'utf8');

  // Force snapshot write failure while DB write succeeds
  env.setFailMdWrites(true);
  const st = await env.currentState(recordId, ctxA);
  const rEv = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'sreq1',
      itemId: 'snap1',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'delivered',
      title: '快照恢复',
      nextStep: '单独重试快照同步',
      owner: '林舟',
      source: 'ev-snap-1',
      checkedAt: '2026-12-13T16:00:00.000Z',
    },
  }, ctxA);

  assert.equal(rEv.ok, true, `event commit should still succeed when only snapshot write fails: ${JSON.stringify(rEv)}`);
  const seqAfterEv = (await env.call('board_open', {}, ctxA)).seq;
  assert.ok(seqAfterEv > st.seq, 'board must be updated even when snapshot fails');
  assert.notEqual(rEv.mdSync, 'written', `snapshot failure must be explicitly reported, got ${JSON.stringify(rEv)}`);
  assert.equal(fs.readFileSync(mdPath, 'utf8'), mdBeforeFail, 'docs/board.md remains stale while fs write fails');

  // Restore fs writes and run syncOnly: true
  env.setFailMdWrites(false);

  // Negative syncOnly checks: wrong boardKey, stale expectedSeq, or mixing event with syncOnly
  const badSyncKey = await env.call('board_progress', {
    boardKey: '0000000000000000',
    expectedSeq: seqAfterEv,
    project: '北岸订单',
    syncOnly: true,
  }, ctxA);
  assert.equal(badSyncKey.ok, false, 'syncOnly with wrong boardKey must fail');

  const badSyncSeq = await env.call('board_progress', {
    boardKey,
    expectedSeq: Math.max(0, seqAfterEv - 1),
    project: '北岸订单',
    syncOnly: true,
  }, ctxA);
  assert.equal(badSyncSeq.ok, false, 'syncOnly with stale expectedSeq must fail');

  const badSyncMix = await env.call('board_progress', {
    boardKey,
    expectedSeq: seqAfterEv,
    project: '北岸订单',
    syncOnly: true,
    event: {
      requestId: 'sreq2',
      itemId: 'snap1',
      recordId,
      recordVersion: (await env.getDoc(recordId, ctxA)).version,
      kind: 'review',
      title: '禁止混传',
      nextStep: '不得同时传 event 和 syncOnly',
      owner: '林舟',
      source: 'ev-snap-2',
      checkedAt: '2026-12-13T16:01:00.000Z',
    },
  }, ctxA);
  assert.equal(badSyncMix.ok, false, 'syncOnly combined with event must fail');
  assert.equal((await env.call('board_open', {}, ctxA)).seq, seqAfterEv);

  // Valid syncOnly: true -> rewrites docs/board.md ONLY, ZERO board writes, ZERO comment edits, ZERO cursor advance
  const syncRes = await env.call('board_progress', {
    boardKey,
    expectedSeq: seqAfterEv,
    project: '北岸订单',
    syncOnly: true,
  }, ctxReader);
  assert.equal(syncRes.ok, true, `syncOnly retry failed: ${JSON.stringify(syncRes)}`);
  assert.equal(syncRes.mdSync, 'written', `syncOnly should report mdSync=written, got ${JSON.stringify(syncRes)}`);
  assert.equal((await env.call('board_open', {}, ctxA)).seq, seqAfterEv, 'syncOnly MUST NOT write board or advance seq');
  assert.equal((await env.getDoc(cId, ctxA, 'comments')).version, cVerBefore, 'syncOnly MUST NOT touch comments');

  const mdAfterSync = fs.readFileSync(mdPath, 'utf8');
  assert.match(mdAfterSync, new RegExp(`seq=${seqAfterEv}`), `synced docs/board.md must reflect seq=${seqAfterEv}`);
  assert.match(mdAfterSync, /快照恢复/, 'synced docs/board.md must reflect updated event content');

  // Verify ctxReader's changes cursor was NOT advanced by syncOnly
  const unreadChanges = await env.call('board_read', { op: 'changes' }, ctxReader);
  assert.equal(unreadChanges.ok, true);
  assert.ok(unreadChanges.changes.some(c => c.seq === seqAfterEv), 'syncOnly MUST NOT consume/advance changes cursor');
});

// ===== 8. Round-2 Review Blockers (B1–B5) & Three Review Suggestions =====

test('M10 B1 regression: any session actively editing a managed block protects event, ordinary update, and acceptCurrent even after another session reports idle', async t => {
  const env = makeEnv(t);
  const ctxEditor = env.ctxFor('sess-editor');
  const ctxIdle = env.ctxFor('sess-idle');
  const ctxAgent = env.ctxFor('sess-agent');

  const zone = await env.initBoundZone(ctxAgent);
  const { boardKey, targets, recordId } = zone;

  const syncView = async (sessionId, editing) => {
    const sel = editing ? [editing] : [];
    const res = await env.call('board_sync_view', {
      expectedSession: sessionId,
      viewContext: { selected: sel, selection: sel, viewport: { x: 0, y: 0, w: 1200, h: 800 }, editing, edits: 1 },
    }, env.ctxFor(sessionId));
    assert.equal(res.ok, true, `board_sync_view failed: ${JSON.stringify(res)}`);
  };

  // Session A edits managed recordId; Session B later reports idle (editing: null)
  await syncView('sess-editor', recordId);
  await syncView('sess-idle', null);

  const st0 = await env.currentState(recordId, ctxAgent);

  // 1) Event path MUST reject with USER_EDIT_CONFLICT and zero writes
  const rEventBlocked = await env.call('board_progress', {
    boardKey,
    expectedSeq: st0.seq,
    project: '北岸订单',
    event: {
      requestId: 'b1req1',
      itemId: 'b1item1',
      recordId,
      recordVersion: st0.recordVersion,
      kind: 'delivered',
      title: '多会话保护',
      nextStep: '等待编辑结束',
      owner: '林舟',
      source: 'ev-b1-1',
      checkedAt: '2026-12-13T17:00:00.000Z',
    },
  }, ctxAgent);
  assert.equal(rEventBlocked.ok, false, `B1: event must reject while another session edits managed block, got ${JSON.stringify(rEventBlocked)}`);
  assert.equal(rEventBlocked.errorCode, 'USER_EDIT_CONFLICT');
  assert.equal((await env.call('board_open', {}, ctxAgent)).seq, st0.seq);

  // 2) Ordinary board_progress update MUST ALSO reject while session A edits and session B is idle
  const rOrdinaryBlocked = await env.call('board_progress', env.baseProgress(boardKey, st0.seq, {
    conclusion: '普通更新也应被拦',
  }), ctxAgent);
  assert.equal(rOrdinaryBlocked.ok, false, `B1: ordinary board_progress update must reject while another session edits, got ${JSON.stringify(rOrdinaryBlocked)}`);
  assert.equal(rOrdinaryBlocked.errorCode, 'USER_EDIT_CONFLICT');
  assert.equal((await env.call('board_open', {}, ctxAgent)).seq, st0.seq);

  // 3) acceptCurrent (dryRun preview) MUST ALSO reject when another session edits a managed block after manual edit
  await syncView('sess-editor', null);
  const concDoc = await env.getDoc(targets.conclusionId, ctxAgent);
  const manualEdit = await env.call('board_page_commit', {
    expectedSession: 'sess-editor',
    writes: [{ op: 'update', collection: 'elements', doc_id: targets.conclusionId, if_version: concDoc.version, data: { text: '人工手改待采纳' } }],
  }, ctxEditor);
  assert.equal(manualEdit.ok, true);

  await syncView('sess-editor', targets.conclusionId);
  await syncView('sess-idle', null);
  const stMod = await env.currentState(recordId, ctxAgent);
  const rAcceptBlocked = await env.call('board_progress', {
    boardKey,
    expectedSeq: stMod.seq,
    project: '北岸订单',
    adoptRecordId: recordId,
    acceptCurrent: true,
    dryRun: true,
  }, ctxAgent);
  assert.equal(rAcceptBlocked.ok, false, `B1: acceptCurrent must reject while another session edits managed block, got ${JSON.stringify(rAcceptBlocked)}`);
  assert.equal(rAcceptBlocked.errorCode, 'USER_EDIT_CONFLICT');

  // 4) Positive counterpart: once editor clears editing, acceptCurrent & event both succeed cleanly
  await syncView('sess-editor', null);
  const previewOk = await env.call('board_progress', {
    boardKey,
    expectedSeq: stMod.seq,
    project: '北岸订单',
    adoptRecordId: recordId,
    acceptCurrent: true,
    dryRun: true,
  }, ctxAgent);
  assert.equal(previewOk.ok, true, `acceptCurrent preview should succeed after editor stops editing: ${JSON.stringify(previewOk)}`);
  const acceptCommit = await env.call('board_progress', {
    boardKey,
    expectedSeq: stMod.seq,
    project: '北岸订单',
    adoptRecordId: recordId,
    acceptCurrent: true,
    previewToken: previewOk.previewToken,
  }, ctxAgent);
  assert.equal(acceptCommit.ok, true, `acceptCurrent commit should succeed: ${JSON.stringify(acceptCommit)}`);

  const stClean = await env.currentState(recordId, ctxAgent);
  const rEventOk = await env.call('board_progress', {
    boardKey,
    expectedSeq: stClean.seq,
    project: '北岸订单',
    event: {
      requestId: 'b1req2',
      itemId: 'b1item1',
      recordId,
      recordVersion: stClean.recordVersion,
      kind: 'delivered',
      title: '多会话保护',
      nextStep: '编辑结束后正常更新',
      owner: '林舟',
      source: 'ev-b1-2',
      checkedAt: '2026-12-13T17:01:00.000Z',
    },
  }, ctxAgent);
  assert.equal(rEventOk.ok, true, `event should succeed after editor clears editing: ${JSON.stringify(rEventOk)}`);
  assert.ok(rEventOk.seq > stClean.seq);
});

test('M10 B2 regression: open blocker persists across review/delivered/passed with source/time/unblock details and blocker-first priority until explicit unblocked', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const zone = await env.initBoundZone(ctxA);
  const { boardKey, recordId } = zone;

  // 1) Block item1 with specific source, checkedAt, and unblock condition (nextStep)
  let st = await env.currentState(recordId, ctxA);
  const rBlk = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'b2req1',
      itemId: 'b2item1',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'blocked',
      title: '订单核验',
      nextStep: '等待上游补发脱敏样本',
      owner: '林舟',
      source: 'blk-src-01',
      checkedAt: '2026-12-13T17:10:00.000Z',
    },
  }, ctxA);
  assert.equal(rBlk.ok, true, JSON.stringify(rBlk));

  // 2) Submit review on the SAME item without unblocked -> MUST retain openBlocker + source/time/unblock condition
  st = await env.currentState(recordId, ctxA);
  const rRev = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'b2req2',
      itemId: 'b2item1',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'review',
      title: '订单核验',
      nextStep: '复核中间日志',
      owner: '林舟',
      source: 'rev-src-02',
      checkedAt: '2026-12-13T17:11:00.000Z',
    },
  }, ctxA);
  assert.equal(rRev.ok, true, JSON.stringify(rRev));

  const hoAfterRev = await env.call('board_read', { op: 'handoff' }, ctxA);
  const evAfterRev = findProgressEvent(hoAfterRev, 'b2item1');
  assert.equal(evAfterRev?.kind, 'review');
  assert.equal(evAfterRev?.openBlocker, true, `B2: review must NOT clear openBlocker, got ${JSON.stringify(evAfterRev)}`);
  const revBlob = JSON.stringify(evAfterRev);
  assert.ok(revBlob.includes('blk-src-01'), `B2: blocker source must be preserved after review: ${revBlob}`);
  assert.ok(revBlob.includes('2026-12-13T17:10:00.000Z'), `B2: blocker timestamp must be preserved after review: ${revBlob}`);
  assert.ok(revBlob.includes('等待上游补发脱敏样本'), `B2: blocker unblock condition must be preserved after review: ${revBlob}`);

  // 3) Submit passed on the SAME blocked item -> MUST NOT silently clear openBlocker (either rejected or keeps openBlocker=true)
  st = await env.currentState(recordId, ctxA);
  const rPassWhileBlocked = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'b2req3',
      itemId: 'b2item1',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'passed',
      title: '订单核验',
      nextStep: '等待确认解除阻塞',
      owner: '林舟',
      source: 'pass-src-03',
      checkedAt: '2026-12-13T17:12:00.000Z',
      version: '0.10.0',
      scope: '局部逻辑核验',
    },
  }, ctxA);
  const hoAfterPass = await env.call('board_read', { op: 'handoff' }, ctxA);
  const evAfterPass = findProgressEvent(hoAfterPass, 'b2item1');
  assert.equal(evAfterPass?.openBlocker, true, `B2: passed must NOT clear openBlocker without explicit unblocked (res=${JSON.stringify(rPassWhileBlocked)}, ev=${JSON.stringify(evAfterPass)})`);

  // 4) Add 4 newer non-blocked items -> b2item1 (still openBlocker) must remain prioritized in handoff AND on board record
  for (let i = 2; i <= 5; i++) {
    st = await env.currentState(recordId, ctxA);
    const rOther = await env.call('board_progress', {
      boardKey,
      expectedSeq: st.seq,
      project: '北岸订单',
      event: {
        requestId: `b2reqO${i}`,
        itemId: `b2item${i}`,
        recordId,
        recordVersion: st.recordVersion,
        kind: 'delivered',
        title: `常规项${i}`,
        nextStep: `常规推进第${i}项`,
        owner: '林舟',
        source: `ev-norm-${i}`,
        checkedAt: `2026-12-13T17:1${i + 1}:00.000Z`,
      },
    }, ctxA);
    assert.equal(rOther.ok, true, JSON.stringify(rOther));
  }

  const hoPrioritized = await env.call('board_read', { op: 'handoff' }, ctxA);
  assert.equal(hoPrioritized.progressEvents[0]?.itemId, 'b2item1', `B2: unresolved blocker item must sort first in handoff.progressEvents, got ${JSON.stringify(hoPrioritized.progressEvents.map(e => ({ id: e.itemId, kind: e.kind, open: e.openBlocker })))}`);
  const recText = (await env.getDoc(recordId, ctxA)).data.text;
  assert.match(recText, /订单核验/, `B2: unresolved blocker item must stay visible on board record despite 4 newer non-blocked items: ${recText}`);

  // 5) Positive counterpart: explicit unblocked clears openBlocker
  st = await env.currentState(recordId, ctxA);
  const rUnblk = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'b2req9',
      itemId: 'b2item1',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'unblocked',
      title: '订单核验',
      nextStep: '补跑全量订单验证',
      owner: '林舟',
      source: 'unblk-src-09',
      checkedAt: '2026-12-13T17:20:00.000Z',
    },
  }, ctxA);
  assert.equal(rUnblk.ok, true, JSON.stringify(rUnblk));

  const hoCleared = await env.call('board_read', { op: 'handoff' }, ctxA);
  const evCleared = findProgressEvent(hoCleared, 'b2item1');
  assert.equal(evCleared?.kind, 'unblocked');
  assert.notEqual(evCleared?.openBlocker, true, `B2: explicit unblocked must clear openBlocker, got ${JSON.stringify(evCleared)}`);
});

test('M10 B3 regression: stage compares against current global stage — omitted stage stays noop when unchanged, explicit stage restores after another item moved global stage', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const zone = await env.initBoundZone(ctxA, { stage: '分批做' });
  const { boardKey, targets, recordId } = zone;

  // 1) Item 1 explicitly sets stage='总验收'
  let st = await env.currentState(recordId, ctxA);
  const rSetStage = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'b3req1',
      itemId: 'b3item1',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'delivered',
      title: '阶段核验',
      nextStep: '等待总验收复查',
      owner: '林舟',
      source: 'ev-b3-1',
      checkedAt: '2026-12-13T17:30:00.000Z',
      stage: '总验收',
    },
  }, ctxA);
  assert.equal(rSetStage.ok, true, JSON.stringify(rSetStage));
  const seqAfterSet = (await env.call('board_open', {}, ctxA)).seq;
  assert.match((await env.getDoc(recordId, ctxA)).data.text, /阶段：总验收/);

  // 2) Same item, identical substantive facts, new requestId & checkedAt, OMITTING stage -> MUST be noop (zero writes!)
  st = await env.currentState(recordId, ctxA);
  const rOmitStage = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'b3req2',
      itemId: 'b3item1',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'delivered',
      title: '阶段核验',
      nextStep: '等待总验收复查',
      owner: '林舟',
      source: 'ev-b3-1',
      checkedAt: '2026-12-13T17:31:00.000Z',
    },
  }, ctxA);
  assert.equal(rOmitStage.ok, true, JSON.stringify(rOmitStage));
  assert.equal((await env.call('board_open', {}, ctxA)).seq, seqAfterSet, `B3: omitting stage when global stage already matches must NOT write board (res=${JSON.stringify(rOmitStage)})`);
  assert.match((await env.getDoc(recordId, ctxA)).data.text, /阶段：总验收/);

  // 3) Another item (b3item2) changes global stage to '收尾'
  st = await env.currentState(recordId, ctxA);
  const rMoveStage = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'b3req3',
      itemId: 'b3item2',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'delivered',
      title: '收尾归档',
      nextStep: '准备交付清单',
      owner: '林舟',
      source: 'ev-b3-2',
      checkedAt: '2026-12-13T17:32:00.000Z',
      stage: '收尾',
    },
  }, ctxA);
  assert.equal(rMoveStage.ok, true, JSON.stringify(rMoveStage));
  const seqAfterMove = (await env.call('board_open', {}, ctxA)).seq;
  assert.match((await env.getDoc(recordId, ctxA)).data.text, /阶段：收尾/);
  assert.equal((await env.getDoc(targets.stationIds[7], ctxA)).data.color, 'yellow');

  // 4) Re-submit b3item1 with identical b3item1 facts AND EXPLICIT stage='总验收' -> MUST restore global stage (NOT noop!)
  st = await env.currentState(recordId, ctxA);
  const rRestoreStage = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'b3req4',
      itemId: 'b3item1',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'delivered',
      title: '阶段核验',
      nextStep: '等待总验收复查',
      owner: '林舟',
      source: 'ev-b3-1',
      checkedAt: '2026-12-13T17:33:00.000Z',
      stage: '总验收',
    },
  }, ctxA);
  assert.equal(rRestoreStage.ok, true, JSON.stringify(rRestoreStage));
  assert.ok((await env.call('board_open', {}, ctxA)).seq > seqAfterMove, `B3: explicit stage differing from current global stage must commit and restore stage (res=${JSON.stringify(rRestoreStage)})`);
  assert.match((await env.getDoc(recordId, ctxA)).data.text, /阶段：总验收/);
  assert.equal((await env.getDoc(targets.stationIds[6], ctxA)).data.color, 'yellow');
  assert.equal((await env.getDoc(targets.stationIds[7], ctxA)).data.hollow, true);
});

test('M10 B4 regression & snapshot suggestion: metadata-only change syncs snapshot, handles consecutive sync failures, and recovers fallback sidecar docs/board.whiteboard.md', async t => {
  // (a) Metadata-only change (only source changes on non-passed item; element text unchanged) MUST sync docs/board.md & recover on failure
  {
    const env = makeEnv(t);
    const ctxA = env.ctxFor('sess-a');
    const zone = await env.initBoundZone(ctxA);
    const { boardKey, recordId } = zone;
    const mdPath = path.join(env.rawFake.workdir, 'docs/board.md');

    let st = await env.currentState(recordId, ctxA);
    const r1 = await env.call('board_progress', {
      boardKey,
      expectedSeq: st.seq,
      project: '北岸订单',
      event: {
        requestId: 'b4req1',
        itemId: 'b4item1',
        recordId,
        recordVersion: st.recordVersion,
        kind: 'delivered',
        title: '元数据同步',
        nextStep: '检查元数据快照',
        owner: '林舟',
        source: 'ev-meta-1',
        checkedAt: '2026-12-13T17:40:00.000Z',
      },
    }, ctxA);
    assert.equal(r1.ok, true, JSON.stringify(r1));
    assert.equal(r1.mdSync, 'written');

    // Change ONLY source ('ev-meta-1' -> 'ev-meta-2'): board/progress metadata updates & seq advances
    st = await env.currentState(recordId, ctxA);
    const rMeta = await env.call('board_progress', {
      boardKey,
      expectedSeq: st.seq,
      project: '北岸订单',
      event: {
        requestId: 'b4req2',
        itemId: 'b4item1',
        recordId,
        recordVersion: st.recordVersion,
        kind: 'delivered',
        title: '元数据同步',
        nextStep: '检查元数据快照',
        owner: '林舟',
        source: 'ev-meta-2',
        checkedAt: '2026-12-13T17:41:00.000Z',
      },
    }, ctxA);
    assert.equal(rMeta.ok, true, JSON.stringify(rMeta));
    assert.ok(rMeta.seq > st.seq, 'metadata-only source update must advance seq');
    assert.equal(rMeta.mdSync, 'written', `B4: metadata-only change MUST still sync docs/board.md, got ${JSON.stringify(rMeta)}`);
    const mdSeqAfterMeta = Number(fs.readFileSync(mdPath, 'utf8').match(/seq=(\d+)/)?.[1]);
    assert.equal(mdSeqAfterMeta, rMeta.seq, `B4: docs/board.md seq (${mdSeqAfterMeta}) must match board seq (${rMeta.seq})`);

    // Metadata-only change when snapshot write fails + consecutive syncOnly failure + eventual recovery
    env.setFailMdWrites(true);
    st = await env.currentState(recordId, ctxA);
    const rMetaFail = await env.call('board_progress', {
      boardKey,
      expectedSeq: st.seq,
      project: '北岸订单',
      event: {
        requestId: 'b4req3',
        itemId: 'b4item1',
        recordId,
        recordVersion: st.recordVersion,
        kind: 'delivered',
        title: '元数据同步',
        nextStep: '检查元数据快照',
        owner: '林舟',
        source: 'ev-meta-3',
        checkedAt: '2026-12-13T17:42:00.000Z',
      },
    }, ctxA);
    assert.equal(rMetaFail.ok, true, JSON.stringify(rMetaFail));
    assert.ok(rMetaFail.seq > st.seq);
    assert.notEqual(rMetaFail.mdSync, 'written', `B4: metadata-only snapshot failure must explicitly report non-written mdSync, got ${JSON.stringify(rMetaFail)}`);

    // Consecutive syncOnly failure while fs write is still failing
    const rSyncFail = await env.call('board_progress', {
      boardKey,
      expectedSeq: rMetaFail.seq,
      project: '北岸订单',
      syncOnly: true,
    }, ctxA);
    assert.notEqual(rSyncFail.mdSync, 'written', `consecutive syncOnly failure must NOT report written: ${JSON.stringify(rSyncFail)}`);
    assert.equal((await env.call('board_open', {}, ctxA)).seq, rMetaFail.seq);
    assert.equal(Number(fs.readFileSync(mdPath, 'utf8').match(/seq=(\d+)/)?.[1]), rMeta.seq);

    // Restore fs write -> syncOnly recovers snapshot to latest seq with zero board writes
    env.setFailMdWrites(false);
    const rSyncOk = await env.call('board_progress', {
      boardKey,
      expectedSeq: rMetaFail.seq,
      project: '北岸订单',
      syncOnly: true,
    }, ctxA);
    assert.equal(rSyncOk.ok, true, JSON.stringify(rSyncOk));
    assert.equal(rSyncOk.mdSync, 'written');
    assert.equal((await env.call('board_open', {}, ctxA)).seq, rMetaFail.seq);
    assert.equal(Number(fs.readFileSync(mdPath, 'utf8').match(/seq=(\d+)/)?.[1]), rMetaFail.seq);
  }

  // (b) Fallback sidecar snapshot path (docs/board.whiteboard.md) when docs/board.md is user-handwritten
  {
    const env = makeEnv(t);
    const ctxA = env.ctxFor('sess-a');
    const docsDir = path.join(env.rawFake.workdir, 'docs');
    const mainMd = path.join(docsDir, 'board.md');
    const sidecarMd = path.join(docsDir, 'board.whiteboard.md');
    const handWritten = '# 手写白板说明\n\n请勿覆盖此手写文档。\n';
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(mainMd, handWritten, 'utf8');

    const zone = await env.initBoundZone(ctxA);
    assert.equal(fs.readFileSync(mainMd, 'utf8'), handWritten, 'handwritten docs/board.md must stay protected');
    assert.ok(fs.existsSync(sidecarMd), 'fallback docs/board.whiteboard.md must be written');

    env.setFailMdWrites(true);
    const st = await env.currentState(zone.recordId, ctxA);
    const rEv = await env.call('board_progress', {
      boardKey: zone.boardKey,
      expectedSeq: st.seq,
      project: '北岸订单',
      event: {
        requestId: 'b4side1',
        itemId: 'b4sitem1',
        recordId: zone.recordId,
        recordVersion: st.recordVersion,
        kind: 'delivered',
        title: '备用快照',
        nextStep: '恢复备用快照文件',
        owner: '林舟',
        source: 'ev-side-1',
        checkedAt: '2026-12-13T17:45:00.000Z',
      },
    }, ctxA);
    assert.equal(rEv.ok, true, JSON.stringify(rEv));
    assert.ok(!['written', 'sidecar'].includes(rEv.mdSync), `fallback snapshot failure must not report written/sidecar, got ${JSON.stringify(rEv)}`);
    assert.equal(fs.readFileSync(mainMd, 'utf8'), handWritten);

    env.setFailMdWrites(false);
    const rRecover = await env.call('board_progress', {
      boardKey: zone.boardKey,
      expectedSeq: rEv.seq,
      project: '北岸订单',
      syncOnly: true,
    }, ctxA);
    assert.equal(rRecover.ok, true, JSON.stringify(rRecover));
    assert.equal(rRecover.mdSync, 'sidecar');
    assert.equal((await env.call('board_open', {}, ctxA)).seq, rEv.seq);
    assert.equal(fs.readFileSync(mainMd, 'utf8'), handWritten, 'syncOnly must never overwrite handwritten docs/board.md');
    const sidecarContent = fs.readFileSync(sidecarMd, 'utf8');
    assert.match(sidecarContent, new RegExp(`seq=${rEv.seq}`), 'fallback docs/board.whiteboard.md must sync to latest seq');
    assert.match(sidecarContent, /备用快照/);
  }
});

test('M10 B5 regression: passed/failed reject common CN/EN placeholder values while preserving legitimate values', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const zone = await env.initBoundZone(ctxA);
  const { boardKey, recordId } = zone;
  const st0 = await env.currentState(recordId, ctxA);

  const placeholders = [
    ['CN source 未核实', { kind: 'passed', source: '未核实', scope: '订单导出回归', version: '0.10.0' }],
    ['CN scope 待验收', { kind: 'passed', source: 'ev-ok-1', scope: '待验收', version: '0.10.0' }],
    ['CN version 待核实', { kind: 'passed', source: 'ev-ok-2', scope: '订单导出回归', version: '待核实' }],
    ['CN source 待确认', { kind: 'passed', source: '待确认', scope: '订单导出回归', version: '0.10.0' }],
    ['CN scope 未验收', { kind: 'passed', source: 'ev-ok-3', scope: '未验收', version: '0.10.0' }],
    ['CN scope 未测试', { kind: 'passed', source: 'ev-ok-4', scope: '未测试', version: '0.10.0' }],
    ['CN source 未验证', { kind: 'failed', source: '未验证', scope: '订单导出回归', version: '0.10.0' }],
    ['CN version 暂无', { kind: 'failed', source: 'ev-ok-5', scope: '订单导出回归', version: '暂无' }],
    ['CN scope 占位', { kind: 'passed', source: 'ev-ok-6', scope: '占位', version: '0.10.0' }],
    ['EN source TBD', { kind: 'passed', source: 'TBD', scope: '订单导出回归', version: '0.10.0' }],
    ['EN scope todo', { kind: 'passed', source: 'ev-ok-7', scope: 'todo', version: '0.10.0' }],
    ['EN version N/A', { kind: 'passed', source: 'ev-ok-8', scope: '订单导出回归', version: 'N/A' }],
    ['EN source none', { kind: 'failed', source: 'none', scope: '订单导出回归', version: '0.10.0' }],
    ['EN scope unknown', { kind: 'passed', source: 'ev-ok-9', scope: 'unknown', version: '0.10.0' }],
    ['EN source unverified', { kind: 'passed', source: 'unverified', scope: '订单导出回归', version: '0.10.0' }],
    ['EN scope pending', { kind: 'passed', source: 'ev-ok-10', scope: 'pending', version: '0.10.0' }],
    ['EN source placeholder', { kind: 'passed', source: 'placeholder', scope: '订单导出回归', version: '0.10.0' }],
  ];

  let idx = 0;
  for (const [label, patch] of placeholders) {
    idx += 1;
    const res = await env.call('board_progress', {
      boardKey,
      expectedSeq: st0.seq,
      project: '北岸订单',
      event: {
        requestId: `b5bad${idx}`,
        itemId: 'b5item1',
        recordId,
        recordVersion: st0.recordVersion,
        title: '占位拦截',
        nextStep: '等待真实回执',
        owner: '林舟',
        checkedAt: '2026-12-13T17:50:00.000Z',
        ...patch,
      },
    }, ctxA);
    assert.equal(res.ok, false, `B5: placeholder case "${label}" MUST be rejected, got ${JSON.stringify(res)}`);
  }
  assert.equal((await env.call('board_open', {}, ctxA)).seq, st0.seq, 'rejected placeholders must leave seq untouched');

  // Positive counterpart: legitimate real-world values MUST succeed (including real phrases like '无损导出校验')
  const legitCases = [
    { requestId: 'b5ok1', itemId: 'b5item1', kind: 'passed', version: '0.10.0', scope: '无损导出校验', source: 'proof204', checkedAt: '2026-12-13T17:51:00.000Z' },
    { requestId: 'b5ok2', itemId: 'b5item2', kind: 'failed', version: 'v2.1-rc1', scope: '边界异常回归', source: 'ev-verify-2026', checkedAt: '2026-12-13T17:52:00.000Z' },
  ];
  for (const lc of legitCases) {
    const st = await env.currentState(recordId, ctxA);
    const res = await env.call('board_progress', {
      boardKey,
      expectedSeq: st.seq,
      project: '北岸订单',
      event: {
        ...lc,
        recordId,
        recordVersion: st.recordVersion,
        title: '合法回执',
        nextStep: '推进下一步验证',
        owner: '林舟',
      },
    }, ctxA);
    assert.equal(res.ok, true, `B5: legitimate value ${JSON.stringify(lc)} MUST succeed, got ${JSON.stringify(res)}`);
  }
});

test('M10 Suggestion 1: same item continuous updates hit 256-request ceiling cleanly at 257th request while keeping 1st receipt valid', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const zone = await env.initBoundZone(ctxA, { project: '请求上限' });
  const { boardKey, recordId } = zone;

  let firstPayload = null;
  for (let i = 1; i <= 256; i++) {
    const st = await env.currentState(recordId, ctxA);
    const hh = String(10 + Math.floor(i / 3600)).padStart(2, '0');
    const mm = String(Math.floor((i % 3600) / 60)).padStart(2, '0');
    const ss = String(i % 60).padStart(2, '0');
    const payload = {
      boardKey,
      expectedSeq: st.seq,
      project: '请求上限',
      event: {
        requestId: `s1req${i}`,
        itemId: 's1single',
        recordId,
        recordVersion: st.recordVersion,
        kind: i % 2 === 0 ? 'review' : 'delivered',
        title: '单事项压测',
        nextStep: `第${i}轮状态推进`,
        owner: '林舟',
        source: `ev-single-${i}`,
        checkedAt: `2026-12-13T${hh}:${mm}:${ss}.000Z`,
      },
    };
    if (i === 1) firstPayload = payload;
    const res = await env.call('board_progress', payload, ctxA);
    assert.equal(res.ok, true, `request #${i} on single item should succeed, got ${JSON.stringify(res)}`);
  }

  // 257th distinct request on the SAME single item must hit request capacity limit (NOT item limit)
  const st256 = await env.currentState(recordId, ctxA);
  const r257 = await env.call('board_progress', {
    boardKey,
    expectedSeq: st256.seq,
    project: '请求上限',
    event: {
      requestId: 's1req257',
      itemId: 's1single',
      recordId,
      recordVersion: st256.recordVersion,
      kind: 'delivered',
      title: '单事项压测',
      nextStep: '第257轮应被拒绝',
      owner: '林舟',
      source: 'ev-single-257',
      checkedAt: '2026-12-13T11:10:00.000Z',
    },
  }, ctxA);
  assert.equal(r257.ok, false, `257th request must be rejected at request ceiling, got ${JSON.stringify(r257)}`);
  assert.equal(r257.errorCode, 'PROGRESS_CAPACITY_FULL');
  assert.equal(r257.limitReason, 'REQUESTS');
  assert.equal((await env.call('board_open', {}, ctxA)).seq, st256.seq);

  // First receipt s1req1 MUST remain valid for idempotent replay and still block mutation
  const replayFirst = await env.call('board_progress', firstPayload, ctxA);
  assert.equal(replayFirst.ok, true, `1st receipt must still replay idempotently at capacity: ${JSON.stringify(replayFirst)}`);
  assert.equal((await env.call('board_open', {}, ctxA)).seq, st256.seq);

  const mutateFirst = await env.call('board_progress', {
    ...firstPayload,
    expectedSeq: st256.seq,
    event: { ...firstPayload.event, recordVersion: st256.recordVersion, nextStep: '篡改首条请求' },
  }, ctxA);
  assert.equal(mutateFirst.ok, false, 'mutating 1st requestId must still be rejected at capacity');
  assert.equal((await env.call('board_open', {}, ctxA)).seq, st256.seq);
});

test('M10 Suggestion 2: truncated handoff reports omitted count, blocker-first order, and continue.progressEvents reads full item set', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const zone = await env.initBoundZone(ctxA);
  const { boardKey, recordId } = zone;

  // Create 2 early blocked items followed by 16 newer delivered items (total 18)
  const expectedIds = [];
  for (let i = 1; i <= 18; i++) {
    const st = await env.currentState(recordId, ctxA);
    const isBlocker = i <= 2;
    const itemId = isBlocker ? `s2blk${i}` : `s2del${i}`;
    expectedIds.push(itemId);
    const ss = String(i).padStart(2, '0');
    const res = await env.call('board_progress', {
      boardKey,
      expectedSeq: st.seq,
      project: '北岸订单',
      event: {
        requestId: `s2req${i}`,
        itemId,
        recordId,
        recordVersion: st.recordVersion,
        kind: isBlocker ? 'blocked' : 'delivered',
        title: isBlocker ? `阻塞项${i}` : `交付项${i}`,
        nextStep: `处理第${i}项后续核对与验证步骤`,
        owner: '林舟',
        source: `ev-trunc-source-${i}`,
        checkedAt: `2026-12-13T18:00:${ss}.000Z`,
      },
    }, ctxA);
    assert.equal(res.ok, true, JSON.stringify(res));
  }

  const hoTiny = await env.call('board_read', { op: 'handoff', maxBytes: 4096 }, ctxA);
  assert.equal(hoTiny.ok, true);
  assert.ok(Buffer.byteLength(JSON.stringify(hoTiny), 'utf8') <= 4096, 'truncated handoff must stay within 4096 bytes');
  assert.equal(hoTiny.truncated, true, '18 items under 4096 bytes should trigger truncation');
  assert.ok(hoTiny.omitted?.progressEvents > 0, `expected positive omitted.progressEvents, got ${JSON.stringify(hoTiny.omitted)}`);
  assert.equal(hoTiny.progressEvents.length + hoTiny.omitted.progressEvents, 18, 'shown + omitted progressEvents must equal total 18');

  // Unresolved blockers (s2blk1, s2blk2) MUST appear ahead of non-blocked items even though they were created earliest
  const firstTwoIds = hoTiny.progressEvents.slice(0, 2).map(e => e.itemId);
  assert.ok(firstTwoIds.includes('s2blk1') && firstTwoIds.includes('s2blk2'),
    `unresolved blockers must lead truncated progressEvents, got ${JSON.stringify(hoTiny.progressEvents.map(e => ({ id: e.itemId, kind: e.kind })))}`);

  // Follow continue.progressEvents directly via board_read to retrieve complete item set
  assert.ok(hoTiny.continue?.progressEvents && typeof hoTiny.continue.progressEvents === 'object',
    `truncated handoff must provide continue.progressEvents, got ${JSON.stringify(hoTiny.continue)}`);
  const fullDocRes = await env.call('board_read', hoTiny.continue.progressEvents, ctxA);
  assert.equal(fullDocRes.ok, true, `follow-up board_read(continue.progressEvents) failed: ${JSON.stringify(fullDocRes)}`);
  assert.equal(fullDocRes.docs.length, 1);
  const fullText = JSON.stringify(fullDocRes.docs[0].data);
  for (const id of expectedIds) {
    assert.ok(fullText.includes(id), `full board/progress doc must contain ${id}`);
  }
});

test('M10 B3 supplement: omitted stage followed by explicit same global stage is noop (initial and after another item switches stage), while same stage with business change still writes', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const zone = await env.initBoundZone(ctxA, { stage: '分批做' });
  const { boardKey, recordId } = zone;

  // 1) Item 1 first event OMITS stage while global stage is '分批做'
  let st = await env.currentState(recordId, ctxA);
  const r1 = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'b3sreq1',
      itemId: 'b3sitem1',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'delivered',
      title: '省略同阶段',
      nextStep: '核对首批交付物',
      owner: '林舟',
      source: 'ev-b3s-1',
      checkedAt: '2026-12-13T18:10:00.000Z',
    },
  }, ctxA);
  assert.equal(r1.ok, true, JSON.stringify(r1));
  const seq1 = (await env.call('board_open', {}, ctxA)).seq;
  assert.ok(seq1 > st.seq);

  // 2) Same item, identical substantive facts, new requestId & checkedAt, EXPLICIT stage='分批做' (matches global) -> MUST be noop!
  st = await env.currentState(recordId, ctxA);
  const r2 = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'b3sreq2',
      itemId: 'b3sitem1',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'delivered',
      title: '省略同阶段',
      nextStep: '核对首批交付物',
      owner: '林舟',
      source: 'ev-b3s-1',
      checkedAt: '2026-12-13T18:11:00.000Z',
      stage: '分批做',
    },
  }, ctxA);
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal((await env.call('board_open', {}, ctxA)).seq, seq1, `B3 supplement: omitted -> explicit same global stage '分批做' MUST NOT write (res=${JSON.stringify(r2)})`);

  // 3) Another item switches global stage to '总验收'
  st = await env.currentState(recordId, ctxA);
  const rSwitch = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'b3sreq3',
      itemId: 'b3sitem2',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'delivered',
      title: '切换总验收',
      nextStep: '开始总验收核查',
      owner: '林舟',
      source: 'ev-b3s-switch',
      checkedAt: '2026-12-13T18:12:00.000Z',
      stage: '总验收',
    },
  }, ctxA);
  assert.equal(rSwitch.ok, true, JSON.stringify(rSwitch));
  assert.match((await env.getDoc(recordId, ctxA)).data.text, /阶段：总验收/);

  // 4) Item 1 updates business content while OMITTING stage (global stage stays '总验收')
  st = await env.currentState(recordId, ctxA);
  const r4 = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'b3sreq4',
      itemId: 'b3sitem1',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'delivered',
      title: '省略同阶段',
      nextStep: '配合总验收复核',
      owner: '林舟',
      source: 'ev-b3s-2',
      checkedAt: '2026-12-13T18:13:00.000Z',
    },
  }, ctxA);
  assert.equal(r4.ok, true, JSON.stringify(r4));
  const seq4 = (await env.call('board_open', {}, ctxA)).seq;
  assert.ok(seq4 > st.seq);

  // 5) Same item, identical facts as r4, new requestId & checkedAt, EXPLICIT stage='总验收' (matches new global) -> MUST be noop!
  st = await env.currentState(recordId, ctxA);
  const r5 = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'b3sreq5',
      itemId: 'b3sitem1',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'delivered',
      title: '省略同阶段',
      nextStep: '配合总验收复核',
      owner: '林舟',
      source: 'ev-b3s-2',
      checkedAt: '2026-12-13T18:14:00.000Z',
      stage: '总验收',
    },
  }, ctxA);
  assert.equal(r5.ok, true, JSON.stringify(r5));
  assert.equal((await env.call('board_open', {}, ctxA)).seq, seq4, `B3 supplement: after stage switch, omitted -> explicit same global stage '总验收' MUST NOT write (res=${JSON.stringify(r5)})`);

  // 6) Positive counterpart: explicit same global stage '总验收' WITH real business change MUST commit and write
  st = await env.currentState(recordId, ctxA);
  const r6 = await env.call('board_progress', {
    boardKey,
    expectedSeq: st.seq,
    project: '北岸订单',
    event: {
      requestId: 'b3sreq6',
      itemId: 'b3sitem1',
      recordId,
      recordVersion: st.recordVersion,
      kind: 'delivered',
      title: '省略同阶段',
      nextStep: '补齐总验收证据清单',
      owner: '林舟',
      source: 'ev-b3s-3',
      checkedAt: '2026-12-13T18:15:00.000Z',
      stage: '总验收',
    },
  }, ctxA);
  assert.equal(r6.ok, true, JSON.stringify(r6));
  const seq6 = (await env.call('board_open', {}, ctxA)).seq;
  assert.ok(seq6 > seq4, `B3 supplement: same stage with business change MUST write (res=${JSON.stringify(r6)})`);
  const ho6 = await env.call('board_read', { op: 'handoff' }, ctxA);
  const ev6 = findProgressEvent(ho6, 'b3sitem1');
  assert.ok(JSON.stringify(ev6).includes('补齐总验收证据清单'));
  assert.ok(JSON.stringify(ev6).includes('ev-b3s-3'));
  assert.match((await env.getDoc(recordId, ctxA)).data.text, /阶段：总验收/);
});

test('M10 B5 round-2 regression: rejects natural-order/spaced/fullwidth/EN multi-word placeholders in dryRun & commit across version/scope/source and passed/failed, preserves legit values, and allows corrected retry with same requestId', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const zone = await env.initBoundZone(ctxA);
  const { boardKey, recordId } = zone;
  const mdPath = path.join(env.rawFake.workdir, 'docs/board.md');
  const mdBefore = fs.readFileSync(mdPath, 'utf8');
  const st0 = await env.currentState(recordId, ctxA);

  const validBase = {
    version: '0.10.0',
    scope: '订单导出回归',
    source: 'proof204',
  };

  // Cover all 4 categories: (1) combo + per-field natural CN (prefix/suffix field names),
  // (2) spaces/punctuation/fullwidth, (3) EN multi-word placeholders, across both passed & failed
  const badCases = [
    // Exact recheck combo + per-field (both passed and failed)
    ['passed combo 版本待定/范围待定/回执待补', { kind: 'passed', version: '版本待定', scope: '范围待定', source: '回执待补' }],
    ['failed combo 版本待定/范围待定/回执待补', { kind: 'failed', version: '版本待定', scope: '范围待定', source: '回执待补' }],
    ['passed version 版本待定', { kind: 'passed', version: '版本待定' }],
    ['failed version 版本待定', { kind: 'failed', version: '版本待定' }],
    ['passed scope 范围待定', { kind: 'passed', scope: '范围待定' }],
    ['failed scope 范围待定', { kind: 'failed', scope: '范围待定' }],
    ['passed source 回执待补', { kind: 'passed', source: '回执待补' }],
    ['failed source 回执待补', { kind: 'failed', source: '回执待补' }],
    // Additional CN natural word order (field name before & after)
    ['passed scope 验收范围待确认', { kind: 'passed', scope: '验收范围待确认' }],
    ['passed source 回执编号待提供', { kind: 'passed', source: '回执编号待提供' }],
    ['passed source 暂无验收报告', { kind: 'passed', source: '暂无验收报告' }],
    ['passed source 未提供证据', { kind: 'passed', source: '未提供证据' }],
    ['failed source 暂无回执', { kind: 'failed', source: '暂无回执' }],
    ['passed scope 待补充', { kind: 'passed', scope: '待补充' }],
    ['failed version 待核实', { kind: 'failed', version: '待核实' }],
    ['passed version 待定版本', { kind: 'passed', version: '待定版本' }],
    ['passed scope 待确认范围', { kind: 'passed', scope: '待确认范围' }],
    ['failed source 未提供回执', { kind: 'failed', source: '未提供回执' }],
    // Spaces, punctuation, and fullwidth variants
    ['passed version 版本：待定', { kind: 'passed', version: '版本：待定' }],
    ['passed scope 范围 - 待定', { kind: 'passed', scope: '范围 - 待定' }],
    ['passed source 回执： 待补', { kind: 'passed', source: '回执： 待补' }],
    ['passed version （待定）', { kind: 'passed', version: '（待定）' }],
    ['passed version fullwidth ＴＢＤ', { kind: 'passed', version: 'ＴＢＤ' }],
    ['failed source fullwidth Ｎ／Ａ', { kind: 'failed', source: 'Ｎ／Ａ' }],
    // Common English multi-word placeholders
    ['passed version version TBD', { kind: 'passed', version: 'version TBD' }],
    ['failed version version: pending', { kind: 'failed', version: 'version: pending' }],
    ['passed scope scope pending', { kind: 'passed', scope: 'scope pending' }],
    ['failed scope scope TBD', { kind: 'failed', scope: 'scope TBD' }],
    ['passed source receipt pending', { kind: 'passed', source: 'receipt pending' }],
    ['failed source no receipt', { kind: 'failed', source: 'no receipt' }],
    ['passed source evidence missing', { kind: 'passed', source: 'evidence missing' }],
    ['passed scope not verified', { kind: 'passed', scope: 'not verified' }],
  ];

  let idx = 0;
  for (const [label, patch] of badCases) {
    idx += 1;
    const ev = {
      requestId: `b5r2bad${idx}`,
      itemId: 'b5r2item1',
      recordId,
      recordVersion: st0.recordVersion,
      title: '占位复测',
      nextStep: '等待真实回执',
      owner: '林舟',
      checkedAt: '2026-12-13T18:30:00.000Z',
      ...validBase,
      ...patch,
    };

    // Both dryRun preview AND real commit MUST reject with zero writes
    const previewRes = await env.call('board_progress', {
      boardKey,
      expectedSeq: st0.seq,
      project: '北岸订单',
      dryRun: true,
      event: ev,
    }, ctxA);
    assert.equal(previewRes.ok, false, `B5-r2 dryRun "${label}" MUST reject, got ${JSON.stringify(previewRes)}`);

    const commitRes = await env.call('board_progress', {
      boardKey,
      expectedSeq: st0.seq,
      project: '北岸订单',
      event: ev,
    }, ctxA);
    assert.equal(commitRes.ok, false, `B5-r2 commit "${label}" MUST reject, got ${JSON.stringify(commitRes)}`);
  }

  // Zero writes across all dryRun & commit rejections
  assert.equal((await env.call('board_open', {}, ctxA)).seq, st0.seq, 'B5-r2 rejections must leave seq unchanged');
  assert.equal(fs.readFileSync(mdPath, 'utf8'), mdBefore, 'B5-r2 rejections must leave docs/board.md unchanged');

  // Same requestId rejected for placeholder MUST still work once corrected to valid evidence (not burned!)
  const badSameId = await env.call('board_progress', {
    boardKey,
    expectedSeq: st0.seq,
    project: '北岸订单',
    event: {
      requestId: 'b5r2fix1',
      itemId: 'b5r2item1',
      recordId,
      recordVersion: st0.recordVersion,
      kind: 'passed',
      title: '订单核验',
      nextStep: '完成收尾复核',
      owner: '林舟',
      checkedAt: '2026-12-13T18:31:00.000Z',
      version: '版本待定',
      scope: '范围待定',
      source: '回执待补',
    },
  }, ctxA);
  assert.equal(badSameId.ok, false, 'initial placeholder call with b5r2fix1 must reject');
  assert.equal((await env.call('board_open', {}, ctxA)).seq, st0.seq);

  const correctedSameId = await env.call('board_progress', {
    boardKey,
    expectedSeq: st0.seq,
    project: '北岸订单',
    event: {
      requestId: 'b5r2fix1',
      itemId: 'b5r2item1',
      recordId,
      recordVersion: st0.recordVersion,
      kind: 'passed',
      title: '订单核验',
      nextStep: '完成收尾复核',
      owner: '林舟',
      checkedAt: '2026-12-13T18:31:00.000Z',
      version: '0.10.0',
      scope: '订单导出回归',
      source: 'proof204',
    },
  }, ctxA);
  assert.equal(correctedSameId.ok, true, `B5-r2: corrected retry with same requestId b5r2fix1 MUST succeed, got ${JSON.stringify(correctedSameId)}`);
  assert.ok(correctedSameId.seq > st0.seq);
  const hoFixed = await env.call('board_read', { op: 'handoff' }, ctxA);
  assert.equal(findProgressEvent(hoFixed, 'b5r2item1')?.kind, 'passed');

  // Positive legitimate values containing keywords / short real IDs MUST succeed for both passed & failed
  const legitCases = [
    { requestId: 'b5r2ok1', itemId: 'b5r2legit1', kind: 'passed', version: 'v2.0-rc1', scope: '版本对比与回执核验', source: 'receipt-204', checkedAt: '2026-12-13T18:32:00.000Z' },
    { requestId: 'b5r2ok2', itemId: 'b5r2legit2', kind: 'failed', version: 'r4.0', scope: '待办列表与无损导出回归', source: 'ev-2026-01', checkedAt: '2026-12-13T18:33:00.000Z' },
    { requestId: 'b5r2ok3', itemId: 'b5r2legit3', kind: 'passed', version: '0.10.0', scope: '范围校验与未知态兜底', source: 'ver-ok-12', checkedAt: '2026-12-13T18:34:00.000Z' },
  ];
  for (const lc of legitCases) {
    const st = await env.currentState(recordId, ctxA);
    const res = await env.call('board_progress', {
      boardKey,
      expectedSeq: st.seq,
      project: '北岸订单',
      event: {
        ...lc,
        recordId,
        recordVersion: st.recordVersion,
        title: '合法业务值',
        nextStep: '核对后续步骤',
        owner: '林舟',
      },
    }, ctxA);
    assert.equal(res.ok, true, `B5-r2: legitimate business value ${JSON.stringify(lc)} MUST succeed, got ${JSON.stringify(res)}`);
  }
});

test('M10 B5 round-2 supplement: rejects board-native field labels + incomplete-state placeholders (passed & failed, dryRun & commit) while allowing legitimate values containing field words', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const zone = await env.initBoundZone(ctxA);
  const { boardKey, recordId } = zone;
  const mdPath = path.join(env.rawFake.workdir, 'docs/board.md');
  const mdBefore = fs.readFileSync(mdPath, 'utf8');
  const st0 = await env.currentState(recordId, ctxA);

  const validBase = {
    version: '0.10.0',
    scope: '订单导出回归',
    source: 'proof204',
  };

  const boardFieldBadCases = [
    ['passed scope 验证范围：待补充', { kind: 'passed', scope: '验证范围：待补充' }],
    ['failed scope 验证范围：待补充', { kind: 'failed', scope: '验证范围：待补充' }],
    ['passed scope 验证范围待补充', { kind: 'passed', scope: '验证范围待补充' }],
    ['failed scope 验证范围待补充', { kind: 'failed', scope: '验证范围待补充' }],
    ['passed version 最近核验待定', { kind: 'passed', version: '最近核验待定' }],
    ['failed version 最近核验待定', { kind: 'failed', version: '最近核验待定' }],
    ['passed version 验证版本待定', { kind: 'passed', version: '验证版本待定' }],
    ['failed version 验证版本：待确认', { kind: 'failed', version: '验证版本：待确认' }],
    ['passed source 尚无验收依据', { kind: 'passed', source: '尚无验收依据' }],
    ['failed source 尚无验收依据', { kind: 'failed', source: '尚无验收依据' }],
    ['passed source 核验来源待补', { kind: 'passed', source: '核验来源待补' }],
    ['failed source 回执编号暂缺', { kind: 'failed', source: '回执编号暂缺' }],
    ['passed source 回执尚未出具', { kind: 'passed', source: '回执尚未出具' }],
    ['failed source 回执暂缺', { kind: 'failed', source: '回执暂缺' }],
    ['passed scope 还没验收', { kind: 'passed', scope: '还没验收' }],
    ['failed scope 未完成', { kind: 'failed', scope: '未完成' }],
    ['passed scope 待补全', { kind: 'passed', scope: '待补全' }],
    ['passed source 暂无有效证据', { kind: 'passed', source: '暂无有效证据' }],
    ['failed source 暂无有效证据', { kind: 'failed', source: '暂无有效证据' }],
  ];

  let idx = 0;
  for (const [label, patch] of boardFieldBadCases) {
    idx += 1;
    const ev = {
      requestId: `b5sbad${idx}`,
      itemId: 'b5sitem1',
      recordId,
      recordVersion: st0.recordVersion,
      title: '字段占位',
      nextStep: '等待真实回执',
      owner: '林舟',
      checkedAt: '2026-12-13T18:40:00.000Z',
      ...validBase,
      ...patch,
    };

    const previewRes = await env.call('board_progress', {
      boardKey,
      expectedSeq: st0.seq,
      project: '北岸订单',
      dryRun: true,
      event: ev,
    }, ctxA);
    assert.equal(previewRes.ok, false, `B5-s dryRun "${label}" MUST reject, got ${JSON.stringify(previewRes)}`);

    const commitRes = await env.call('board_progress', {
      boardKey,
      expectedSeq: st0.seq,
      project: '北岸订单',
      event: ev,
    }, ctxA);
    assert.equal(commitRes.ok, false, `B5-s commit "${label}" MUST reject, got ${JSON.stringify(commitRes)}`);
  }

  assert.equal((await env.call('board_open', {}, ctxA)).seq, st0.seq, 'B5-s rejections must leave seq unchanged');
  assert.equal(fs.readFileSync(mdPath, 'utf8'), mdBefore, 'B5-s rejections must leave docs/board.md unchanged');

  // Positive legitimate values mentioning board field terms must pass for both passed & failed
  const legitCases = [
    { requestId: 'b5sok1', itemId: 'b5slegit1', kind: 'passed', version: '0.10.0', scope: '验证范围与回执编号回归', source: 'ev-receipt-01', checkedAt: '2026-12-13T18:41:00.000Z' },
    { requestId: 'b5sok2', itemId: 'b5slegit2', kind: 'failed', version: 'v2.1', scope: '最近核验与验收依据抽检', source: 'proof-chk-9', checkedAt: '2026-12-13T18:42:00.000Z' },
  ];
  for (const lc of legitCases) {
    const st = await env.currentState(recordId, ctxA);
    const res = await env.call('board_progress', {
      boardKey,
      expectedSeq: st.seq,
      project: '北岸订单',
      event: {
        ...lc,
        recordId,
        recordVersion: st.recordVersion,
        title: '字段正例',
        nextStep: '推进收尾核对',
        owner: '林舟',
      },
    }, ctxA);
    assert.equal(res.ok, true, `B5-s legitimate value ${JSON.stringify(lc)} MUST succeed, got ${JSON.stringify(res)}`);
  }
});

test('M10 B5 round-3 regression: unified standalone & CN/EN field-prefix/suffix placeholders (incl. 回执：占位符, 示例/样例/placeholder/dummy/同上, pure punctuation, empty field labels) rejected in preview & commit for passed/failed', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const zone = await env.initBoundZone(ctxA);
  const { boardKey, targets, recordId } = zone;
  const mdPath = path.join(env.rawFake.workdir, 'docs/board.md');
  const mdBefore = fs.readFileSync(mdPath, 'utf8');
  const concBefore = (await env.getDoc(targets.conclusionId, ctxA)).data.text;
  const st0 = await env.currentState(recordId, ctxA);

  const validBase = {
    version: '0.10.0',
    scope: '订单导出回归',
    source: 'proof204',
  };

  const r3BadCases = [
    // Exact r3 residual leak: 回执：占位符 & 占位符 (passed & failed)
    ['passed source 回执：占位符', { kind: 'passed', source: '回执：占位符' }],
    ['failed source 回执：占位符', { kind: 'failed', source: '回执：占位符' }],
    ['passed source 占位符', { kind: 'passed', source: '占位符' }],
    ['failed source 占位符', { kind: 'failed', source: '占位符' }],
    // Field prefix/suffix + 示例 / 样例 / placeholder / dummy / 同上
    ['passed version 版本：示例', { kind: 'passed', version: '版本：示例' }],
    ['failed version 示例版本', { kind: 'failed', version: '示例版本' }],
    ['passed scope 范围：样例', { kind: 'passed', scope: '范围：样例' }],
    ['failed scope 样例范围', { kind: 'failed', scope: '样例范围' }],
    ['passed source 来源：示例', { kind: 'passed', source: '来源：示例' }],
    ['passed version version: placeholder', { kind: 'passed', version: 'version: placeholder' }],
    ['failed scope scope placeholder', { kind: 'failed', scope: 'scope placeholder' }],
    ['passed source receipt: placeholder', { kind: 'passed', source: 'receipt: placeholder' }],
    ['failed source placeholder receipt', { kind: 'failed', source: 'placeholder receipt' }],
    ['passed version version dummy', { kind: 'passed', version: 'version dummy' }],
    ['failed scope dummy scope', { kind: 'failed', scope: 'dummy scope' }],
    ['passed source source: dummy', { kind: 'passed', source: 'source: dummy' }],
    ['passed scope 同上', { kind: 'passed', scope: '同上' }],
    ['failed source 回执：同上', { kind: 'failed', source: '回执：同上' }],
    ['passed version 版本同上', { kind: 'passed', version: '版本同上' }],
    // Pure punctuation & field-name + pure punctuation
    ['passed source 回执：---', { kind: 'passed', source: '回执：---' }],
    ['failed source 回执：---', { kind: 'failed', source: '回执：---' }],
    ['passed version 版本：--', { kind: 'passed', version: '版本：--' }],
    ['failed scope 范围：...', { kind: 'failed', scope: '范围：...' }],
    ['passed source ---', { kind: 'passed', source: '---' }],
    ['failed version ...', { kind: 'failed', version: '...' }],
    // Empty field-name-only values
    ['passed source 回执：', { kind: 'passed', source: '回执：' }],
    ['failed source 回执：', { kind: 'failed', source: '回执：' }],
    ['passed version 版本：', { kind: 'passed', version: '版本：' }],
    ['failed scope 范围：', { kind: 'failed', scope: '范围：' }],
    ['passed source source:', { kind: 'passed', source: 'source:' }],
    ['failed version version:', { kind: 'failed', version: 'version:' }],
    ['passed scope scope:', { kind: 'passed', scope: 'scope:' }],
  ];

  let idx = 0;
  for (const [label, patch] of r3BadCases) {
    idx += 1;
    const ev = {
      requestId: `b5r3bad${idx}`,
      itemId: 'b5r3item1',
      recordId,
      recordVersion: st0.recordVersion,
      title: '订单核验',
      nextStep: '检查数据',
      owner: '林舟',
      checkedAt: '2026-12-13T18:50:00.000Z',
      ...validBase,
      ...patch,
    };

    const previewRes = await env.call('board_progress', {
      boardKey,
      expectedSeq: st0.seq,
      project: '北岸订单',
      dryRun: true,
      event: ev,
    }, ctxA);
    assert.equal(previewRes.ok, false, `B5-r3 dryRun "${label}" MUST reject, got ${JSON.stringify(previewRes)}`);

    const commitRes = await env.call('board_progress', {
      boardKey,
      expectedSeq: st0.seq,
      project: '北岸订单',
      event: ev,
    }, ctxA);
    assert.equal(commitRes.ok, false, `B5-r3 commit "${label}" MUST reject, got ${JSON.stringify(commitRes)}`);
  }

  assert.equal((await env.call('board_open', {}, ctxA)).seq, st0.seq, 'B5-r3 rejections must leave seq unchanged');
  assert.equal((await env.getDoc(targets.conclusionId, ctxA)).data.text, concBefore, 'B5-r3 rejections must leave conclusion unchanged');
  assert.equal(fs.readFileSync(mdPath, 'utf8'), mdBefore, 'B5-r3 rejections must leave docs/board.md unchanged');

  // Positive legitimate short IDs and business terms still pass
  const legitCases = [
    { requestId: 'b5r3ok1', itemId: 'b5r3leg1', kind: 'passed', version: '0.10.0', scope: '导出与权限回归', source: 'proof204', checkedAt: '2026-12-13T18:51:00.000Z' },
    { requestId: 'b5r3ok2', itemId: 'b5r3leg2', kind: 'failed', version: 'v2.1', scope: '示例数据导出校验', source: 'ev-r3-09', checkedAt: '2026-12-13T18:52:00.000Z' },
  ];
  for (const lc of legitCases) {
    const st = await env.currentState(recordId, ctxA);
    const res = await env.call('board_progress', {
      boardKey,
      expectedSeq: st.seq,
      project: '北岸订单',
      event: {
        ...lc,
        recordId,
        recordVersion: st.recordVersion,
        title: '订单核验',
        nextStep: '推进收尾核对',
        owner: '林舟',
      },
    }, ctxA);
    assert.equal(res.ok, true, `B5-r3 legitimate case ${JSON.stringify(lc)} MUST succeed, got ${JSON.stringify(res)}`);
  }
});

test('M10 B5 round-4 regression: legitimate separated business-word scopes (incl. 文件、链接、截图) pass preview & commit for passed/failed while empty field labels, field+placeholder, and pure punctuation still reject', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const zone = await env.initBoundZone(ctxA);
  const { boardKey, recordId } = zone;
  const mdPath = path.join(env.rawFake.workdir, 'docs/board.md');

  // 1) Positive cases: exact M9 scope '文件、链接、截图' + similar separated/punctuated business-word scopes, both passed & failed, preview & commit
  const legitScopes = [
    { kind: 'passed', scope: '文件、链接、截图', version: '0.10.0', source: 'proof204' },
    { kind: 'failed', scope: '文件、链接、截图', version: '0.10.0', source: 'proof205' },
    { kind: 'passed', scope: '文件、链接、截图回归', version: '0.10.0', source: 'proof206' },
    { kind: 'failed', scope: '文件/链接/截图', version: 'v2.1', source: 'ev-r4-01' },
    { kind: 'passed', scope: '截图，文件，报告', version: '0.10.0-r4', source: 'ev-r4-02' },
    { kind: 'failed', scope: '报告、证据、文件', version: 'r4.0', source: 'ev-r4-03' },
    { kind: 'passed', scope: '文件 + 链接', version: '0.10.0', source: 'ev-r4-04' },
    { kind: 'failed', scope: '文件 + 链接', version: '0.10.0', source: 'ev-r4-05' },
    { kind: 'passed', scope: '文件 & 链接', version: '0.10.0', source: 'ev-r4-06' },
    { kind: 'failed', scope: '文件 & 链接', version: '0.10.0', source: 'ev-r4-07' },
    { kind: 'passed', scope: '文件、链接、截图。', version: '0.10.0', source: 'ev-r4-08' },
    { kind: 'failed', scope: '文件、链接、截图。', version: '0.10.0', source: 'ev-r4-09' },
    { kind: 'passed', scope: '范围：文件', version: '0.10.0', source: 'ev-r4-10' },
    { kind: 'failed', scope: '范围：文件/链接', version: '0.10.0', source: 'ev-r4-11' },
    { kind: 'passed', scope: '文件（截图）', version: '0.10.0', source: 'ev-r4-12' },
    { kind: 'failed', scope: '文件（截图）', version: '0.10.0', source: 'ev-r4-13' },
  ];

  let okIdx = 0;
  for (const lc of legitScopes) {
    okIdx += 1;
    const st = await env.currentState(recordId, ctxA);
    const ss = String(okIdx).padStart(2, '0');
    const ev = {
      requestId: `b5r4ok${okIdx}`,
      itemId: `b5r4item${okIdx}`,
      recordId,
      recordVersion: st.recordVersion,
      kind: lc.kind,
      title: '范围核验',
      nextStep: '推进下一步核对',
      owner: '林舟',
      source: lc.source,
      version: lc.version,
      scope: lc.scope,
      checkedAt: `2026-12-13T19:00:${ss}.000Z`,
    };

    const previewRes = await env.call('board_progress', {
      boardKey,
      expectedSeq: st.seq,
      project: '北岸订单',
      dryRun: true,
      event: ev,
    }, ctxA);
    assert.equal(previewRes.ok, true, `B5-r4 dryRun legitimate ${lc.kind} "${lc.scope}" MUST pass, got ${JSON.stringify(previewRes)}`);
    assert.equal((await env.call('board_open', {}, ctxA)).seq, st.seq, 'dryRun must not write board');

    const commitRes = await env.call('board_progress', {
      boardKey,
      expectedSeq: st.seq,
      project: '北岸订单',
      event: ev,
    }, ctxA);
    assert.equal(commitRes.ok, true, `B5-r4 commit legitimate ${lc.kind} "${lc.scope}" MUST pass, got ${JSON.stringify(commitRes)}`);
    assert.ok(commitRes.seq > st.seq, 'legitimate commit must advance seq');
  }

  // 2) Negative controls: true empty field labels, field+placeholder, and pure punctuation MUST STILL reject (dryRun & commit, passed & failed)
  const stAfterOk = await env.currentState(recordId, ctxA);
  const mdBeforeBad = fs.readFileSync(mdPath, 'utf8');
  const badCases = [
    ['passed empty label 来源：', { kind: 'passed', source: '来源：' }],
    ['failed empty label 范围：', { kind: 'failed', scope: '范围：' }],
    ['passed empty label 回执：', { kind: 'passed', source: '回执：' }],
    ['failed empty label 版本：', { kind: 'failed', version: '版本：' }],
    ['passed empty EN label scope:', { kind: 'passed', scope: 'scope:' }],
    ['failed empty EN label source:', { kind: 'failed', source: 'source:' }],
    ['passed field+placeholder 回执：占位符', { kind: 'passed', source: '回执：占位符' }],
    ['failed field+placeholder 验证范围：待补充', { kind: 'failed', scope: '验证范围：待补充' }],
    ['passed pure punct ---', { kind: 'passed', source: '---' }],
    ['failed field+punct 回执：---', { kind: 'failed', source: '回执：---' }],
    ['passed field+punct 范围：...', { kind: 'passed', scope: '范围：...' }],
    ['passed bare label 范围', { kind: 'passed', scope: '范围' }],
    ['failed bare label 回执', { kind: 'failed', source: '回执' }],
    ['passed bare label 版本', { kind: 'passed', version: '版本' }],
  ];

  let badIdx = 0;
  for (const [label, patch] of badCases) {
    badIdx += 1;
    const ev = {
      requestId: `b5r4bad${badIdx}`,
      itemId: 'b5r4baditem',
      recordId,
      recordVersion: stAfterOk.recordVersion,
      title: '范围核验',
      nextStep: '等待真实回执',
      owner: '林舟',
      version: '0.10.0',
      scope: '文件、链接、截图',
      source: 'proof204',
      checkedAt: '2026-12-13T19:01:00.000Z',
      ...patch,
    };

    const pRes = await env.call('board_progress', {
      boardKey,
      expectedSeq: stAfterOk.seq,
      project: '北岸订单',
      dryRun: true,
      event: ev,
    }, ctxA);
    assert.equal(pRes.ok, false, `B5-r4 dryRun "${label}" MUST still reject, got ${JSON.stringify(pRes)}`);

    const cRes = await env.call('board_progress', {
      boardKey,
      expectedSeq: stAfterOk.seq,
      project: '北岸订单',
      event: ev,
    }, ctxA);
    assert.equal(cRes.ok, false, `B5-r4 commit "${label}" MUST still reject, got ${JSON.stringify(cRes)}`);
  }

  assert.equal((await env.call('board_open', {}, ctxA)).seq, stAfterOk.seq, 'B5-r4 negative cases must leave seq unchanged');
  assert.equal(fs.readFileSync(mdPath, 'utf8'), mdBeforeBad, 'B5-r4 negative cases must leave docs/board.md unchanged');
});
