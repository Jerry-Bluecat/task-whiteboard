'use strict';
// PRD r4.0 H02 / H03 / H04 kernel & collaboration verification tests.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createBoardBackend } = require('../main.js');
const { createFakeHost } = require('../../work/agy-preview/fake-host.cjs');

function makeEnv(t) {
  const fake = createFakeHost();
  t.after(() => fake.close());
  const backend = createBoardBackend(fake);
  let callN = 0;

  const ctxFor = (sessionId, extra = {}) => ({
    session_id: sessionId,
    workdir: fake.workdir,
    workdir_is_local: true,
    workdir_is_read_only: false,
    ...extra,
  });

  const call = (tool, args = {}, ctx = ctxFor('sess-a')) => {
    const callId = `r4-${++callN}`;
    fake.activeCalls?.add(callId);
    return backend.handle({ tool, callId, args: { ...args, session_context: ctx } });
  };

  return { fake, backend, ctxFor, call };
}

// ============================================================================
// H02: Independent incremental read (sinceSeq/toSeq/truncation/reset) & scoped revert
// ============================================================================

test('H02: independent per-session incremental changes, bounded replay, truncation recovery, and >500 reset', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-agent-a');
  const ctxB = env.ctxFor('sess-agent-b');
  const ctxUser = env.ctxFor('sess-user-page');

  // Seed e1 by Agent A
  const w1 = await env.call('board_write', {
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e1', data: { type: 'shape', x: 0, y: 0, w: 120, h: 60, text: '初始' } }],
  }, ctxA);
  assert.equal(w1.ok, true);

  // Agent A reads changes up to current seq (advances A's cursor to seq=1)
  const a0 = await env.call('board_read', { op: 'changes', sinceSeq: 0 }, ctxA);
  assert.equal(a0.ok, true);
  assert.equal(a0.changes.length, 1);
  assert.equal(a0.changes[0].doc_id, 'e1');
  assert.equal(a0.resetRequired, false);
  assert.equal(a0.truncated, false);
  assert.equal(a0.changes[0].actorId.includes('sess-agent-a'), false, 'must never expose raw session_id');

  // Alex (user) edits e1, then Agent B writes e6
  const uEdit = await env.call('board_page_commit', {
    expectedSession: 'sess-user-page',
    writes: [{ op: 'update', collection: 'elements', doc_id: 'e1', if_version: 1, data: { text: 'Alex 改过' } }],
  }, ctxUser);
  assert.equal(uEdit.ok, true);

  const bWrite = await env.call('board_write', {
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e6', data: { type: 'shape', x: 200, y: 0, w: 120, h: 60, text: 'B 新建' } }],
  }, ctxB);
  assert.equal(bWrite.ok, true);

  // Agent A calls parameterless changes -> resumes from A's own cursor (1), seeing BOTH Alex's e1 and B's e6!
  const aDelta = await env.call('board_read', { op: 'changes' }, ctxA);
  assert.equal(aDelta.ok, true);
  assert.deepEqual(aDelta.changes.map(c => [c.doc_id, c.actor]), [['e1', 'user'], ['e6', 'agent']]);
  assert.equal(aDelta.cursor, bWrite.seq);

  // Bounded historical replay of already-consumed interval [0, uEdit.seq] does NOT rewind A's cursor
  const replay = await env.call('board_read', { op: 'changes', sinceSeq: 0, toSeq: uEdit.seq }, ctxA);
  assert.equal(replay.ok, true);
  assert.deepEqual(replay.changes.map(c => c.seq), [1, 2]);
  assert.equal(replay.cursor, bWrite.seq, 'replaying earlier range must not rewind cursor');

  // Truncation recovery via limit: 1
  const page1 = await env.call('board_read', { op: 'changes', sinceSeq: 0, limit: 1 }, ctxB);
  assert.equal(page1.ok, true);
  assert.equal(page1.truncated, true);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.changes.length, 1);
  assert.equal(page1.nextSeq, 1);

  const page2 = await env.call('board_read', { op: 'changes', sinceSeq: page1.nextSeq, limit: 10 }, ctxB);
  assert.equal(page2.ok, true);
  assert.equal(page2.truncated, false);
  assert.equal(page2.hasMore, false);
  assert.deepEqual(page2.changes.map(c => c.seq), [2, 3]);

  // Discontinuity: cursor ahead of board seq -> resetRequired
  const ahead = await env.call('board_read', { op: 'changes', sinceSeq: 999 }, ctxA);
  assert.equal(ahead.ok, true);
  assert.equal(ahead.resetRequired, true);
  assert.deepEqual(ahead.changes, []);

  // Invalid bounds: toSeq < sinceSeq
  const badRange = await env.call('board_read', { op: 'changes', sinceSeq: 3, toSeq: 1 }, ctxA);
  assert.equal(badRange.errorCode, 'INVALID_READ');

  // >500 changes discontinuity -> resetRequired: true, recoverable via full list
  for (let i = 0; i < 11; i++) {
    const batch = [];
    for (let j = 0; j < 50; j++) {
      const id = `e${10 + i * 50 + j}`;
      batch.push({ op: 'set', collection: 'elements', doc_id: id, data: { type: 'shape', x: j * 10, y: i * 10, w: 40, h: 40, text: id } });
    }
    assert.equal((await env.call('board_write', { writes: batch }, ctxB)).ok, true);
  }
  const tooFar = await env.call('board_read', { op: 'changes', sinceSeq: 0 }, ctxA);
  assert.equal(tooFar.ok, true);
  assert.equal(tooFar.resetRequired, true);
  assert.equal(tooFar.truncated, true);
  // Recover via full list (all collections)
  const full = await env.call('board_read', { op: 'list' }, ctxA);
  assert.equal(full.ok, true);
  assert.equal(full.hasMore, false);
  // After full list, parameterless changes resumes cleanly with 0 changes
  const afterReset = await env.call('board_read', { op: 'changes' }, ctxA);
  assert.equal(afterReset.ok, true);
  assert.equal(afterReset.resetRequired, false);
  assert.equal(afterReset.changes.length, 0);

  // Per-collection cursor isolation: reading comments must NOT consume unread elements changes,
  // and explicit [sinceSeq, toSeq] replay must NOT mutate any cursor!
  const ctxC = env.ctxFor('sess-agent-c');
  const uNew = await env.call('board_page_commit', {
    expectedSession: 'sess-user-page',
    writes: [{ op: 'update', collection: 'elements', doc_id: 'e1', if_version: 2, data: { text: 'Alex 再改' } }],
  }, ctxUser);
  assert.equal(uNew.ok, true);
  // Initialize C's elements cursor to uNew.seq - 1, then read comments up to uNew.seq
  const cSeed = await env.call('board_read', { op: 'changes', collection: 'elements', sinceSeq: uNew.seq - 1, toSeq: uNew.seq - 1 }, ctxC);
  assert.equal(cSeed.ok, true);
  assert.equal(cSeed.cursor, 0, 'explicit [sinceSeq, toSeq] replay must NOT move cursor');
  const cComments = await env.call('board_read', { op: 'changes', collection: 'comments', sinceSeq: uNew.seq - 1 }, ctxC);
  assert.equal(cComments.ok, true);
  const cElements = await env.call('board_read', { op: 'changes', collection: 'elements', sinceSeq: uNew.seq - 1 }, ctxC);
  assert.equal(cElements.ok, true);
  assert.ok(cElements.changes.some(c => c.doc_id === 'e1' && c.seq === uNew.seq), 'comments read must not swallow elements change');
});

test('H02: board_revert enforces identity & batch isolation (own OK; other agent, same-name, user, legacy rejected; page still works)', async t => {
  const env = makeEnv(t);
  // Two distinct sessions with the EXACT same display label "AGY"
  const ctxA1 = env.ctxFor('sess-agy-1', { actor_label: 'AGY' });
  const ctxA2 = env.ctxFor('sess-agy-2', { actor_label: 'AGY' });
  const ctxUser = env.ctxFor('sess-user');

  // Insert a legacy v1-style agent row with actor_id = NULL directly into SQLite
  const opened = await env.call('board_open', {}, ctxA1);
  const dbPath = `boards/${opened.boardKey}/board.sqlite`;
  await env.fake.library({
    op: 'db.exec',
    dbPath,
    sql: `INSERT INTO board_changes(seq, collection, doc_id, op, version, data, actor, committedAt, batch, revert_of, actor_id)
          VALUES (1, 'elements', 'e1', 'set', 1, ?, 'agent', 1000, 1, NULL, NULL)`,
    params: [JSON.stringify({ type: 'shape', x: 0, y: 0, w: 100, h: 60, text: '历史旧写' })],
  });

  // Agent A1 cannot revert legacy NULL-owner batch
  const revLegacy = await env.call('board_revert', { fromSeq: 1, toSeq: 1 }, ctxA1);
  assert.equal(revLegacy.ok, false);
  assert.equal(revLegacy.errorCode, 'REVERT_LEGACY_OWNER_UNKNOWN');

  // User page CAN still revert legacy batch (backward compatibility)
  const pageRevLegacy = await env.call('board_page_revert', { expectedSession: 'sess-user', fromSeq: 1, toSeq: 1 }, ctxUser);
  assert.equal(pageRevLegacy.ok, true);

  // User writes e2
  const userWrite = await env.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e2', data: { type: 'shape', x: 10, y: 10, w: 100, h: 60, text: 'Alex 块' } }],
  }, ctxUser);
  assert.equal(userWrite.ok, true);

  // Agent A1 cannot revert Alex's edit
  const revUser = await env.call('board_revert', { fromSeq: userWrite.seq, toSeq: userWrite.seq }, ctxA1);
  assert.equal(revUser.ok, false);
  assert.equal(revUser.errorCode, 'REVERT_MIXED');

  // Agent A1 writes e3, Agent A2 (same display name!) writes e4
  const wA1 = await env.call('board_write', {
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e3', data: { type: 'shape', x: 100, y: 10, w: 100, h: 60, text: 'A1 块' } }],
  }, ctxA1);
  const wA2 = await env.call('board_write', {
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e4', data: { type: 'shape', x: 250, y: 10, w: 100, h: 60, text: 'A2 块' } }],
  }, ctxA2);
  assert.equal(wA1.ok, true);
  assert.equal(wA2.ok, true);

  // A1 cannot revert A2's batch (same name, different identity!)
  const revOther = await env.call('board_revert', { fromSeq: wA2.batch, toSeq: wA2.seq }, ctxA1);
  assert.equal(revOther.ok, false);
  assert.equal(revOther.errorCode, 'REVERT_OTHER_AGENT');

  // A1 CAN revert A1's own batch
  const revOwn = await env.call('board_revert', { fromSeq: wA1.batch, toSeq: wA1.seq }, ctxA1);
  assert.equal(revOwn.ok, true);
  const checkE3 = await env.call('board_read', { op: 'get', collection: 'elements', doc_id: 'e3' }, ctxA1);
  assert.equal(checkE3.docs.length, 0, 'e3 reverted');
  const checkE4 = await env.call('board_read', { op: 'get', collection: 'elements', doc_id: 'e4' }, ctxA1);
  assert.equal(checkE4.docs.length, 1, 'A2 e4 untouched');
  const checkE2 = await env.call('board_read', { op: 'get', collection: 'elements', doc_id: 'e2' }, ctxA1);
  assert.equal(checkE2.docs.length, 1, 'Alex e2 untouched');
});

// ============================================================================
// H03: Comment action lifecycle, delivery gate, revision/version checks, atomic execute, idempotency
// ============================================================================

test('H03: ordinary discussion untouched; delivered action supports claim/execute/block/verify with atomic rollback & idempotency', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a', { actor_label: 'AGY' });
  const ctxB = env.ctxFor('sess-b', { actor_label: 'Codex' });
  const ctxUser = env.ctxFor('sess-user');

  // Create target block e1
  assert.equal((await env.call('board_write', {
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e1', data: { type: 'shape', x: 0, y: 0, w: 160, h: 80, text: '初稿', color: 'white' } }],
  }, ctxA)).ok, true);

  // User leaves an UNSENT ordinary comment c1 -> cannot be claimed!
  const c1 = await env.call('board_page_comment', {
    expectedSession: 'sess-user', action: 'create', on: 'e1', at: { x: 160, y: 0 }, text: '随便聊聊，先不发给 agent',
  }, ctxUser);
  assert.equal(c1.ok, true);

  const claimUnsent = await env.call('board_comment_action', { action: 'claim', thread_id: 'c1' }, ctxA);
  assert.equal(claimUnsent.ok, false);
  assert.equal(claimUnsent.errorCode, 'ACTION_NOT_DELIVERED');

  // Ordinary reply ("收到") does NOT create action state
  assert.equal((await env.call('board_comment_reply', { thread_id: 'c1', text: '收到' }, ctxA)).ok, true);
  const st0 = await env.call('board_comment_action', { action: 'status', thread_id: 'c1' }, ctxA);
  assert.equal(st0.ok, true);
  assert.equal(st0.action, null, 'replying 收到 must NOT turn comment into completed/claimed action');

  // User explicitly sends c1 to agent
  const sent1 = await env.call('board_page_comment', {
    expectedSession: 'sess-user', action: 'sent', thread_id: 'c1', expect: '随便聊聊，先不发给 agent', sentAt: 1000,
  }, ctxUser);
  assert.equal(sent1.ok, true);

  // Agent A claims c1
  const claimed = await env.call('board_comment_action', { action: 'claim', thread_id: 'c1' }, ctxA);
  assert.equal(claimed.ok, true);
  assert.equal(claimed.action.status, 'claimed');
  assert.equal(claimed.action.targetVersion, 1);
  assert.equal(claimed.action.ownerId.includes('sess-a'), false, 'never expose raw session_id');

  // Agent B tries to double-claim -> rejected!
  const steal = await env.call('board_comment_action', { action: 'claim', thread_id: 'c1' }, ctxB);
  assert.equal(steal.ok, false);
  assert.equal(steal.errorCode, 'ACTION_ALREADY_CLAIMED');

  // Atomic execute rollback: stale if_version=99 on writes must fail BOTH board write AND comment action!
  const badExec = await env.call('board_comment_action', {
    action: 'execute',
    thread_id: 'c1',
    msg_rev: claimed.action.msgRev,
    request_id: 'req-bad-1',
    writes: [{ op: 'update', collection: 'elements', doc_id: 'e1', if_version: 99, data: { color: 'blue' } }],
  }, ctxA);
  assert.equal(badExec.ok, false);
  assert.equal(badExec.errorCode, 'VERSION_CONFLICT');
  const afterBad = await env.call('board_comment_action', { action: 'status', thread_id: 'c1' }, ctxA);
  assert.equal(afterBad.action.status, 'claimed', 'rollback kept status=claimed');

  // Claimed without execute CANNOT directly verify -> ACTION_NOT_EXECUTED
  const verifyBeforeExec = await env.call('board_comment_action', {
    action: 'verify', thread_id: 'c1', msg_rev: claimed.action.msgRev, evidence: '未执行就验收',
  }, ctxA);
  assert.equal(verifyBeforeExec.ok, false);
  assert.equal(verifyBeforeExec.errorCode, 'ACTION_NOT_EXECUTED');

  // Sibling-only write MUST preserve target element version (e1 v1), NOT clear it to null!
  const sibExec = await env.call('board_comment_action', {
    action: 'execute',
    thread_id: 'c1',
    msg_rev: claimed.action.msgRev,
    request_id: 'req-sibling-1',
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e2', data: { type: 'shape', x: 200, y: 0, w: 120, h: 60, text: '兄弟块' } }],
  }, ctxA);
  assert.equal(sibExec.ok, true);
  assert.equal(sibExec.action.targetVersion, 1, 'writing sibling e2 must preserve target e1 version=1');

  // Valid atomic execute: updates e1 AND advances action to executing in ONE commit
  const exec1 = await env.call('board_comment_action', {
    action: 'execute',
    thread_id: 'c1',
    msg_rev: claimed.action.msgRev,
    expected_element_version: 1,
    request_id: 'req-exec-1',
    writes: [{ op: 'update', collection: 'elements', doc_id: 'e1', if_version: 1, data: { color: 'blue', text: '已改蓝' } }],
    note: '已改成蓝色',
  }, ctxA);
  assert.equal(exec1.ok, true);
  assert.equal(exec1.action.status, 'executing');
  assert.equal(exec1.action.targetVersion, 2);

  // Lost-response retry with same request_id + same payload -> idempotent replay, NO second write!
  const seqBeforeRetry = exec1.seq;
  const retrySame = await env.call('board_comment_action', {
    action: 'execute',
    thread_id: 'c1',
    msg_rev: claimed.action.msgRev,
    expected_element_version: 1,
    request_id: 'req-exec-1',
    writes: [{ op: 'update', collection: 'elements', doc_id: 'e1', if_version: 1, data: { color: 'blue', text: '已改蓝' } }],
    note: '已改成蓝色',
  }, ctxA);
  assert.equal(retrySame.ok, true);
  assert.equal(retrySame.idempotentReplay, true);
  assert.equal(retrySame.seq, seqBeforeRetry);
  const e1Now = await env.call('board_read', { op: 'get', collection: 'elements', doc_id: 'e1' }, ctxA);
  assert.equal(e1Now.docs[0].version, 2, 'retry must NOT write twice');

  // Same request_id with DIFFERENT payload -> IDEMPOTENCY_CONFLICT
  const retryDiff = await env.call('board_comment_action', {
    action: 'execute',
    thread_id: 'c1',
    msg_rev: claimed.action.msgRev,
    request_id: 'req-exec-1',
    writes: [{ op: 'update', collection: 'elements', doc_id: 'e1', if_version: 1, data: { color: 'green' } }],
  }, ctxA);
  assert.equal(retryDiff.ok, false);
  assert.equal(retryDiff.errorCode, 'IDEMPOTENCY_CONFLICT');

  // Verify requires non-empty evidence
  const noEvidence = await env.call('board_comment_action', {
    action: 'verify', thread_id: 'c1', msg_rev: claimed.action.msgRev, evidence: '   ',
  }, ctxA);
  assert.equal(noEvidence.ok, false);
  assert.equal(noEvidence.errorCode, 'INVALID_COMMENT');

  // Verify succeeds with evidence, NEVER resolves the thread!
  const verified = await env.call('board_comment_action', {
    action: 'verify',
    thread_id: 'c1',
    msg_rev: claimed.action.msgRev,
    expected_element_version: 2,
    evidence: '已核对 e1 v2 颜色为 blue、文案为「已改蓝」',
  }, ctxA);
  assert.equal(verified.ok, true);
  assert.equal(verified.action.status, 'verified');
  assert.equal(verified.action.evidenceCount, 1);

  // Verified action CANNOT execute a second write without a new delivery, and refusal leaves zero board changes!
  const seqAfterVerify = verified.seq;
  const execAfterVerify = await env.call('board_comment_action', {
    action: 'execute',
    thread_id: 'c1',
    msg_rev: claimed.action.msgRev,
    request_id: 'req-after-verify',
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e9', data: { type: 'shape', x: 400, y: 0, w: 100, h: 60, text: '不应写入' } }],
  }, ctxA);
  assert.equal(execAfterVerify.ok, false);
  assert.equal(execAfterVerify.errorCode, 'ACTION_ALREADY_VERIFIED');
  const openCheck = await env.call('board_open', {}, ctxA);
  assert.equal(openCheck.seq, seqAfterVerify, 'rejected execute after verify must leave zero board mutations');
  // Original request_id idempotent replay STILL returns original result even after verify!
  const replayAfterVerify = await env.call('board_comment_action', {
    action: 'execute',
    thread_id: 'c1',
    msg_rev: claimed.action.msgRev,
    expected_element_version: 1,
    request_id: 'req-exec-1',
    writes: [{ op: 'update', collection: 'elements', doc_id: 'e1', if_version: 1, data: { color: 'blue', text: '已改蓝' } }],
    note: '已改成蓝色',
  }, ctxA);
  assert.equal(replayAfterVerify.ok, true);
  assert.equal(replayAfterVerify.idempotentReplay, true);

  // Check thread is STILL unresolved (only user resolves) and visible in outline without session_id leak
  const out = await env.call('board_read', { op: 'outline' }, ctxA);
  assert.equal(out.ok, true);
  const c1Out = out.threads.find(x => x.id === 'c1');
  assert.equal(c1Out.resolved, false);
  assert.equal(c1Out.action.status, 'verified');
  assert.equal(JSON.stringify(c1Out).includes('sess-a'), false);
});

test('H03: edit clears delivery, re-send changes msgRev rejecting old receipt; external element edit requires review; resolved rejects actions', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const ctxUser = env.ctxFor('sess-user');

  assert.equal((await env.call('board_write', {
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e1', data: { type: 'shape', x: 0, y: 0, w: 120, h: 60, text: 'V1' } }],
  }, ctxA)).ok, true);

  await env.call('board_page_comment', {
    expectedSession: 'sess-user', action: 'create', on: 'e1', at: { x: 120, y: 0 }, text: '改成绿色',
  }, ctxUser);
  await env.call('board_page_comment', {
    expectedSession: 'sess-user', action: 'sent', thread_id: 'c1', expect: '改成绿色', sentAt: 2000,
  }, ctxUser);

  const cl1 = await env.call('board_comment_action', { action: 'claim', thread_id: 'c1' }, ctxA);
  assert.equal(cl1.ok, true);
  const oldRev = cl1.action.msgRev;

  // 1) User edits c1 -> clears toAgent -> old receipt rejected with ACTION_NOT_DELIVERED
  await env.call('board_page_comment', {
    expectedSession: 'sess-user', action: 'edit', thread_id: 'c1', expect: '改成绿色', text: '改成黄色',
  }, ctxUser);
  const afterEdit = await env.call('board_comment_action', {
    action: 'verify', thread_id: 'c1', msg_rev: oldRev, evidence: '旧回执',
  }, ctxA);
  assert.equal(afterEdit.ok, false);
  assert.equal(afterEdit.errorCode, 'ACTION_NOT_DELIVERED');

  // 2) User re-sends edited c1 -> new msgRev -> old receipt rejected with COMMENT_REVISION_CHANGED!
  await env.call('board_page_comment', {
    expectedSession: 'sess-user', action: 'sent', thread_id: 'c1', expect: '改成黄色', sentAt: 3000,
  }, ctxUser);
  const oldReceipt = await env.call('board_comment_action', {
    action: 'verify', thread_id: 'c1', msg_rev: oldRev, evidence: '旧回执试图关闭新修订',
  }, ctxA);
  assert.equal(oldReceipt.ok, false);
  assert.equal(oldReceipt.errorCode, 'COMMENT_REVISION_CHANGED');

  // 3) Agent re-claims new revision, executes sibling write, then Alex modifies e1 externally -> verify rejected with TARGET_VERSION_CHANGED!
  const cl2 = await env.call('board_comment_action', { action: 'claim', thread_id: 'c1' }, ctxA);
  assert.equal(cl2.ok, true);
  assert.notEqual(cl2.action.msgRev, oldRev);

  const exSib = await env.call('board_comment_action', {
    action: 'execute', thread_id: 'c1', msg_rev: cl2.action.msgRev, request_id: 'sib-rev2',
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e2', data: { type: 'shape', x: 200, y: 0, w: 100, h: 60, text: '附属块' } }],
  }, ctxA);
  assert.equal(exSib.ok, true);
  assert.equal(exSib.action.targetVersion, 1);

  await env.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [{ op: 'update', collection: 'elements', doc_id: 'e1', if_version: 1, data: { text: 'Alex 刚手改' } }],
  }, ctxUser);

  const staleTarget = await env.call('board_comment_action', {
    action: 'verify', thread_id: 'c1', msg_rev: cl2.action.msgRev, evidence: '基于旧版本声称通过',
  }, ctxA);
  assert.equal(staleTarget.ok, false);
  assert.equal(staleTarget.errorCode, 'TARGET_VERSION_CHANGED');

  // 4) Block works with note; then user resolves -> further actions rejected with THREAD_RESOLVED
  const blk = await env.call('board_comment_action', {
    action: 'block', thread_id: 'c1', msg_rev: cl2.action.msgRev, note: '等待确认 Alex 新内容',
  }, ctxA);
  assert.equal(blk.ok, true);
  assert.equal(blk.action.status, 'blocked');

  await env.call('board_page_comment', {
    expectedSession: 'sess-user', action: 'resolve', thread_id: 'c1',
  }, ctxUser);
  const afterResolve = await env.call('board_comment_action', {
    action: 'claim', thread_id: 'c1',
  }, ctxA);
  assert.equal(afterResolve.ok, false);
  assert.equal(afterResolve.errorCode, 'THREAD_RESOLVED');
});

// ============================================================================
// H04: Shape coords, locatable omissions, free vs broken arrows, lossless Markdown
// ============================================================================

test('H04: rejects new shape missing x/y, stays compatible with legacy missing-coord shape & surfaces in outline', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');

  // New shape without x/y -> rejected
  const noCoords = await env.call('board_write', {
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e1', data: { type: 'shape', text: '无坐标新块' } }],
  }, ctxA);
  assert.equal(noCoords.ok, false);
  assert.equal(noCoords.errorCode, 'INVALID_WRITE');

  // Insert a legacy coordinate-less shape directly into SQLite
  const opened = await env.call('board_open', {}, ctxA);
  const dbPath = `boards/${opened.boardKey}/board.sqlite`;
  await env.fake.library({
    op: 'db.exec',
    dbPath,
    sql: `INSERT INTO board_changes(seq, collection, doc_id, op, version, data, actor, committedAt, batch, revert_of, actor_id)
          VALUES (1, 'elements', 'e1', 'set', 1, ?, 'agent', 1000, 1, NULL, NULL)`,
    params: [JSON.stringify({ type: 'shape', text: '历史无坐标块' })],
  });

  // Updating text of legacy coordinate-less shape still works (legacy compatibility)
  const updLegacy = await env.call('board_write', {
    writes: [{ op: 'update', collection: 'elements', doc_id: 'e1', if_version: 1, data: { text: '历史无坐标块-已改字' } }],
  }, ctxA);
  assert.equal(updLegacy.ok, true);

  // Outline explicitly reports missingCoords & locatable ID
  const out = await env.call('board_read', { op: 'outline' }, ctxA);
  assert.equal(out.ok, true);
  assert.equal(out.omitted.missingCoords, 1);
  assert.ok(out.omittedLocations?.missingCoords?.ids.includes('e1'));
});

test('H04: outline separates freeArrows vs brokenRefs with locatable omittedLocations; Markdown is lossless for arrows/tables/omissions', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');

  const res = await env.call('board_write', {
    writes: [
      { op: 'set', collection: 'elements', doc_id: 'e1', data: { type: 'shape', x: 0, y: 0, w: 140, h: 60, text: '审核' } },
      { op: 'set', collection: 'elements', doc_id: 'e2', data: { type: 'shape', x: 240, y: 0, w: 140, h: 60, text: '返修' } },
      // Bidirectional dashed labeled arrow with codeRef ("没过" must NOT collapse to plain e1 --> e2!)
      { op: 'set', collection: 'elements', doc_id: 'e3', data: { type: 'arrow', from: 'e1', to: 'e2', head: 'both', dash: true, label: '没过', codeRef: 'plugin/main.js:2148' } },
      // Free-end arrow (coordinate endpoints)
      { op: 'set', collection: 'elements', doc_id: 'e4', data: { type: 'arrow', from: [0, 100], to: [100, 100], label: '自由线' } },
      // Broken-ref arrow (points to non-existent e999)
      { op: 'set', collection: 'elements', doc_id: 'e5', data: { type: 'arrow', from: 'e1', to: 'e999', label: '断链' } },
      // Table with codeRef
      { op: 'set', collection: 'elements', doc_id: 'e6', data: { type: 'table', x: 0, y: 160, cols: { c1: { at: 1 }, c2: { at: 2 } }, rows: { r1: { at: 1, c1: '项', c2: '值' }, r2: { at: 2, c1: 'A', c2: '1' } }, codeRef: 'handoff/verifier.cjs:10' } },
      // Stroke (omitted from outline, must be locatable)
      { op: 'set', collection: 'elements', doc_id: 'e7', data: { type: 'stroke', x: 0, y: 300, points: [0, 0, 20, 20], color: 'ink', width: 3 } },
    ],
  }, ctxA);
  assert.equal(res.ok, true);
  assert.equal(res.mdSync, 'written');

  // 1) Outline separates freeArrows vs brokenRefs and provides omittedLocations
  const out = await env.call('board_read', { op: 'outline' }, ctxA);
  assert.equal(out.ok, true);
  assert.equal(out.omitted.freeArrows, 1);
  assert.equal(out.omitted.brokenRefs, 1);
  assert.equal(out.omitted.strokes, 1);
  assert.deepEqual(out.omittedLocations.freeArrows.ids, ['e4']);
  assert.deepEqual(out.omittedLocations.brokenRefs.ids, ['e5']);
  assert.deepEqual(out.omittedLocations.strokes.ids, ['e7']);

  // 2) Markdown preserves bidirectional dashed labeled arrow + relation list + table doc_id/codeRef + omissions
  const md = readFileSync(join(env.fake.workdir, 'docs/board.md'), 'utf8');
  assert.ok(md.includes('e1 <-.->|"没过"| e2'), `expected bidirectional dashed labeled mermaid edge, got:\n${md}`);
  assert.equal(md.includes('  e1 --> e2'), false, 'must NOT downgrade bidirectional dashed arrow to plain -->');
  assert.ok(md.includes('[e3]') && md.includes('plugin/main.js:2148'), 'relation list preserves arrow id & codeRef');
  assert.ok(md.includes('[e6]') && md.includes('handoff/verifier.cjs:10'), 'table preserves doc_id & codeRef');
  assert.ok(md.includes('e4') && md.includes('e5') && md.includes('e7'), 'omitted free/broken arrows and stroke are reported with IDs');
  assert.ok(md.includes('board_read'), 'includes recovery hint');
});
