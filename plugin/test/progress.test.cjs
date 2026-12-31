'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { createBoardBackend, RESULT_TEXT_FOR_TEST } = require('../main.js');
const { createFakeHost } = require('../../work/agy-preview/fake-host.cjs');
const { verifyHandoff } = require('../../handoff/verifier.cjs');

const sha256 = str => crypto.createHash('sha256').update(Buffer.from(str, 'utf8')).digest('hex');

function makeEnv(t) {
  const fake = createFakeHost();
  t.after(() => fake.close());
  const backend = createBoardBackend(fake);
  let seqN = 0;

  const ctxFor = (sessionId, extra = {}) => ({
    session_id: sessionId,
    workdir: fake.workdir,
    workdir_is_local: true,
    workdir_is_read_only: false,
    ...extra,
  });

  const call = (tool, args = {}, ctx = ctxFor('sess-a')) => {
    const callId = `prog-${++seqN}`;
    fake.activeCalls?.add(callId);
    return backend.handle({ tool, callId, args: { ...args, session_context: ctx } });
  };

  const baseInput = (boardKey, expectedSeq, overrides = {}) => ({
    boardKey,
    expectedSeq,
    project: '任务白板',
    goal: '跨 Agent 自动维护清晰项目进度',
    specVersion: 'r4.0',
    stage: '分批做',
    conclusion: '进度维护工具已完成首版实现',
    nextStep: '运行回归并提交独立审查',
    owner: 'AGY',
    pending: '无',
    verifiedVersion: '0.9.1',
    verifiedScope: '离线合成回归',
    evidence: 'ev-progress-1',
    ...overrides,
  });

  return { fake, backend, ctxFor, call, baseInput };
}

test('board_progress: create on empty board, colors/layout, docs/board.md sync, and handoff verifier compatibility', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const opened = await env.call('board_open', {}, ctxA);
  assert.equal(opened.ok, true);

  // dryRun create leaves board empty (seq=0)
  const preview = await env.call('board_progress', env.baseInput(opened.boardKey, 0, { dryRun: true }), ctxA);
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(preview.dryRun, true);
  assert.equal(preview.action, 'create');
  assert.equal(preview.changed.length, 15);
  assert.equal((await env.call('board_open', {}, ctxA)).seq, 0);

  // Real create
  const created = await env.call('board_progress', env.baseInput(opened.boardKey, 0), ctxA);
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.action, 'create');
  assert.equal(created.mdSync, 'written');
  assert.equal(created.changed.length, 15);
  assert.ok(created.fromSeq >= 1 && created.toSeq === created.seq);
  assert.ok(created.box.w <= 2000 && created.box.h <= 2000);

  // Inspect elements: colors, hollow states, and record content
  const listed = await env.call('board_read', { op: 'list', collection: 'elements' }, ctxA);
  assert.equal(listed.docs.length, 15);
  const byId = new Map(listed.docs.map(d => [d.doc_id, d]));

  assert.equal(byId.get(created.targets.containerId).data.text, '任务白板 · 当前进度');
  assert.equal(byId.get(created.targets.titleId).data.text, '任务白板 · r4.0');
  assert.equal(byId.get(created.targets.conclusionId).data.text, '进度维护工具已完成首版实现');
  assert.equal(byId.get(created.targets.goalId).data.color, 'blue');
  assert.equal(byId.get(created.targets.decisionId).data.color, 'white'); // pending='无' -> white!
  assert.equal(byId.get(created.targets.decisionId).data.text, '**要你定的 · 暂无**');

  // 0.14.0: one 800-wide column that fits the side panel (docs/38-modules-interface.md); blocks stay inside and never overlap
  const zone = byId.get(created.targets.containerId).data;
  assert.equal(zone.w, 800);
  for (const d of listed.docs) {
    if (d.data.type === 'container') continue;
    const w = d.data.w ?? d.data.wrap;
    assert.ok(d.data.x >= zone.x && d.data.x + w <= zone.x + zone.w && d.data.y >= zone.y && d.data.y < zone.y + zone.h, `out of zone: ${d.doc_id}`);
  }
  for (let i = 0; i < 7; i++) {
    const a = byId.get(created.targets.stationIds[i]).data;
    const b = byId.get(created.targets.stationIds[i + 1]).data;
    assert.ok(b.x >= a.x + a.w && a.y === b.y, `stations ${i} and ${i + 1} overlap or misalign`);
  }

  // 8 station pills: stage='分批做' (index 5) -> 0..4 white solid, 5 yellow solid, 6..7 white hollow
  for (let i = 0; i < 8; i++) {
    const s = byId.get(created.targets.stationIds[i]).data;
    assert.equal(s.kind, 'pill');
    if (i < 5) {
      assert.equal(s.color, 'white');
      assert.equal(Boolean(s.hollow), false);
    } else if (i === 5) {
      assert.equal(s.color, 'yellow');
      assert.equal(Boolean(s.hollow), false);
    } else {
      assert.equal(s.color, 'white');
      assert.equal(s.hollow, true);
    }
  }

  // Whole zone uses at most 3 fill colors (white, blue, yellow)
  const fillColors = new Set(listed.docs.map(d => d.data.color).filter(Boolean));
  assert.ok(fillColors.size <= 3, `unexpected fill colors: ${[...fillColors].join(',')}`);

  // Record cites [conclusionId] and passes handoff/verifier.cjs cleanly!
  const recText = byId.get(created.targets.recordId).data.text;
  assert.ok(recText.includes(`结论：进度维护工具已完成首版实现 [${created.targets.conclusionId}]`), recText);

  const prdText = '# 合成 PRD\n\n规格版本：r4.0\n';
  const evText = '合成回归通过\n';
  fs.mkdirSync(path.join(env.fake.workdir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(env.fake.workdir, 'docs/prd.md'), prdText, 'utf8');
  fs.writeFileSync(path.join(env.fake.workdir, 'docs/ev.md'), evText, 'utf8');

  const verifyRes = verifyHandoff({
    projectRoot: env.fake.workdir,
    boardRoot: env.fake.workdir,
    expectedBoardKey: opened.boardKey,
    boardSource: { boardKey: opened.boardKey, seq: created.seq, elements: listed.docs },
    scope: { elementIds: listed.docs.map(d => d.doc_id), currentRecordId: created.targets.recordId },
    authorizedPrd: { path: 'docs/prd.md', expectedVersion: 'r4.0', expectedSha256: sha256(prdText) },
    authorizedEvidence: [{
      id: 'ev-progress-1',
      path: 'docs/ev.md',
      expectedSha256: sha256(evText),
      reqs: ['H01'],
      specVersion: 'r4.0',
      scope: '离线合成回归',
      verifiedVersion: '0.9.1',
    }],
    autoMarkdown: { path: 'docs/board.md' },
    reference: {
      goal: '跨 Agent 自动维护清晰项目进度',
      specVersion: 'r4.0',
      stage: '分批做',
      conclusion: '进度维护工具已完成首版实现',
      nextStep: '运行回归并提交独立审查',
      owner: 'AGY',
      pendingDecisions: [],
      verifiedVersion: '0.9.1',
      verifiedScope: '离线合成回归',
      reqs: ['H01'],
      evidenceIds: ['ev-progress-1'],
    },
  });
  assert.equal(verifyRes.status, 'ok', JSON.stringify(verifyRes.errors));
  assert.equal(verifyRes.canProceed, true);
});

test('board_progress: idempotent noop writes nothing/no claims; partial update only touches changed targets; pending toggles yellow/white', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const { boardKey } = await env.call('board_open', {}, ctxA);

  const created = await env.call('board_progress', env.baseInput(boardKey, 0), ctxA);
  assert.equal(created.ok, true);

  const boardDocsBefore = await env.call('board_read', { op: 'list', collection: 'board' }, ctxA);
  const claimsBefore = boardDocsBefore.docs.filter(d => d.doc_id.startsWith('claim-')).length;

  // Idempotent retry with identical input -> noop, ZERO writes, ZERO new claim docs!
  const noop = await env.call('board_progress', env.baseInput(boardKey, created.seq), ctxA);
  assert.equal(noop.ok, true);
  assert.equal(noop.action, 'noop');
  assert.deepEqual(noop.changed, []);
  assert.equal(noop.seq, created.seq);
  assert.equal((await env.call('board_open', {}, ctxA)).seq, created.seq);
  const boardDocsAfterNoop = await env.call('board_read', { op: 'list', collection: 'board' }, ctxA);
  assert.equal(boardDocsAfterNoop.docs.filter(d => d.doc_id.startsWith('claim-')).length, claimsBefore);

  // dryRun update previews exact diff without writing
  const nextInput = env.baseInput(boardKey, created.seq, {
    stage: '总验收',
    conclusion: '进入总验收准备安装',
    pending: '确认是否直接安装 0.9.1',
  });
  const previewUpd = await env.call('board_progress', { ...nextInput, dryRun: true }, ctxA);
  assert.equal(previewUpd.ok, true);
  assert.equal(previewUpd.dryRun, true);
  assert.equal(previewUpd.action, 'update');
  assert.equal((await env.call('board_open', {}, ctxA)).seq, created.seq);

  // Actual update: only conclusion, record, decision, station[5] (分批做), station[6] (总验收) change!
  const upd = await env.call('board_progress', nextInput, ctxA);
  assert.equal(upd.ok, true, JSON.stringify(upd));
  assert.equal(upd.action, 'update');
  assert.equal(upd.mdSync, 'written');
  const expectedChanged = [
    created.targets.conclusionId,
    created.targets.recordId,
    created.targets.decisionId,
    created.targets.stationIds[5],
    created.targets.stationIds[6],
  ].sort();
  assert.deepEqual([...upd.changed].sort(), expectedChanged);

  const listed = await env.call('board_read', { op: 'list', collection: 'elements' }, ctxA);
  const byId = new Map(listed.docs.map(d => [d.doc_id, d]));
  // Untouched targets stay at version 1
  assert.equal(byId.get(created.targets.containerId).version, 1);
  assert.equal(byId.get(created.targets.titleId).version, 1);
  assert.equal(byId.get(created.targets.goalId).version, 1);
  assert.equal(byId.get(created.targets.stationIds[0]).version, 1);
  assert.equal(byId.get(created.targets.stationIds[7]).version, 1);
  // Decision turned yellow with pending text; 分批做 turned white; 总验收 turned yellow solid
  assert.equal(byId.get(created.targets.decisionId).data.color, 'yellow');
  assert.equal(byId.get(created.targets.decisionId).data.text, '**要你定的**\n确认是否直接安装 0.9.1');
  assert.equal(byId.get(created.targets.stationIds[5]).data.color, 'white');
  assert.equal(byId.get(created.targets.stationIds[6]).data.color, 'yellow');
  assert.equal(Boolean(byId.get(created.targets.stationIds[6]).data.hollow), false);

  // Clear pending back to '无' AND update goal -> decision returns to white, blue goal card syncs!
  const cleared = await env.call('board_progress', env.baseInput(boardKey, upd.seq, {
    stage: '总验收',
    conclusion: '进入总验收准备安装',
    pending: '无',
    goal: '新目标：交接前先核验全部证据',
  }), ctxA);
  assert.equal(cleared.ok, true, JSON.stringify(cleared));
  assert.deepEqual(
    [...cleared.changed].sort(),
    [created.targets.recordId, created.targets.decisionId, created.targets.goalId].sort(),
  );
  const decAfter = await env.call('board_read', { op: 'get', collection: 'elements', doc_id: created.targets.decisionId }, ctxA);
  assert.equal(decAfter.docs[0].data.color, 'white');
  assert.equal(decAfter.docs[0].data.text, '**要你定的 · 暂无**');
  const goalAfter = await env.call('board_read', { op: 'get', collection: 'elements', doc_id: created.targets.goalId }, ctxA);
  assert.equal(goalAfter.docs[0].data.color, 'blue');
  assert.equal(goalAfter.docs[0].data.text, '**目标**\n新目标：交接前先核验全部证据');

  // Claim reuse: multiple updates must NOT accumulate extra empty claim docs in board collection!
  const boardDocsAfterUpdates = await env.call('board_read', { op: 'list', collection: 'board' }, ctxA);
  assert.equal(
    boardDocsAfterUpdates.docs.filter(d => d.doc_id.startsWith('claim-')).length,
    claimsBefore,
    'repeated updates must reuse the same closed claim doc without accumulation',
  );
});

test('board_progress: strict validation (boardKey, seq, newline injection, length, stage, evidence=待验证 rule, tamper protection)', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const { boardKey } = await env.call('board_open', {}, ctxA);

  // Wrong boardKey
  assert.equal((await env.call('board_progress', env.baseInput('0000000000000000', 0), ctxA)).errorCode, 'BOARD_KEY_MISMATCH');

  // Stale / wrong expectedSeq
  const seqErr = await env.call('board_progress', env.baseInput(boardKey, 5), ctxA);
  assert.equal(seqErr.errorCode, 'SEQ_CONFLICT');
  assert.equal(seqErr.currentSeq, 0);

  // Non-finite / negative expectedSeq
  assert.equal((await env.call('board_progress', env.baseInput(boardKey, -1), ctxA)).errorCode, 'INVALID_PROGRESS');
  assert.equal((await env.call('board_progress', env.baseInput(boardKey, 1.5), ctxA)).errorCode, 'INVALID_PROGRESS');

  // Newline and Unicode U+2028/U+2029 injection rejected
  assert.equal((await env.call('board_progress', env.baseInput(boardKey, 0, { goal: '第一行\n阶段：收尾' }), ctxA)).errorCode, 'INVALID_PROGRESS');
  assert.equal((await env.call('board_progress', env.baseInput(boardKey, 0, { conclusion: '伪造\r\n依据：fake' }), ctxA)).errorCode, 'INVALID_PROGRESS');
  assert.equal((await env.call('board_progress', env.baseInput(boardKey, 0, { goal: '行一\u2028行二' }), ctxA)).errorCode, 'INVALID_PROGRESS');
  assert.equal((await env.call('board_progress', env.baseInput(boardKey, 0, { pending: '段一\u2029段二' }), ctxA)).errorCode, 'INVALID_PROGRESS');

  // Overlong field rejected (project>10, conclusion>20, goal>32, pending>32)
  assert.equal((await env.call('board_progress', env.baseInput(boardKey, 0, { project: '项'.repeat(11) }), ctxA)).errorCode, 'INVALID_PROGRESS');
  assert.equal((await env.call('board_progress', env.baseInput(boardKey, 0, { conclusion: '结'.repeat(21) }), ctxA)).errorCode, 'INVALID_PROGRESS');
  assert.equal((await env.call('board_progress', env.baseInput(boardKey, 0, { goal: '目'.repeat(33) }), ctxA)).errorCode, 'INVALID_PROGRESS');
  assert.equal((await env.call('board_progress', env.baseInput(boardKey, 0, { pending: '定'.repeat(33) }), ctxA)).errorCode, 'INVALID_PROGRESS');

  // Invalid stage rejected
  assert.equal((await env.call('board_progress', env.baseInput(boardKey, 0, { stage: '随便阶段' }), ctxA)).errorCode, 'INVALID_PROGRESS');

  // Evidence consistency: '无' rejected; '待验证' with real verifiedVersion rejected;
  // unverified conclusion falsely claiming 已验证/验收通过 rejected; valid unverified create accepted!
  assert.equal((await env.call('board_progress', env.baseInput(boardKey, 0, { evidence: '无' }), ctxA)).errorCode, 'INVALID_PROGRESS');
  assert.equal((await env.call('board_progress', env.baseInput(boardKey, 0, { evidence: '待验证', verifiedVersion: '0.9.1' }), ctxA)).errorCode, 'INVALID_PROGRESS');
  assert.equal((await env.call('board_progress', env.baseInput(boardKey, 0, {
    evidence: '待验证', verifiedVersion: '待验证', verifiedScope: '待验证', conclusion: '已验证通过可上线',
  }), ctxA)).errorCode, 'INVALID_PROGRESS');
  const unverifiedOk = await env.call('board_progress', env.baseInput(boardKey, 0, {
    evidence: '待验证', verifiedVersion: '待验证', verifiedScope: '待验证', conclusion: '初版方案待核验',
  }), ctxA);
  assert.equal(unverifiedOk.ok, true, JSON.stringify(unverifiedOk));

  // External board_write cannot forge/overwrite board/progress
  const tamper = await env.call('board_write', {
    writes: [{ op: 'set', collection: 'board', doc_id: 'progress', if_version: 1, data: { v: 1 } }],
  }, ctxA);
  assert.equal(tamper.ok, false);
  assert.equal(tamper.errorCode, 'INVALID_ID');
});

test('board_progress: user layout drag preserved; user content edit, lock, or active editing rejected; unsent comment ignored', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const ctxUser = env.ctxFor('sess-user');
  const { boardKey } = await env.call('board_open', {}, ctxA);

  const created = await env.call('board_progress', env.baseInput(boardKey, 0), ctxA);
  assert.equal(created.ok, true);

  // 1) User drags decisionId to a new position (layout edit ONLY, managed text/color unchanged)
  const drag = await env.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [{
      op: 'update', collection: 'elements', doc_id: created.targets.decisionId, if_version: 1,
      data: { x: 1111, y: 88 },
    }],
  }, ctxUser);
  assert.equal(drag.ok, true);

  // Agent updates pending -> succeeds AND keeps user's dragged (1111, 88)!
  const afterDrag = await env.call('board_progress', env.baseInput(boardKey, drag.seq, {
    pending: '确认配色方案',
  }), ctxA);
  assert.equal(afterDrag.ok, true, JSON.stringify(afterDrag));
  const decMoved = (await env.call('board_read', { op: 'get', collection: 'elements', doc_id: created.targets.decisionId }, ctxA)).docs[0];
  assert.equal(decMoved.data.x, 1111);
  assert.equal(decMoved.data.y, 88);
  assert.equal(decMoved.data.color, 'yellow');

  // 2) Unsent comment on recordId does NOT trigger any progress change or conflict
  const unsent = await env.call('board_page_comment', {
    expectedSession: 'sess-user', action: 'create', on: created.targets.recordId, at: { x: 40, y: 196 }, text: '草稿评论未发送',
  }, ctxUser);
  assert.equal(unsent.ok, true);
  const noopAfterComment = await env.call('board_progress', env.baseInput(boardKey, unsent.seq, { pending: '确认配色方案' }), ctxA);
  assert.equal(noopAfterComment.ok, true);
  assert.equal(noopAfterComment.action, 'noop');

  // 3) Active user editing viewContext on conclusionId blocks update with USER_EDIT_CONFLICT
  await env.call('board_sync_view', {
    expectedSession: 'sess-user',
    viewContext: {
      selected: [created.targets.conclusionId],
      selection: [],
      viewport: { x: 0, y: 0, w: 1200, h: 800 },
      editing: created.targets.conclusionId,
      edits: 1,
    },
  }, ctxUser);
  const editingErr = await env.call('board_progress', env.baseInput(boardKey, unsent.seq, {
    pending: '确认配色方案', conclusion: '试图覆盖正在编辑的结论',
  }), ctxA);
  assert.equal(editingErr.errorCode, 'USER_EDIT_CONFLICT');
  // Clear active editing
  await env.call('board_sync_view', {
    expectedSession: 'sess-user',
    viewContext: { selected: [], selection: [], viewport: { x: 0, y: 0, w: 1200, h: 800 }, editing: null, edits: 1 },
  }, ctxUser);

  // 4) User locks decisionId -> ELEMENT_LOCKED
  const lock = await env.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [{ op: 'update', collection: 'elements', doc_id: created.targets.decisionId, if_version: decMoved.version, data: { locked: true } }],
  }, ctxUser);
  assert.equal(lock.ok, true);
  const lockedErr = await env.call('board_progress', env.baseInput(boardKey, lock.seq, { pending: '无' }), ctxA);
  assert.equal(lockedErr.errorCode, 'ELEMENT_LOCKED');

  // Unlock decisionId, then user hand-edits conclusion text -> USER_EDIT_CONFLICT!
  const unlock = await env.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [{ op: 'update', collection: 'elements', doc_id: created.targets.decisionId, if_version: lock.versions[`elements/${created.targets.decisionId}`], data: { locked: false } }],
  }, ctxUser);
  assert.equal(unlock.ok, true);
  const userEdit = await env.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [{ op: 'update', collection: 'elements', doc_id: created.targets.conclusionId, if_version: 1, data: { text: 'Alex 亲手改写的结论' } }],
  }, ctxUser);
  assert.equal(userEdit.ok, true);

  const conflictErr = await env.call('board_progress', env.baseInput(boardKey, userEdit.seq, {
    pending: '确认配色方案', conclusion: 'Agent 想覆盖结论',
  }), ctxA);
  assert.equal(conflictErr.ok, false);
  assert.equal(conflictErr.errorCode, 'USER_EDIT_CONFLICT');
  assert.equal(conflictErr.conflicts[0].doc_id, created.targets.conclusionId);
  // Confirm user's hand-edited text was NOT overwritten
  const conclAfter = (await env.call('board_read', { op: 'get', collection: 'elements', doc_id: created.targets.conclusionId }, ctxA)).docs[0];
  assert.equal(conclAfter.data.text, 'Alex 亲手改写的结论');

  // 5) Goal card lock & user-edit protection on newly created zone
  const envG = makeEnv(t);
  const ctxGA = envG.ctxFor('sess-a');
  const ctxGU = envG.ctxFor('sess-user');
  const { boardKey: keyG } = await envG.call('board_open', {}, ctxGA);
  const crG = await envG.call('board_progress', envG.baseInput(keyG, 0), ctxGA);
  assert.equal(crG.ok, true);
  const editGoal = await envG.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [{ op: 'update', collection: 'elements', doc_id: crG.targets.goalId, if_version: 1, data: { text: '**目标**\nAlex 亲手修改目标' } }],
  }, ctxGU);
  assert.equal(editGoal.ok, true);
  const goalConflict = await envG.call('board_progress', envG.baseInput(keyG, editGoal.seq, { goal: '试图覆盖用户目标' }), ctxGA);
  assert.equal(goalConflict.errorCode, 'USER_EDIT_CONFLICT');
  assert.equal(goalConflict.conflicts[0].doc_id, crG.targets.goalId);
});

test('board_progress: legacy e1597-e1616 zone refuses auto-overwrite, supports explicit adoptRecordId & adoptTargets, leaves other blocks intact', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const { boardKey } = await env.call('board_open', {}, ctxA);

  // Seed legacy e1597–e1616 structure (matching real board layout)
  const seed = await env.call('board_write', {
    writes: [
      { op: 'set', collection: 'elements', doc_id: 'e1597', data: { type: 'container', text: '任务白板 · 当前进度', x: 50996, y: -14800, w: 1504, h: 854, color: 'white' } },
      { op: 'set', collection: 'elements', doc_id: 'e1598', data: { type: 'text', x: 51036, y: -14748, text: '任务白板 · r4.0', size: 'title', wrap: 480 } },
      { op: 'set', collection: 'elements', doc_id: 'e1599', data: { type: 'text', x: 51036, y: -14660, text: '旧结论', size: 'large', wrap: 540 } },
      { op: 'set', collection: 'elements', doc_id: 'e1600', data: { type: 'text', x: 51036, y: -14568, text: '**当前记录**\n目标：旧目标\n规格版本：r4.0\n阶段：分批做\n结论：旧结论 [e1599]', size: 'body', wrap: 490 } },
      { op: 'set', collection: 'elements', doc_id: 'e1601', data: { type: 'shape', kind: 'rounded', x: 52106, y: -14736, w: 350, h: 100, text: '**要你定的 · 暂无**\n历史说明', size: 'body', color: 'yellow' } },
      { op: 'set', collection: 'elements', doc_id: 'e1602', data: { type: 'shape', kind: 'rounded', x: 51600, y: -14504, w: 264, h: 115, text: '**目标**\n手工目标树根', size: 'body', color: 'blue' } },
      { op: 'set', collection: 'elements', doc_id: 'e1603', data: { type: 'shape', kind: 'rounded', x: 51977, y: -14578, w: 450, h: 98, text: '**事实可信**\n保留原块不动', size: 'body', color: 'white' } },
      { op: 'set', collection: 'elements', doc_id: 'e1605', data: { type: 'arrow', from: 'e1602', to: 'e1603' } },
      { op: 'set', collection: 'elements', doc_id: 'e1607', data: { type: 'text', x: 51036, y: -14198, text: '交付路线', size: 'large', wrap: 480 } },
      { op: 'set', collection: 'elements', doc_id: 'e1608', data: { type: 'shape', kind: 'pill', x: 51036, y: -14105, w: 118, h: 62, text: '听懂', size: 'body', color: 'white' } },
      { op: 'set', collection: 'elements', doc_id: 'e1609', data: { type: 'shape', kind: 'pill', x: 51219, y: -14105, w: 118, h: 62, text: '问清', size: 'body', color: 'white' } },
      { op: 'set', collection: 'elements', doc_id: 'e1610', data: { type: 'shape', kind: 'pill', x: 51402, y: -14105, w: 118, h: 62, text: '看样', size: 'body', color: 'white' } },
      { op: 'set', collection: 'elements', doc_id: 'e1611', data: { type: 'shape', kind: 'pill', x: 51585, y: -14105, w: 118, h: 62, text: '定稿', size: 'body', color: 'white' } },
      { op: 'set', collection: 'elements', doc_id: 'e1612', data: { type: 'shape', kind: 'pill', x: 51768, y: -14105, w: 118, h: 62, text: '搭骨架', size: 'body', color: 'white' } },
      { op: 'set', collection: 'elements', doc_id: 'e1613', data: { type: 'shape', kind: 'pill', x: 51951, y: -14105, w: 118, h: 62, text: '分批做', size: 'body', color: 'yellow' } },
      { op: 'set', collection: 'elements', doc_id: 'e1614', data: { type: 'shape', kind: 'pill', x: 52134, y: -14105, w: 118, h: 62, text: '总验收', size: 'body', color: 'white', hollow: true } },
      { op: 'set', collection: 'elements', doc_id: 'e1615', data: { type: 'shape', kind: 'pill', x: 52317, y: -14105, w: 118, h: 62, text: '收尾', size: 'body', color: 'white', hollow: true } },
      { op: 'set', collection: 'elements', doc_id: 'e1616', data: { type: 'text', x: 51741, y: -14192, text: '下方 M1 为历史验收样例，请以本区为准。', size: 'body', wrap: 520 } },
    ],
  }, ctxA);
  assert.equal(seed.ok, true);

  // Without adoptRecordId -> MUST refuse auto-overwrite!
  const noAdopt = await env.call('board_progress', env.baseInput(boardKey, seed.seq), ctxA);
  assert.equal(noAdopt.ok, false);
  assert.equal(noAdopt.errorCode, 'PROGRESS_ADOPT_REQUIRED');
  assert.ok(noAdopt.candidates.includes('e1600'));

  // Wrong project with adoptRecordId -> PROJECT_MISMATCH!
  const wrongProj = await env.call('board_progress', env.baseInput(boardKey, seed.seq, {
    project: '别的项目', adoptRecordId: 'e1600',
  }), ctxA);
  assert.equal(wrongProj.errorCode, 'PROJECT_MISMATCH');

  // Explicit adoptRecordId -> binds cleanly, keeps legacy goal card untouched (targets.goalId === null), updates ONLY mutable progress blocks!
  const adopted = await env.call('board_progress', env.baseInput(boardKey, seed.seq, {
    adoptRecordId: 'e1600',
    stage: '收尾',
    goal: '更新记录目标但不改旧目标树',
    conclusion: '0.9.1 已完成并准备总验',
  }), ctxA);
  assert.equal(adopted.ok, true, JSON.stringify(adopted));
  assert.equal(adopted.action, 'adopt');
  assert.equal(adopted.targets.containerId, 'e1597');
  assert.equal(adopted.targets.titleId, 'e1598');
  assert.equal(adopted.targets.conclusionId, 'e1599');
  assert.equal(adopted.targets.recordId, 'e1600');
  assert.equal(adopted.targets.decisionId, 'e1601');
  assert.equal(adopted.targets.goalId, null, 'legacy adopt must NOT bind independent goal-tree card by default');
  assert.deepEqual(adopted.targets.stationIds, ['e1608', 'e1609', 'e1610', 'e1611', 'e1612', 'e1613', 'e1614', 'e1615']);

  // Verify non-managed blocks (e1602, e1603, e1605, e1607, e1616) and container stayed at version 1 untouched!
  const listed = await env.call('board_read', { op: 'list', collection: 'elements' }, ctxA);
  const byId = new Map(listed.docs.map(d => [d.doc_id, d]));
  for (const id of ['e1597', 'e1602', 'e1603', 'e1605', 'e1607', 'e1616']) {
    assert.equal(byId.get(id).version, 1, `legacy non-managed block ${id} must NOT be modified`);
  }
  assert.equal(byId.get('e1601').data.color, 'white');
  assert.equal(byId.get('e1613').data.color, 'white');
  assert.equal(byId.get('e1615').data.color, 'yellow');
  assert.equal(Boolean(byId.get('e1615').data.hollow), false);

  // Subsequent update works automatically without adoptRecordId, while binding another recordId is rejected
  const rebindErr = await env.call('board_progress', env.baseInput(boardKey, adopted.seq, { adoptRecordId: 'e1599' }), ctxA);
  assert.equal(rebindErr.errorCode, 'PROGRESS_ALREADY_BOUND');
  const nextUpd = await env.call('board_progress', env.baseInput(boardKey, adopted.seq, {
    stage: '收尾', conclusion: '0.9.1 已验收通过',
  }), ctxA);
  assert.equal(nextUpd.ok, true);
  assert.equal(nextUpd.action, 'update');
});

test('board_progress: multi-candidate / same-name ambiguity rejected; explicit adoptTargets works on custom layout', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const { boardKey } = await env.call('board_open', {}, ctxA);

  // Two unmanaged **当前记录** blocks -> PROGRESS_AMBIGUOUS
  const dup = await env.call('board_write', {
    writes: [
      { op: 'set', collection: 'elements', doc_id: 'e1', data: { type: 'text', x: 0, y: 0, text: '**当前记录**\n阶段：听懂' } },
      { op: 'set', collection: 'elements', doc_id: 'e2', data: { type: 'text', x: 400, y: 0, text: '**当前记录**\n阶段：分批做' } },
    ],
  }, ctxA);
  assert.equal(dup.ok, true);
  const ambig = await env.call('board_progress', env.baseInput(boardKey, dup.seq), ctxA);
  assert.equal(ambig.errorCode, 'PROGRESS_AMBIGUOUS');
  assert.deepEqual([...ambig.candidates].sort(), ['e1', 'e2']);

  // Explicit adoptTargets on a separate fresh board: strict role & containment validation
  const env2 = makeEnv(t);
  const ctx2 = env2.ctxFor('sess-a');
  const ctx2U = env2.ctxFor('sess-user');
  const { boardKey: key2 } = await env2.call('board_open', {}, ctx2);
  const custom = await env2.call('board_write', {
    writes: [
      { op: 'set', collection: 'elements', doc_id: 'e10', data: { type: 'container', text: '任务白板 · 当前进度', x: 0, y: 0, w: 1500, h: 700, color: 'white' } },
      { op: 'set', collection: 'elements', doc_id: 'e11', data: { type: 'text', x: 20, y: 20, text: '任务白板 · r4.0', size: 'title' } },
      { op: 'set', collection: 'elements', doc_id: 'e12', data: { type: 'text', x: 20, y: 80, text: '旧摘要', size: 'large' } },
      { op: 'set', collection: 'elements', doc_id: 'e13', data: { type: 'text', x: 20, y: 140, text: '**当前记录**\n阶段：听懂\n结论：旧摘要 [e12]', size: 'body' } },
      { op: 'set', collection: 'elements', doc_id: 'e14', data: { type: 'shape', kind: 'rounded', x: 1000, y: 20, w: 300, h: 80, text: '**要你定的 · 暂无**', color: 'white' } },
      { op: 'set', collection: 'elements', doc_id: 'e15', data: { type: 'shape', kind: 'rounded', x: 600, y: 200, w: 200, h: 80, text: '无关说明块', color: 'white' } },
      { op: 'set', collection: 'elements', doc_id: 'e99', data: { type: 'text', x: 2500, y: 0, text: '其他分区结论', size: 'large' } },
      ...['听懂', '问清', '看样', '定稿', '搭骨架', '分批做', '总验收', '收尾'].map((name, i) => ({
        op: 'set', collection: 'elements', doc_id: `e${20 + i}`,
        data: { type: 'shape', kind: 'pill', x: 20 + i * 183, y: 580, w: 118, h: 62, text: name, color: 'white' },
      })),
    ],
  }, ctx2);
  assert.equal(custom.ok, true);

  // Reject out-of-container target (e99) and wrong-role decision target (e15)
  assert.equal((await env2.call('board_progress', env2.baseInput(key2, custom.seq, {
    adoptRecordId: 'e13', adoptTargets: { conclusionId: 'e99' },
  }), ctx2)).ok, false);
  assert.equal((await env2.call('board_progress', env2.baseInput(key2, custom.seq, {
    adoptRecordId: 'e13', adoptTargets: { decisionId: 'e15' },
  }), ctx2)).ok, false);

  // Pure user layout drag before adopt is allowed and preserved; user content edit blocks adopt!
  const dragLegacy = await env2.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [{ op: 'update', collection: 'elements', doc_id: 'e14', if_version: 1, data: { x: 1040, y: 36 } }],
  }, ctx2U);
  assert.equal(dragLegacy.ok, true);

  const adoptedCustom = await env2.call('board_progress', env2.baseInput(key2, dragLegacy.seq, {
    adoptRecordId: 'e13',
    adoptTargets: {
      containerId: 'e10',
      titleId: 'e11',
      conclusionId: 'e12',
      recordId: 'e13',
      decisionId: 'e14',
      stationIds: ['e20', 'e21', 'e22', 'e23', 'e24', 'e25', 'e26', 'e27'],
    },
  }), ctx2);
  assert.equal(adoptedCustom.ok, true, JSON.stringify(adoptedCustom));
  assert.equal(adoptedCustom.action, 'adopt');
  const e14After = (await env2.call('board_read', { op: 'get', collection: 'elements', doc_id: 'e14' }, ctx2)).docs[0];
  assert.equal(e14After.data.x, 1040);
  assert.equal(e14After.data.y, 36);

  // Separate board: user hand-edited legacy conclusion BEFORE adoption -> rejected with USER_EDIT_CONFLICT!
  const env3 = makeEnv(t);
  const ctx3 = env3.ctxFor('sess-a');
  const ctx3U = env3.ctxFor('sess-user');
  const { boardKey: key3 } = await env3.call('board_open', {}, ctx3);
  const s3 = await env3.call('board_write', {
    writes: [
      { op: 'set', collection: 'elements', doc_id: 'e10', data: { type: 'container', text: '任务白板 · 当前进度', x: 0, y: 0, w: 1500, h: 700, color: 'white' } },
      { op: 'set', collection: 'elements', doc_id: 'e11', data: { type: 'text', x: 20, y: 20, text: '任务白板 · r4.0', size: 'title' } },
      { op: 'set', collection: 'elements', doc_id: 'e12', data: { type: 'text', x: 20, y: 80, text: '旧摘要', size: 'large' } },
      { op: 'set', collection: 'elements', doc_id: 'e13', data: { type: 'text', x: 20, y: 140, text: '**当前记录**\n阶段：听懂\n结论：旧摘要 [e12]', size: 'body' } },
      { op: 'set', collection: 'elements', doc_id: 'e14', data: { type: 'shape', kind: 'rounded', x: 1000, y: 20, w: 300, h: 80, text: '**要你定的 · 暂无**', color: 'white' } },
      ...['听懂', '问清', '看样', '定稿', '搭骨架', '分批做', '总验收', '收尾'].map((name, i) => ({
        op: 'set', collection: 'elements', doc_id: `e${20 + i}`,
        data: { type: 'shape', kind: 'pill', x: 20 + i * 183, y: 580, w: 118, h: 62, text: name, color: 'white' },
      })),
    ],
  }, ctx3);
  assert.equal(s3.ok, true);
  const userTouchedLegacy = await env3.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [{ op: 'update', collection: 'elements', doc_id: 'e12', if_version: 1, data: { text: '用户手改旧摘要' } }],
  }, ctx3U);
  assert.equal(userTouchedLegacy.ok, true);
  const adoptBlocked = await env3.call('board_progress', env3.baseInput(key3, userTouchedLegacy.seq, { adoptRecordId: 'e13' }), ctx3);
  assert.equal(adoptBlocked.errorCode, 'USER_EDIT_CONFLICT');
});

test('board_progress: non-overlapping placement, atomic board_revert (create & update), and NO_FREE_SPACE / BOARD_FULL', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const { boardKey } = await env.call('board_open', {}, ctxA);

  // Seed unrelated historical block at (0, 0)
  const existing = await env.call('board_write', {
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e1', data: { type: 'shape', x: 0, y: 0, w: 400, h: 300, text: '历史区' } }],
  }, ctxA);
  assert.equal(existing.ok, true);

  // Create progress zone -> placed strictly outside (0,0,400,300) + margin
  const created = await env.call('board_progress', env.baseInput(boardKey, existing.seq), ctxA);
  assert.equal(created.ok, true, JSON.stringify(created));
  const overlaps = created.box.x < 464 && 0 < created.box.x + created.box.w + 64
    && (created.box.y - 36) < 364 && 0 < created.box.y + created.box.h + 64;
  assert.equal(overlaps, false, `progress zone overlapped existing block: ${JSON.stringify(created.box)}`);

  // Update, then revert update -> previous state restored AND subsequent progress update still works!
  const upd = await env.call('board_progress', env.baseInput(boardKey, created.seq, {
    stage: '总验收', conclusion: '准备撤回的结论',
  }), ctxA);
  assert.equal(upd.ok, true);
  const revUpd = await env.call('board_revert', { fromSeq: upd.fromSeq, toSeq: upd.toSeq }, ctxA);
  assert.equal(revUpd.ok, true, JSON.stringify(revUpd));
  const conclRestored = (await env.call('board_read', { op: 'get', collection: 'elements', doc_id: created.targets.conclusionId }, ctxA)).docs[0];
  assert.equal(conclRestored.data.text, '进度维护工具已完成首版实现');

  // Re-applying progress update after revert works cleanly (no false conflict)
  const updAgain = await env.call('board_progress', env.baseInput(boardKey, revUpd.seq, {
    stage: '收尾', conclusion: '撤回后再推进到收尾',
  }), ctxA);
  assert.equal(updAgain.ok, true, JSON.stringify(updAgain));

  // Revert create on a clean board -> removes all 15 created elements AND board/progress!
  const envClean = makeEnv(t);
  const ctxC = envClean.ctxFor('sess-c');
  const { boardKey: keyC } = await envClean.call('board_open', {}, ctxC);
  const crC = await envClean.call('board_progress', envClean.baseInput(keyC, 0), ctxC);
  assert.equal(crC.ok, true);
  const revCr = await envClean.call('board_revert', { fromSeq: crC.fromSeq, toSeq: crC.toSeq }, ctxC);
  assert.equal(revCr.ok, true, JSON.stringify(revCr));
  assert.equal((await envClean.call('board_open', {}, ctxC)).elementCount, 0);
  // Creating again after reverting create works cleanly!
  const crC2 = await envClean.call('board_progress', envClean.baseInput(keyC, revCr.seq), ctxC);
  assert.equal(crC2.ok, true, JSON.stringify(crC2));
  assert.equal(crC2.action, 'create');

  // BOARD_FULL (space exhausted against 800-element limit: 790 existing + 15 > 800)
  const envFull = makeEnv(t);
  const ctxF = envFull.ctxFor('sess-f');
  const { boardKey: keyF } = await envFull.call('board_open', {}, ctxF);
  let lastSeq = 0;
  for (let start = 1; start <= 790; start += 50) {
    const batch = [];
    for (let id = start; id < start + 50 && id <= 790; id++) {
      batch.push({ op: 'set', collection: 'elements', doc_id: `e${id}`, data: { type: 'shape', x: (id % 30) * 120, y: Math.floor(id / 30) * 80, w: 80, h: 40, text: '占' } });
    }
    const w = await envFull.call('board_write', { writes: batch }, ctxF);
    assert.equal(w.ok, true);
    lastSeq = w.seq;
  }
  const fullErr = await envFull.call('board_progress', envFull.baseInput(keyF, lastSeq), ctxF);
  assert.equal(fullErr.ok, false);
  assert.equal(fullErr.errorCode, 'LIMIT_EXCEEDED');
  assert.equal(fullErr.limitReason, 'BOARD_FULL');
});

test('board_progress: max-length CJK layout stays non-overlapping, manifest whenToUse<=300, startup tools preserved, only available with the full connector', async t => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../ghost.json'), 'utf8'));
  assert.equal(manifest.version, '0.23.0');
  assert.ok([...manifest.whenToUse].length <= 300, `whenToUse exceeds 300 chars: ${[...manifest.whenToUse].length}`);
  const startup = manifest.tools.filter(tool => tool.exposure === 'startup').map(tool => tool.name);
  assert.deepEqual(startup, ['board_read', 'board_write', 'board_comment_reply']);
  const tool = manifest.tools.find(item => item.name === 'board_progress');
  assert.ok(tool, 'board_progress missing from ghost.json');
  assert.equal(manifest.mcpApps.ui.tools.board_progress, undefined, 'board_progress must not be exposed as ui tool');

  // The text-only connector has four tools (checked over stdio in daily-client.test.cjs). The full app also supports board_progress(projectName).
  const dailyMcp = fs.readFileSync(path.join(__dirname, '../../bridge/daily/mcp.cjs'), 'utf8');
  const dailyAppServer = fs.readFileSync(path.join(__dirname, '../../bridge/daily/app/server.cjs'), 'utf8');
  assert.equal(dailyMcp.includes('board_progress'), false, 'text-only bridge must not expose board_progress');
  assert.equal(dailyAppServer.includes('board_progress') && dailyAppServer.includes('projectName'), true, 'full app bridge must retain board_progress(projectName)');

  // Max-length full-width Chinese create: verify zero vertical/horizontal overlap across all 14 inner elements
  const env = makeEnv(t);
  const ctx = env.ctxFor('sess-max');
  const { boardKey } = await env.call('board_open', {}, ctx);
  const res = await env.call('board_progress', env.baseInput(boardKey, 0, {
    project: '长项目名称十个字测试',
    specVersion: 'r4.0.1-rc1',
    goal: '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥甲乙丙丁戊己庚辛壬癸',
    conclusion: '一二三四五六七八九十一二三四五六七八九十',
    nextStep: '下一步测试自动折行且不压下方元素与路线标签一共三十二个中文字',
    owner: '负责人一二三四五六七八九十甲乙丙丁戊己庚',
    pending: '请确认发布窗口与配色方案一共凑满三十二个全角中文字不溢出边界',
    verifiedVersion: '0.9.1-beta.123456',
    verifiedScope: '全量离线合成测试与蓝图排版可读性检查三十二个中文字上限校验项',
    evidence: 'ev-2026-12-13-r4-local-progress-check-01',
  }), ctx);
  assert.equal(res.ok, true, JSON.stringify(res));
  const out = await env.call('board_read', { op: 'outline' }, ctx);
  const sec = out.sections.find(s => s.id === res.targets.containerId);
  assert.ok(sec && sec.blocks.length === 14, `expected 14 blocks inside container, got ${sec?.blocks?.length}`);
  for (let i = 0; i < sec.blocks.length; i++) {
    for (let j = i + 1; j < sec.blocks.length; j++) {
      const a = sec.blocks[i].box;
      const b = sec.blocks[j].box;
      const hit = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
      assert.equal(hit, false, `overlap between ${sec.blocks[i].id} ${JSON.stringify(a)} and ${sec.blocks[j].id} ${JSON.stringify(b)}`);
    }
  }

  // Short-to-long update on newly created zone (e.g. r1 -> r1.23.11-beta.12 + long 20-char conclusion + max wrapped body): ZERO overlap!
  const envGrow = makeEnv(t);
  const ctxGrow = envGrow.ctxFor('sess-grow');
  const { boardKey: keyGrow } = await envGrow.call('board_open', {}, ctxGrow);
  const shortCreate = await envGrow.call('board_progress', envGrow.baseInput(keyGrow, 0, {
    project: '订单明细复核',
    specVersion: 'r1',
    conclusion: '已完成初稿',
    goal: '短目标',
    nextStep: '短步',
    verifiedScope: '短范围',
    evidence: 'ev-1',
  }), ctxGrow);
  assert.equal(shortCreate.ok, true, JSON.stringify(shortCreate));
  const longUpdate = await envGrow.call('board_progress', envGrow.baseInput(keyGrow, shortCreate.seq, {
    project: '订单明细复核',
    specVersion: 'r1.23.11-beta.12',
    conclusion: '第二轮复核已通过正在整理交付前的最后回执',
    goal: '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥甲乙丙丁戊己庚辛壬癸',
    nextStep: '下一步测试自动折行且不压下方元素与路线标签一共三十二个中文字',
    pending: '请确认发布窗口与配色方案一共凑满三十二个全角中文字不溢出边界',
    verifiedScope: '全量离线合成测试与蓝图排版可读性检查三十二个中文字上限校验项',
    evidence: 'ev-2026-12-13-r4-local-progress-check-01',
  }), ctxGrow);
  assert.equal(longUpdate.ok, true, JSON.stringify(longUpdate));
  const outGrow = await envGrow.call('board_read', { op: 'outline' }, ctxGrow);
  const secGrow = outGrow.sections.find(s => s.id === shortCreate.targets.containerId);
  for (let i = 0; i < secGrow.blocks.length; i++) {
    for (let j = i + 1; j < secGrow.blocks.length; j++) {
      const a = secGrow.blocks[i].box;
      const b = secGrow.blocks[j].box;
      const hit = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
      assert.equal(hit, false, `short->long overlap between ${secGrow.blocks[i].id} ${JSON.stringify(a)} and ${secGrow.blocks[j].id} ${JSON.stringify(b)}`);
    }
  }

  // Tight legacy zone: if an update would cause a NEW overlap (title wrapping onto tightly placed conclusion),
  // refuse with PROGRESS_OVERLAP without writing or moving legacy coordinates!
  const envTightLegacy = makeEnv(t);
  const ctxTL = envTightLegacy.ctxFor('sess-tl');
  const { boardKey: keyTL } = await envTightLegacy.call('board_open', {}, ctxTL);
  const tightSeed = await envTightLegacy.call('board_write', {
    writes: [
      { op: 'set', collection: 'elements', doc_id: 'e10', data: { type: 'container', text: '订单明细复核 · 当前进度', x: 0, y: 0, w: 1504, h: 854, color: 'white' } },
      { op: 'set', collection: 'elements', doc_id: 'e11', data: { type: 'text', x: 40, y: 52, text: '订单明细复核 · r1', size: 'title', wrap: 480 } },
      { op: 'set', collection: 'elements', doc_id: 'e12', data: { type: 'text', x: 40, y: 140, text: '旧结论', size: 'large', wrap: 540 } },
      { op: 'set', collection: 'elements', doc_id: 'e13', data: { type: 'text', x: 40, y: 232, text: '**当前记录**\n阶段：听懂\n结论：旧结论 [e12]', size: 'body', wrap: 490 } },
      { op: 'set', collection: 'elements', doc_id: 'e14', data: { type: 'shape', kind: 'rounded', x: 1110, y: 64, w: 350, h: 100, text: '**要你定的 · 暂无**', size: 'body', color: 'white' } },
      ...['听懂', '问清', '看样', '定稿', '搭骨架', '分批做', '总验收', '收尾'].map((name, i) => ({
        op: 'set', collection: 'elements', doc_id: `e${20 + i}`,
        data: { type: 'shape', kind: 'pill', x: 40 + i * 183, y: 695, w: 118, h: 62, text: name, size: 'body', color: 'white' },
      })),
    ],
  }, ctxTL);
  assert.equal(tightSeed.ok, true);
  // Adopting with short r1 fits cleanly; updating to long r1.23.11-beta.12 wraps title onto e12 -> PROGRESS_OVERLAP!
  const adoptTight = await envTightLegacy.call('board_progress', envTightLegacy.baseInput(keyTL, tightSeed.seq, {
    project: '订单明细复核', specVersion: 'r1', conclusion: '简短结论', adoptRecordId: 'e13',
  }), ctxTL);
  assert.equal(adoptTight.ok, true, JSON.stringify(adoptTight));
  const overlapReject = await envTightLegacy.call('board_progress', envTightLegacy.baseInput(keyTL, adoptTight.seq, {
    project: '订单明细复核', specVersion: 'r1.23.11-beta.12', conclusion: '简短结论',
  }), ctxTL);
  assert.equal(overlapReject.ok, false);
  assert.equal(overlapReject.errorCode, 'PROGRESS_OVERLAP');
  assert.equal((await envTightLegacy.call('board_open', {}, ctxTL)).seq, adoptTight.seq);
});

test('0.14.2 进度区年龄：满 7 天才提醒；挪位置不算更新；首屏列表带时间；页面与后台天数一致', async t => {
  const env = makeEnv(t);
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  const DAY = 86400000;
  const start = Date.UTC(2026, 11, 1, 8);
  Date.now = () => start;

  const opened = await env.call('board_open');
  assert.deepEqual(opened.progressHealth, { status: 'none', recordId: null }, '没有进度区时不带时间');
  assert.equal('progressUpdatedAt' in await env.call('board_read', { op: 'list', peek: true }), false);
  const made = await env.call('board_progress', env.baseInput(opened.boardKey, opened.seq));
  assert.equal(made.ok, true, JSON.stringify(made));

  Date.now = () => start + 7 * DAY - 1;
  const fresh = await env.call('board_open');
  assert.equal(fresh.progressHealth.daysSinceUpdate, 6);
  assert.equal(fresh.progressHealth.updatedAt, new Date(start).toISOString());
  assert.equal('stale' in fresh.progressHealth, false);

  // 挪标题的位置：进度没有更新，年龄照旧
  const title = (await env.call('board_read', { op: 'get', collection: 'elements', doc_id: made.targets.titleId })).docs[0];
  const moved = await env.call('board_write', { writes: [{ op: 'update', collection: 'elements', doc_id: title.doc_id,
    data: { x: title.data.x + 4 }, if_version: title.version }] });
  assert.equal(moved.ok, true, JSON.stringify(moved));

  Date.now = () => start + 7 * DAY;
  for (const read of [['board_open'], ['board_read', { op: 'outline' }], ['board_read', { op: 'handoff' }]]) {
    const result = await env.call(...read);
    const { progressHealth } = result;
    assert.match(RESULT_TEXT_FOR_TEST(read[0], result), /进度区已经 7 天没更新/, read.join());
    assert.equal(progressHealth.status, 'ok');
    assert.equal(progressHealth.daysSinceUpdate, 7, read.join());
    assert.equal(progressHealth.stale, true);
  }
  assert.equal((await env.call('board_read', { op: 'list', peek: true })).progressUpdatedAt, start);
  assert.equal('progressUpdatedAt' in await env.call('board_read', { op: 'list' }), false, '只给页面，不给 agent 加字段');

  const seq = (await env.call('board_open')).seq;
  const again = await env.call('board_progress', env.baseInput(opened.boardKey, seq, { conclusion: '第二版已经交付' }));
  assert.equal(again.ok, true, JSON.stringify(again));
  const after = await env.call('board_open');
  assert.equal(after.progressHealth.daysSinceUpdate, 0);
  assert.equal('stale' in after.progressHealth, false);

  // 撤回创建：板上已经没有进度区，首屏不能还带着旧时间
  const env2 = makeEnv(t);
  const o2 = await env2.call('board_open');
  const m2 = await env2.call('board_progress', env2.baseInput(o2.boardKey, o2.seq));
  const undone = await env2.call('board_revert', { fromSeq: m2.fromSeq, toSeq: m2.toSeq });
  assert.equal(undone.ok, true, JSON.stringify(undone));
  assert.equal('progressUpdatedAt' in await env2.call('board_read', { op: 'list', peek: true }), false);

  const days = file => fs.readFileSync(path.join(__dirname, file), 'utf8').match(/const PROGRESS_STALE_DAYS = (\d+);/)[1];
  assert.equal(days('../main.js'), days('../ui/board.html'));
});

test('board_progress bilingual: English stage aliases, unverified equivalence, fake-verified block, event writes, English snapshot without altering user content', async t => {
  const env = makeEnv(t);
  const ctx = env.ctxFor('sess-en-prog');
  const { boardKey } = await env.call('board_open', {}, ctx);

  // 1. Block English verified/passed claim when unverified
  const fakeEn = await env.call('board_progress', {
    boardKey, expectedSeq: 0, project: 'Billing', goal: 'Ship CSV export retry', specVersion: 'v2.0',
    stage: 'build', conclusion: 'All tests passed', nextStep: 'Run canary', owner: 'Codex',
    pending: 'none', verifiedVersion: 'unverified', verifiedScope: 'unverified', evidence: 'unverified',
  }, ctx);
  assert.equal(fakeEn.ok, false);
  assert.equal(fakeEn.errorCode, 'INVALID_PROGRESS');
  assert.equal(fakeEn.field, 'conclusion');

  // 2. Partial unverified rejected
  const partialUnv = await env.call('board_progress', {
    boardKey, expectedSeq: 0, project: 'Billing', goal: 'Ship CSV export retry', specVersion: 'v2.0',
    stage: 'build', conclusion: 'Retry loop ready', nextStep: 'Run canary', owner: 'Codex',
    pending: 'none', verifiedVersion: 'unverified', verifiedScope: 'csv-export', evidence: 'unverified',
  }, ctx);
  assert.equal(partialUnv.ok, false);
  assert.equal(partialUnv.errorCode, 'INVALID_PROGRESS');

  // 3. Create with English stage alias 'build' + 'unverified'
  const created = await env.call('board_progress', {
    boardKey, expectedSeq: 0, project: 'Billing', goal: 'Ship CSV export retry', specVersion: 'v2.0',
    stage: 'build', conclusion: 'Retry loop ready', nextStep: 'Run canary', owner: 'Codex',
    pending: 'Admins only?', verifiedVersion: 'unverified', verifiedScope: 'unverified', evidence: 'unverified',
  }, ctx);
  assert.equal(created.ok, true, JSON.stringify(created));

  // Verify docs/board.md renders English automatic progress labels while keeping user text intact
  const mdPath = path.join(env.fake.workdir, 'docs/board.md');
  const md1 = fs.readFileSync(mdPath, 'utf8');
  assert.match(md1, /Billing · Current progress/);
  assert.match(md1, /Current status/);
  assert.match(md1, /Stage: Build/);
  assert.match(md1, /Last verified: Unverified/);
  assert.match(md1, /Ship CSV export retry/);
  assert.match(md1, /Admins only\?/);

  // 4. Event write with English stage alias 'verify' and fake-verified event.title rejection
  const recDoc = (await env.call('board_read', { op: 'get', collection: 'elements', doc_id: created.targets.recordId }, ctx)).docs[0];
  const badEv = await env.call('board_progress', {
    boardKey, expectedSeq: created.seq, project: 'Billing',
    event: {
      requestId: 'ev-bad-01', itemId: 'retry-fix', recordId: created.targets.recordId, recordVersion: recDoc.version,
      kind: 'delivered', title: 'verified', nextStep: 'Review PR', owner: 'Codex',
      source: 'commit-abc123', checkedAt: '2026-12-29T10:00:00Z', stage: 'verify',
    },
  }, ctx);
  assert.equal(badEv.ok, false);
  assert.equal(badEv.errorCode, 'INVALID_PROGRESS');

  const okEv = await env.call('board_progress', {
    boardKey, expectedSeq: created.seq, project: 'Billing',
    event: {
      requestId: 'ev-ok-01', itemId: 'retry-fix', recordId: created.targets.recordId, recordVersion: recDoc.version,
      kind: 'delivered', title: 'Retry fix', nextStep: 'Review PR', owner: 'Codex',
      source: 'commit-abc123', checkedAt: '2026-12-29T10:00:00Z', stage: 'verify',
    },
  }, ctx);
  assert.equal(okEv.ok, true, JSON.stringify(okEv));
  const md2 = fs.readFileSync(mdPath, 'utf8');
  assert.match(md2, /Stage: Verify/);
  assert.match(md2, /Delivered \(pending review\)/);
  assert.match(md2, /Work items/);

  // 5. Real combined event path: passed(Sign in) -> blocked(QA gate) -> failed(QA gate) (open blocker)
  // Verify docs/board.md snapshot AND share text (both with and without label) render exact English suffixes with zero CJK / zero "未Passed"
  const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
  let recVer = (await env.call('board_read', { op: 'get', collection: 'elements', doc_id: created.targets.recordId }, ctx)).docs[0].version;
  let curSeq = okEv.seq;

  const evPassed = await env.call('board_progress', {
    boardKey, expectedSeq: curSeq, project: 'Billing',
    event: {
      requestId: 'ev-signin-pass', itemId: 'sign-in', recordId: created.targets.recordId, recordVersion: recVer,
      kind: 'passed', title: 'Sign in', nextStep: 'Run QA gate', owner: 'Codex',
      source: 'ci-run-101', checkedAt: '2026-12-29T10:10:00Z', version: 'v2.0', scope: 'auth-smoke', stage: 'verify',
    },
  }, ctx);
  assert.equal(evPassed.ok, true, JSON.stringify(evPassed));
  curSeq = evPassed.seq;
  recVer = (await env.call('board_read', { op: 'get', collection: 'elements', doc_id: created.targets.recordId }, ctx)).docs[0].version;

  const evBlocked = await env.call('board_progress', {
    boardKey, expectedSeq: curSeq, project: 'Billing',
    event: {
      requestId: 'ev-qa-block', itemId: 'qa-gate', recordId: created.targets.recordId, recordVersion: recVer,
      kind: 'blocked', title: 'QA gate', nextStep: 'Fix token leak', owner: 'Codex',
      source: 'qa-report-201', checkedAt: '2026-12-29T10:15:00Z',
    },
  }, ctx);
  assert.equal(evBlocked.ok, true, JSON.stringify(evBlocked));
  curSeq = evBlocked.seq;
  recVer = (await env.call('board_read', { op: 'get', collection: 'elements', doc_id: created.targets.recordId }, ctx)).docs[0].version;

  const evFailed = await env.call('board_progress', {
    boardKey, expectedSeq: curSeq, project: 'Billing',
    event: {
      requestId: 'ev-qa-fail', itemId: 'qa-gate', recordId: created.targets.recordId, recordVersion: recVer,
      kind: 'failed', title: 'QA gate', nextStep: 'Re-run after fix', owner: 'Codex',
      source: 'qa-report-202', checkedAt: '2026-12-29T10:20:00Z', version: 'v2.0', scope: 'full-suite', stage: 'verify',
    },
  }, ctx);
  assert.equal(evFailed.ok, true, JSON.stringify(evFailed));
  curSeq = evFailed.seq;

  // docs/board.md auto-snapshot: preserves auto-sync HTML marker + full English header/body/comments, zero CJK, zero "未Passed"
  const mdCombined = fs.readFileSync(mdPath, 'utf8');
  assert.match(mdCombined, /^<!-- task-whiteboard:auto-sync board=[a-f0-9]{16} seq=\d+ -->/m);
  assert.match(mdCombined, /^# Task Whiteboard$/m);
  assert.match(mdCombined, /Synced to seq \d+/);
  assert.match(mdCombined, /^## Billing · Current progress$/m);
  assert.match(mdCombined, /Delivery path/);
  assert.match(mdCombined, /QA gate: Failed \(agent report\) \(blocker open\)/);
  assert.match(mdCombined, /Sign in: Passed \(agent report\)/);
  assert.match(mdCombined, /^## Open Comments$/m);
  assert.doesNotMatch(mdCombined, /未Passed/);
  assert.equal(CJK_RE.test(mdCombined), false, `English docs/board.md leaked CJK:\n${mdCombined}`);

  // Share Markdown (even WITHOUT label!): stays 100% English with exact anchored suffixes
  const shareNoLabel = await env.call('board_page_share', { expectedSession: ctx.session_id, action: 'text' }, ctx);
  assert.equal(shareNoLabel.ok, true, JSON.stringify(shareNoLabel));
  assert.match(shareNoLabel.text, /^# Task Whiteboard$/m);
  assert.match(shareNoLabel.text, /From Task Whiteboard \(/);
  assert.match(shareNoLabel.text, /QA gate: Failed \(agent report\) \(blocker open\)/);
  assert.match(shareNoLabel.text, /Sign in: Passed \(agent report\)/);
  assert.match(shareNoLabel.text, /Delivery path/);
  assert.doesNotMatch(shareNoLabel.text, /未Passed/);
  assert.equal(CJK_RE.test(shareNoLabel.text), false, `English share text (no label) leaked CJK:\n${shareNoLabel.text}`);

  // Explicit lang: 'zh' overrides English Billing project content & label (Blocker 2 regression)
  const shareExplicitZh = await env.call('board_page_share', { expectedSession: ctx.session_id, action: 'text', lang: 'zh', label: 'Billing board' }, ctx);
  assert.equal(shareExplicitZh.ok, true, JSON.stringify(shareExplicitZh));
  assert.match(shareExplicitZh.text, /^# 任务白板$/m);
  assert.match(shareExplicitZh.text, /来自任务白板「/);
  assert.match(shareExplicitZh.text, /^## Billing · 当前进度$/m);
  assert.ok(shareExplicitZh.text.includes('QA gate：未通过（Agent 报告）（阻塞未解除）'), shareExplicitZh.text);
  assert.ok(shareExplicitZh.text.includes('Sign in：通过（Agent 报告）'), shareExplicitZh.text);
  assert.ok(shareExplicitZh.text.includes('交付路线'), shareExplicitZh.text);
  assert.ok(shareExplicitZh.text.includes('Ship CSV export retry'), 'User text must remain untouched');
  assert.doesNotMatch(shareExplicitZh.text, /Current progress|Failed \(agent report\)|Passed \(agent report\)|Delivery path/);

  // Explicit lang: 'en' overrides Chinese label on the same board
  const shareExplicitEn = await env.call('board_page_share', { expectedSession: ctx.session_id, action: 'text', lang: 'en', label: '整块白板' }, ctx);
  assert.equal(shareExplicitEn.ok, true, JSON.stringify(shareExplicitEn));
  assert.match(shareExplicitEn.text, /^# Task Whiteboard$/m);
  assert.match(shareExplicitEn.text, /From Task Whiteboard \(/);
  assert.ok(shareExplicitEn.text.includes('QA gate: Failed (agent report) (blocker open)'), shareExplicitEn.text);
  assert.ok(shareExplicitEn.text.includes('Sign in: Passed (agent report)'), shareExplicitEn.text);
  assert.ok(shareExplicitEn.text.includes('Delivery path'), shareExplicitEn.text);

  // Invalid lang rejected cleanly
  assert.equal((await env.call('board_page_share', { expectedSession: ctx.session_id, action: 'text', lang: 'fr' }, ctx)).errorCode, 'INVALID_READ');

  // 6. User-written conclusion containing identical Chinese phrases must NOT be mis-translated in EN share
  const userProseUpd = await env.call('board_progress', {
    boardKey, expectedSeq: curSeq, project: 'Billing', goal: 'Ship CSV export retry', specVersion: 'v2.0',
    stage: 'verify', conclusion: '说明：未通过（Agent 报告）样例', nextStep: 'Check prose', owner: 'Codex',
    pending: 'none', verifiedVersion: 'v2.0', verifiedScope: 'full-suite', evidence: 'qa-report-202',
  }, ctx);
  assert.equal(userProseUpd.ok, true, JSON.stringify(userProseUpd));
  curSeq = userProseUpd.seq;
  const shareWithProse = await env.call('board_page_share', { expectedSession: ctx.session_id, action: 'text', label: 'Full board' }, ctx);
  assert.equal(shareWithProse.ok, true);
  assert.ok(shareWithProse.text.includes('说明：未通过（Agent 报告）样例'), `User prose must not be corrupted:\n${shareWithProse.text}`);
  assert.doesNotMatch(shareWithProse.text, /未Passed/);

  // 7. All 8 English aliases are accepted
  for (const alias of ['understand', 'clarify', 'preview', 'plan', 'scaffold', 'build', 'verify', 'finish']) {
    const upd = await env.call('board_progress', {
      boardKey, expectedSeq: curSeq, project: 'Billing', goal: 'Ship CSV export retry', specVersion: 'v2.0',
      stage: alias, conclusion: `Stage ${alias}`, nextStep: 'Continue', owner: 'Codex',
      pending: 'none', verifiedVersion: 'unverified', verifiedScope: 'unverified', evidence: 'unverified',
    }, ctx);
    assert.equal(upd.ok, true, `${alias}: ${JSON.stringify(upd)}`);
    curSeq = upd.seq;
  }
});
