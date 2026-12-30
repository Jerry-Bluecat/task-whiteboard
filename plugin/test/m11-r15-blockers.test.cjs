'use strict';

// M11.4 R15 三项阻塞回归测试（仅公共输出语义，不依赖内部实现细节）：
// - B1：先进度更新导致目标升版后，照旧版本执行评论失败再 confirm，未完成评论仍可见且可按最新目标正常处理；
// - B2：评论执行成功后目标升版，再重试/reconcile/confirm/换人，仍保持 handled + handledBy、面板 0、handoff 为 agent_handled（不回 awaiting_agent），新回复不吞；
// - B3：双后端交错，在 B 的 claim 提交前 A 成功 execute(kind=comment)，B 要么成功且回执/重放与 status 完全一致，要么安全冲突且可重新接手。

const test = require('node:test');
const assert = require('node:assert/strict');

const { createM114Env } = require('./fixtures/m114-fixture.cjs');

function assertSingleClaimable(res, label) {
  assert.equal(res.ok, true, `${label}: expected ok=true, got ${JSON.stringify(res)}`);
  assert.ok(Array.isArray(res.claimable), `${label}: missing claimable array, got ${JSON.stringify(res.claimable)}`);
  assert.equal(res.claimable.length, 1, `${label}: expected 1 claimable item, got ${JSON.stringify(res.claimable)}`);
  return res.claimable[0];
}

async function assertPendingComments(env, iso, sessionId, key, expected, label) {
  const item = await env.listItem(iso, sessionId, key);
  assert.ok(item, `${label}: item ${key} missing from page list`);
  assert.equal(item.pendingComments, expected, `${label}: expected pendingComments=${expected}, got ${item.pendingComments}`);
}

async function doConfirm(env, iso, board, { bindingId, itemId, generation }, ctx, requestId) {
  const st = await iso.call('board_checkpoint', { action: 'status', boardKey: board.boardKey, bindingId, itemId }, ctx);
  assert.equal(st.ok, true, `status before confirm failed: ${JSON.stringify(st)}`);
  const d = await env.readAllDelta(iso, { bindingId, itemId }, ctx);
  assert.ok(d.completionToken, 'expected completionToken from delta resume');
  const cf = await iso.call('board_checkpoint', {
    action: 'confirm',
    boardKey: board.boardKey,
    bindingId,
    itemId,
    generation,
    expectedRevision: st.revision,
    expectedCheckpointVersion: st.checkpointVersion,
    completionToken: d.completionToken,
    requestId,
  }, ctx);
  assert.equal(cf.ok, true, `confirm(${requestId}) failed: ${JSON.stringify(cf)}`);
  return cf;
}

async function runManagedProgress(env, iso, board, { bindingId, itemId, generation }, ctx, opId, extra = {}) {
  const st = await iso.call('board_checkpoint', { action: 'status', boardKey: board.boardKey, bindingId, itemId }, ctx);
  assert.equal(st.ok, true, `status before progress failed: ${JSON.stringify(st)}`);
  const cur = await env.currentRecord(board, ctx);
  const payload = env.progressPayload(board, cur, itemId, opId, extra);
  const common = { boardKey: board.boardKey, bindingId, itemId, generation, expectedRevision: st.revision, operationId: opId };
  const prep = await iso.call('board_checkpoint', { action: 'prepare', ...common, kind: 'progress', payload }, ctx);
  assert.equal(prep.ok, true, `prepare progress(${opId}) failed: ${JSON.stringify(prep)}`);
  const ex = await iso.call('board_checkpoint', {
    action: 'execute', ...common, expectedOperationVersion: prep.operationVersion, payload,
  }, ctx);
  assert.equal(ex.ok, true, `execute progress(${opId}) failed: ${JSON.stringify(ex)}`);
  assert.equal(ex.state, 'applied', `expected progress applied, got ${JSON.stringify(ex)}`);
  return ex;
}

function findActionable(handoff, threadId, messageId = threadId) {
  assert.equal(handoff.ok, true, `handoff failed: ${JSON.stringify(handoff)}`);
  assert.ok(handoff.comments && Array.isArray(handoff.comments.actionable), `handoff missing comments.actionable: ${JSON.stringify(handoff)}`);
  return handoff.comments.actionable.find(c => c.threadId === threadId && c.messageId === messageId) ?? null;
}

// ===== B1：先进度后评论执行失败再 confirm，仍可见并可按最新目标处理 =====

test('M11.4 R15 B1: progress bumps target version before comment execute; stale execute refused, confirm keeps comment actionable, and latest target version succeeds', async t => {
  const env = createM114Env(t);
  const ctxUser = env.m.ctxFor('sess-b1-user');
  const ctxA = env.m.ctxFor('sess-b1-a');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso = env.spawn();

  const en = await env.enableWork(iso, { board, itemId: 'b1-work', sessionId: 'sess-b1-a', requestId: 'b1-en-1' });
  const key = { bindingId: en.bindingId, itemId: 'b1-work' };
  const listKey = `${en.bindingId}:b1-work`;

  // 用户在受管进度记录上发评论并投递给 agent
  const c1 = await env.deliveredComment(board, 'sess-b1-user', board.recordId, '请顺手更新进度并回复我');

  // 首次 confirm 拿到待办（记录当时的旧 targetVersion）
  const cf1 = await doConfirm(env, iso, board, { ...key, generation: 1 }, ctxA, 'b1-cf-1');
  assert.ok(Array.isArray(cf1.pending) && cf1.pending.length === 1, `expected 1 pending, got ${JSON.stringify(cf1.pending)}`);
  const pOld = cf1.pending[0];
  assert.equal(pOld.threadId, c1.thread_id);
  assert.equal(pOld.status, 'open');
  const oldTargetVersion = pOld.targetVersion;
  await assertPendingComments(env, iso, 'sess-b1-a', listKey, 1, 'B1 before progress');

  // 1. 先执行受管进度更新，使受管进度记录（评论目标块）升版
  await runManagedProgress(env, iso, board, { ...key, generation: 1 }, ctxA, 'op-b1-prog-1', { nextStep: '先更新进度再处理评论' });
  const afterProgRec = await env.currentRecord(board, ctxA);
  assert.ok(afterProgRec.recordVersion > oldTargetVersion, `expected target version > ${oldTargetVersion}, got ${afterProgRec.recordVersion}`);

  // 2. 照抄旧 targetVersion 准备评论操作：禁止旧版本盲写，必须被拒（TARGET_CHANGED）
  const stAfterProg = await iso.call('board_checkpoint', { action: 'status', boardKey: board.boardKey, ...key }, ctxA);
  assert.equal(stAfterProg.ok, true, JSON.stringify(stAfterProg));
  const stalePayload = {
    threadId: pOld.threadId, messageId: pOld.messageId, msgRev: pOld.msgRev,
    targetId: pOld.targetId, targetVersion: oldTargetVersion,
  };
  const stalePrep = await iso.call('board_checkpoint', {
    action: 'prepare', boardKey: board.boardKey, ...key, generation: 1, expectedRevision: stAfterProg.revision,
    operationId: 'op-b1-cm-stale', kind: 'comment', payload: stalePayload,
  }, ctxA);
  assert.equal(stalePrep.ok, false, `stale targetVersion prepare must be refused, got ${JSON.stringify(stalePrep)}`);
  assert.equal(stalePrep.errorCode, 'TARGET_CHANGED', `expected TARGET_CHANGED, got ${JSON.stringify(stalePrep)}`);

  // 3. 再次 confirm：未完成评论不得从面板消失，handoff 仍提示 awaiting_agent
  const cf2 = await doConfirm(env, iso, board, { ...key, generation: 1 }, ctxA, 'b1-cf-2');
  assert.ok(Array.isArray(cf2.pending) && cf2.pending.length === 1, `expected 1 pending after cf2, got ${JSON.stringify(cf2.pending)}`);
  assert.notEqual(cf2.pending[0].status, 'handled', `unhandled comment must not be handled: ${JSON.stringify(cf2.pending[0])}`);
  await assertPendingComments(env, iso, 'sess-b1-a', listKey, 1, 'B1 unhandled comment must remain visible in panel after confirm');

  const hBeforeHandle = await iso.call('board_read', { op: 'handoff' }, ctxA);
  const actBefore = findActionable(hBeforeHandle, c1.thread_id);
  assert.ok(actBefore, `handoff must still list unhandled comment: ${JSON.stringify(hBeforeHandle.comments)}`);
  assert.ok(Array.isArray(actBefore.reasons) && actBefore.reasons.includes('awaiting_agent'),
    `handoff must show awaiting_agent before handling, got ${JSON.stringify(actBefore)}`);

  // 4. 核对最新目标版本后重新 prepare + execute(kind=comment) 应能正常处理
  const latestPayload = {
    threadId: pOld.threadId, messageId: pOld.messageId, msgRev: pOld.msgRev,
    targetId: pOld.targetId, targetVersion: afterProgRec.recordVersion,
  };
  const freshOp = {
    boardKey: board.boardKey, ...key, generation: 1, expectedRevision: cf2.revision,
    operationId: 'op-b1-cm-latest', payload: latestPayload,
  };
  const prepLatest = await iso.call('board_checkpoint', { action: 'prepare', ...freshOp, kind: 'comment' }, ctxA);
  assert.equal(prepLatest.ok, true, `prepare with latest targetVersion failed: ${JSON.stringify(prepLatest)}`);
  const exLatest = await iso.call('board_checkpoint', {
    action: 'execute', ...freshOp, expectedOperationVersion: prepLatest.operationVersion,
  }, ctxA);
  assert.equal(exLatest.ok, true, `execute with latest targetVersion failed: ${JSON.stringify(exLatest)}`);
  assert.equal(exLatest.state, 'applied', `expected applied, got ${JSON.stringify(exLatest)}`);

  // 5. 处理成功后：status 标 handled 且带 handledBy，面板归 0，handoff 转为 agent_handled 且不替人 resolve
  const stDone = await iso.call('board_checkpoint', { action: 'status', boardKey: board.boardKey, ...key }, ctxA);
  assert.equal(stDone.ok, true, JSON.stringify(stDone));
  assert.ok(Array.isArray(stDone.pending) && stDone.pending.length >= 1);
  assert.ok(stDone.pending.some(p => p.threadId === c1.thread_id && p.status === 'handled' && p.handledBy === 'op-b1-cm-latest'),
    `expected handled with handledBy=op-b1-cm-latest in status, got ${JSON.stringify(stDone.pending)}`);
  await assertPendingComments(env, iso, 'sess-b1-a', listKey, 0, 'B1 panel count must drop to 0 after handling');

  const hDone = await iso.call('board_read', { op: 'handoff' }, ctxA);
  const actDone = findActionable(hDone, c1.thread_id);
  assert.ok(actDone, `handled-but-unresolved comment should still appear in handoff: ${JSON.stringify(hDone.comments)}`);
  assert.ok(actDone.reasons.includes('agent_handled') && !actDone.reasons.includes('awaiting_agent'),
    `expected agent_handled (not awaiting_agent), got ${JSON.stringify(actDone)}`);
  assert.equal(actDone.handledBy, 'op-b1-cm-latest');
  assert.ok((hDone.comments.agentHandledTotal ?? 0) >= 1, `expected agentHandledTotal >= 1, got ${JSON.stringify(hDone.comments)}`);

  // 再 confirm 一次也保持一致
  const cf3 = await doConfirm(env, iso, board, { ...key, generation: 1 }, ctxA, 'b1-cf-3');
  assert.ok(cf3.pending.some(p => p.threadId === c1.thread_id && p.status === 'handled' && p.handledBy === 'op-b1-cm-latest'),
    `confirm must keep handled + handledBy, got ${JSON.stringify(cf3.pending)}`);
  await assertPendingComments(env, iso, 'sess-b1-a', listKey, 0, 'B1 panel count stays 0 after confirm');

  const threadRead = await iso.call('board_read', { op: 'get', collection: 'comments', doc_id: c1.thread_id }, ctxA);
  assert.ok(threadRead.ok && threadRead.docs?.[0]?.data);
  assert.notEqual(threadRead.docs[0].data.resolved, true, 'must not auto-resolve thread');
});

// ===== B2：评论执行成功后目标升版，再重试/reconcile/confirm/换人，验证 handledBy/面板/handoff 一致 =====

test('M11.4 R15 B2: after comment execute succeeds and target bumps, retry/reconcile/confirm/handover preserve handledBy, panel 0, and handoff agent_handled', async t => {
  const env = createM114Env(t);
  const ctxUser = env.m.ctxFor('sess-b2-user');
  const ctxA = env.m.ctxFor('sess-b2-a');
  const ctxB = env.m.ctxFor('sess-b2-b');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso = env.spawn();

  const en = await env.enableWork(iso, { board, itemId: 'b2-work', sessionId: 'sess-b2-a', requestId: 'b2-en-1' });
  const key = { bindingId: en.bindingId, itemId: 'b2-work' };
  const listKey = `${en.bindingId}:b2-work`;

  const c1 = await env.deliveredComment(board, 'sess-b2-user', board.recordId, '请确认这一条');
  const cf1 = await doConfirm(env, iso, board, { ...key, generation: 1 }, ctxA, 'b2-cf-1');
  const p0 = cf1.pending[0];
  const cmPayload = {
    threadId: p0.threadId, messageId: p0.messageId, msgRev: p0.msgRev,
    targetId: p0.targetId, targetVersion: p0.targetVersion,
  };
  const cmOp = {
    boardKey: board.boardKey, ...key, generation: 1, expectedRevision: cf1.revision,
    operationId: 'op-b2-cm-1', payload: cmPayload,
  };

  // 1. 先成功执行评论操作
  const prep = await iso.call('board_checkpoint', { action: 'prepare', ...cmOp, kind: 'comment' }, ctxA);
  assert.equal(prep.ok, true, JSON.stringify(prep));
  const ex1 = await iso.call('board_checkpoint', {
    action: 'execute', ...cmOp, expectedOperationVersion: prep.operationVersion,
  }, ctxA);
  assert.equal(ex1.ok, true, JSON.stringify(ex1));
  assert.equal(ex1.state, 'applied');

  // 2. 随后更新受管进度，导致目标记录升版
  await runManagedProgress(env, iso, board, { ...key, generation: 1 }, ctxA, 'op-b2-prog-1', { nextStep: '评论后推进进度' });

  // 3. 目标升版后同号重试 execute，并调 reconcile
  const retryEx = await iso.call('board_checkpoint', {
    action: 'execute', ...cmOp, expectedOperationVersion: prep.operationVersion,
  }, ctxA);
  assert.equal(retryEx.ok, true, `idempotent retry of applied comment op failed: ${JSON.stringify(retryEx)}`);

  const opRead1 = await iso.call('board_read', { op: 'operation', ...key, operationId: 'op-b2-cm-1' }, ctxA);
  assert.equal(opRead1.ok, true, JSON.stringify(opRead1));
  const rec = await iso.call('board_checkpoint', {
    action: 'reconcile', boardKey: board.boardKey, ...key, generation: 1,
    expectedRevision: cf1.revision, operationId: 'op-b2-cm-1', expectedOperationVersion: opRead1.operationVersion,
  }, ctxA);
  assert.equal(rec.ok, true, `reconcile failed: ${JSON.stringify(rec)}`);

  // 4. 再次 confirm 后核对：status 仍为 handled 且保留 handledBy；面板为 0；handoff 仍为 agent_handled（绝不回 awaiting_agent）
  const cf2 = await doConfirm(env, iso, board, { ...key, generation: 1 }, ctxA, 'b2-cf-2');
  const rowAfterCf2 = cf2.pending.find(p => p.threadId === c1.thread_id && p.messageId === c1.thread_id);
  assert.ok(rowAfterCf2, `pending row missing after cf2: ${JSON.stringify(cf2.pending)}`);
  assert.equal(rowAfterCf2.status, 'handled', `expected handled, got ${JSON.stringify(rowAfterCf2)}`);
  assert.equal(rowAfterCf2.handledBy, 'op-b2-cm-1', `handledBy must be preserved after retry/reconcile/confirm, got ${JSON.stringify(rowAfterCf2)}`);

  const st2 = await iso.call('board_checkpoint', { action: 'status', boardKey: board.boardKey, ...key }, ctxA);
  assert.equal(st2.ok, true);
  const stRow2 = st2.pending.find(p => p.threadId === c1.thread_id && p.messageId === c1.thread_id);
  assert.ok(stRow2 && stRow2.status === 'handled' && stRow2.handledBy === 'op-b2-cm-1',
    `status must preserve handled + handledBy, got ${JSON.stringify(st2.pending)}`);

  await assertPendingComments(env, iso, 'sess-b2-a', listKey, 0, 'B2 panel must stay 0');

  const h2 = await iso.call('board_read', { op: 'handoff' }, ctxA);
  const act2 = findActionable(h2, c1.thread_id);
  assert.ok(act2, `handoff should list agent_handled thread: ${JSON.stringify(h2.comments)}`);
  assert.ok(act2.reasons.includes('agent_handled') && !act2.reasons.includes('awaiting_agent'),
    `handoff must stay agent_handled and NOT revert to awaiting_agent, got ${JSON.stringify(act2)}`);
  assert.equal(act2.handledBy, 'op-b2-cm-1', `handoff must preserve handledBy, got ${JSON.stringify(act2)}`);
  assert.ok((h2.comments.agentHandledTotal ?? 0) >= 1, `expected agentHandledTotal >= 1, got ${JSON.stringify(h2.comments)}`);

  // 5. 换人 B 接手并 confirm 后仍保持一致，且后续新回复不被吞
  await env.grantClaim(iso, 'sess-b2-b', key);
  const pickedB = assertSingleClaimable(await iso.call('board_open', {}, ctxB), 'B2 claimable for B');
  const clB = await iso.call('board_checkpoint', {
    action: 'claim', boardKey: board.boardKey, bindingId: pickedB.bindingId, itemId: pickedB.itemId,
    expectedRevision: pickedB.expectedRevision, requestId: 'b2-claim-b',
  }, ctxB);
  assert.equal(clB.ok, true, JSON.stringify(clB));
  const cfB = await doConfirm(env, iso, board, { ...key, generation: clB.generation }, ctxB, 'b2-cf-b-1');
  const rowB = cfB.pending.find(p => p.threadId === c1.thread_id && p.messageId === c1.thread_id);
  assert.ok(rowB && rowB.status === 'handled' && rowB.handledBy === 'op-b2-cm-1',
    `handover confirm must preserve handled + handledBy, got ${JSON.stringify(cfB.pending)}`);
  await assertPendingComments(env, iso, 'sess-b2-b', listKey, 0, 'B2 panel stays 0 after handover');

  // 新回复到来仍须进入 open，不吞新消息
  const rep = await env.humanRunner.call('board_page_comment', {
    expectedSession: 'sess-b2-user', action: 'reply', thread_id: c1.thread_id, text: '补充一条新问题',
  }, ctxUser);
  assert.equal(rep.ok, true, JSON.stringify(rep));
  const repSent = await env.humanRunner.call('board_page_comment', {
    expectedSession: 'sess-b2-user', action: 'sent', thread_id: c1.thread_id, reply_id: rep.reply_id, expect: '补充一条新问题', sentAt: Date.now(),
  }, ctxUser);
  assert.equal(repSent.ok, true, JSON.stringify(repSent));

  const cfB2 = await doConfirm(env, iso, board, { ...key, generation: clB.generation }, ctxB, 'b2-cf-b-2');
  const newRepRow = cfB2.pending.find(p => p.threadId === c1.thread_id && p.messageId === rep.reply_id);
  assert.ok(newRepRow && newRepRow.status === 'open', `new reply must be open, got ${JSON.stringify(cfB2.pending)}`);
  await assertPendingComments(env, iso, 'sess-b2-b', listKey, 1, 'B2 new reply must raise panel count to 1');
});

// ===== B3：双后端交错，B claim 提交前 A 成功 execute(kind=comment) =====

test('M11.4 R15 B3: dual-backend interleaving where A executes comment right before B commits claim never returns or caches stale open pending', async t => {
  const env = createM114Env(t);
  const ctxUser = env.m.ctxFor('sess-b3-user');
  const ctxA = env.m.ctxFor('sess-b3-a');
  const ctxB = env.m.ctxFor('sess-b3-b');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);

  // 两个独立后端实例共享同一底层库（模拟双进程/双后台交错）
  const isoA = env.spawn();
  const isoB = env.spawn();

  const en = await env.enableWork(isoA, { board, itemId: 'b3-work', sessionId: 'sess-b3-a', requestId: 'b3-en-1' });
  const key = { bindingId: en.bindingId, itemId: 'b3-work' };
  const listKey = `${en.bindingId}:b3-work`;

  const c1 = await env.deliveredComment(board, 'sess-b3-user', board.recordId, '交错并发待办');
  const cfA = await doConfirm(env, isoA, board, { ...key, generation: 1 }, ctxA, 'b3-cf-a-1');
  const p0 = cfA.pending[0];
  assert.equal(p0.status, 'open');

  const cmPayload = {
    threadId: p0.threadId, messageId: p0.messageId, msgRev: p0.msgRev,
    targetId: p0.targetId, targetVersion: p0.targetVersion,
  };
  const cmOp = {
    boardKey: board.boardKey, ...key, generation: 1, expectedRevision: cfA.revision,
    operationId: 'op-b3-cm-1', payload: cmPayload,
  };
  const prepA = await isoA.call('board_checkpoint', { action: 'prepare', ...cmOp, kind: 'comment' }, ctxA);
  assert.equal(prepA.ok, true, JSON.stringify(prepA));

  // 给 B 授 claim 权限；B 通过 claimable 取号准备 claim
  await env.grantClaim(isoB, 'sess-b3-b', key);
  const pickedB = assertSingleClaimable(await isoB.call('board_open', {}, ctxB), 'B3 claimable for B');

  // 拦截 B 的 claim 提交事务：就在 B 读完待办、即将提交 claim 前，让 A 在 isoA 上成功完成 execute(kind=comment)
  let execAResult = null;
  let intercepted = false;
  env.onNextDbBatch(async request => {
    const isClaimCommit = Array.isArray(request.statements)
      && request.statements.some(s => typeof s?.sql === 'string' && /UPDATE resume_work_v4 SET owner_ref/.test(s.sql));
    if (!isClaimCommit) return true;
    intercepted = true;
    execAResult = await isoA.call('board_checkpoint', {
      action: 'execute', ...cmOp, expectedOperationVersion: prepA.operationVersion,
    }, ctxA);
    return false;
  });

  const claimArgsB = {
    action: 'claim', boardKey: board.boardKey, bindingId: pickedB.bindingId, itemId: pickedB.itemId,
    expectedRevision: pickedB.expectedRevision, requestId: 'b3-claim-b-1',
  };
  const clB = await isoB.call('board_checkpoint', claimArgsB, ctxB);
  env.clearDbBatchHook();

  assert.equal(intercepted, true, 'must have intercepted B claim commit');
  assert.ok(execAResult && execAResult.ok === true && execAResult.state === 'applied',
    `A execute before B claim commit must succeed: ${JSON.stringify(execAResult)}`);

  if (clB.ok) {
    // 若 B 接手成功：成功回执和幂等重放都必须与最新 status 一致（已 handled 且带 handledBy，绝不能是过时 open）
    const stB = await isoB.call('board_checkpoint', { action: 'status', boardKey: board.boardKey, ...key }, ctxB);
    assert.equal(stB.ok, true, JSON.stringify(stB));
    assert.deepEqual(clB.pending, stB.pending, `B claim receipt pending must match live status: claim=${JSON.stringify(clB.pending)} vs status=${JSON.stringify(stB.pending)}`);
    assert.ok(clB.pending.some(p => p.threadId === c1.thread_id && p.status === 'handled' && p.handledBy === 'op-b3-cm-1'),
      `B claim receipt must reflect handled + handledBy, got ${JSON.stringify(clB.pending)}`);

    const clBReplay = await isoB.call('board_checkpoint', claimArgsB, ctxB);
    assert.equal(clBReplay.ok, true, JSON.stringify(clBReplay));
    assert.equal(clBReplay.replayed, true);
    assert.deepEqual(clBReplay.pending, stB.pending, `B claim replay must not return stale pending: ${JSON.stringify(clBReplay.pending)}`);
    await assertPendingComments(env, isoB, 'sess-b3-b', listKey, 0, 'B3 panel must be 0 after claim');
  } else {
    // 若 B 安全冲突（拒绝提交过时待办）：错误码须为合法冲突，A 仍是负责人且状态已 handled，B 可重新授权并接手成功
    assert.ok(['CHECKPOINT_CONFLICT', 'REVISION_CHANGED'].includes(clB.errorCode),
      `expected safe conflict code on interleaved claim, got ${JSON.stringify(clB)}`);

    const stA = await isoA.call('board_checkpoint', { action: 'status', boardKey: board.boardKey, ...key }, ctxA);
    assert.equal(stA.ok, true, `A should remain owner after B conflict: ${JSON.stringify(stA)}`);
    assert.ok(stA.pending.some(p => p.threadId === c1.thread_id && p.status === 'handled' && p.handledBy === 'op-b3-cm-1'),
      `A status must be handled + handledBy, got ${JSON.stringify(stA.pending)}`);

    // B 重新走页面授权 + claimable 取号，应能干净接手且回执与重放均一致
    await env.grantClaim(isoB, 'sess-b3-b', key);
    const pickedB2 = assertSingleClaimable(await isoB.call('board_open', {}, ctxB), 'B3 re-grant claimable for B');
    const claimArgsB2 = {
      action: 'claim', boardKey: board.boardKey, bindingId: pickedB2.bindingId, itemId: pickedB2.itemId,
      expectedRevision: pickedB2.expectedRevision, requestId: 'b3-claim-b-2',
    };
    const clB2 = await isoB.call('board_checkpoint', claimArgsB2, ctxB);
    assert.equal(clB2.ok, true, `re-claim after safe conflict failed: ${JSON.stringify(clB2)}`);

    const stB2 = await isoB.call('board_checkpoint', { action: 'status', boardKey: board.boardKey, ...key }, ctxB);
    assert.equal(stB2.ok, true, JSON.stringify(stB2));
    assert.deepEqual(clB2.pending, stB2.pending, 're-claim receipt must match live status');
    assert.ok(clB2.pending.some(p => p.threadId === c1.thread_id && p.status === 'handled' && p.handledBy === 'op-b3-cm-1'),
      `re-claim receipt must reflect handled + handledBy, got ${JSON.stringify(clB2.pending)}`);

    const clB2Replay = await isoB.call('board_checkpoint', claimArgsB2, ctxB);
    assert.equal(clB2Replay.ok, true);
    assert.equal(clB2Replay.replayed, true);
    assert.deepEqual(clB2Replay.pending, stB2.pending, 're-claim replay must match live status');
    await assertPendingComments(env, isoB, 'sess-b3-b', listKey, 0, 'B3 panel must be 0 after re-claim');
  }
});
