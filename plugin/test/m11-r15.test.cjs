'use strict';

// M11.4 R15（0.11.1）隔离测试：
// 1. 未知编号的 agent 仅从 board_open / board_read(op=handoff) 顶层 claimable 取号完成 claim，验证无越权、过期/撤销/消费/失效、只读无副作用；
// 2. 受管评论经 prepare + execute(kind=comment) 成功后立即退出 open，后续 confirm/接手不复开，保留证据且不替人 resolve，
//    同时不吞未执行/失败/新回复/编辑重发/目标变化，并覆盖旧已执行记录兼容与面板计数一致。

const test = require('node:test');
const assert = require('node:assert/strict');

const { createM114Env } = require('./fixtures/m114-fixture.cjs');

const CLAIMABLE_FIELDS = ['bindingId', 'expectedRevision', 'expiresAt', 'itemId'];

function noLeak(obj, secrets, label) {
  const txt = JSON.stringify(obj);
  for (const s of secrets) assert.ok(!txt.includes(s), `${label}: must not leak "${s}"`);
}

function assertEmptyClaimable(res, label) {
  assert.equal(res.ok, true, `${label}: expected ok=true, got ${JSON.stringify(res)}`);
  assert.deepEqual(res.claimable ?? [], [], `${label}: expected empty claimable, got ${JSON.stringify(res.claimable)}`);
}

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

function assertValidClaimableEntry(entry, expected, label) {
  assert.ok(entry && typeof entry === 'object', `${label}: claimable entry must be an object`);
  assert.deepEqual(Object.keys(entry).sort(), CLAIMABLE_FIELDS, `${label}: unexpected claimable fields`);
  assert.equal(entry.bindingId, expected.bindingId, `${label}: bindingId mismatch`);
  assert.equal(entry.itemId, expected.itemId, `${label}: itemId mismatch`);
  assert.equal(entry.expectedRevision, expected.expectedRevision, `${label}: expectedRevision mismatch`);
  assert.equal(typeof entry.expiresAt, 'number', `${label}: expiresAt must be a number`);
  assert.ok(entry.expiresAt > Date.now() - 5000, `${label}: expiresAt must be in the future`);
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

// ===== 1. 无编号 agent 从 board_open / handoff 顶层 claimable 取号并完成 claim =====

test('M11.4 R15 claimable: no-ID agent discovers bindingId/itemId/expectedRevision from board_open and handoff, claims cleanly, and read stays side-effect-free', async t => {
  const env = createM114Env(t);
  const ctxUser = env.m.ctxFor('sess-r15-user');
  const ctxA = env.m.ctxFor('sess-r15-owner-a');
  const ctxB = env.m.ctxFor('sess-r15-taker-b');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso = env.spawn();

  // A 开启接手管理；B 完全不知道 bindingId / itemId / revision
  const en = await env.enableWork(iso, { board, itemId: 'signup', sessionId: 'sess-r15-owner-a', requestId: 'r15-en-1' });
  const key = { bindingId: en.bindingId, itemId: 'signup' };

  // 尚未授权前：board_open 与普通 handoff 都不应给 B 暴露可接手项
  assertEmptyClaimable(await iso.call('board_open', {}, ctxB), 'board_open before grant');
  assertEmptyClaimable(await iso.call('board_read', { op: 'handoff' }, ctxB), 'handoff before grant');

  // 页面在 B 会话点「允许本任务接手」
  const g = await env.grantClaim(iso, 'sess-r15-taker-b', key);

  // 只读无副作用检查：调用 board_open 和普通无参 handoff 不写库、不推进 seq、不泄露会话号/owner_ref
  const seqBefore = await env.seqOf(ctxUser);
  const mdBefore = env.readMd();
  env.m.resetTelemetry();

  const openB = await iso.call('board_open', {}, ctxB);
  const handoffB = await iso.call('board_read', { op: 'handoff' }, ctxB);
  const handoffTight = await iso.call('board_read', { op: 'handoff', maxBytes: 4096 }, ctxB);

  assert.equal(env.m.telemetry.dbWriteSqls.length, 0, 'board_open and handoff must not write to DB');
  assert.equal(await env.seqOf(ctxUser), seqBefore, 'read must not advance seq');
  assert.equal(env.readMd(), mdBefore, 'read must not touch docs/board.md');

  const expected = { bindingId: en.bindingId, itemId: 'signup', expectedRevision: g.item.revision };
  assert.ok(Array.isArray(openB.claimable), `board_open must expose claimable array, got ${JSON.stringify(openB.claimable)}`);
  assert.equal(openB.claimable.length, 1);
  assertValidClaimableEntry(openB.claimable[0], expected, 'board_open.claimable[0]');

  assert.ok(Array.isArray(handoffB.claimable), `handoff must expose claimable array, got ${JSON.stringify(handoffB.claimable)}`);
  assert.equal(handoffB.claimable.length, 1);
  assertValidClaimableEntry(handoffB.claimable[0], expected, 'handoff.claimable[0]');

  assert.equal(handoffTight.ok, true);
  assert.ok(Array.isArray(handoffTight.claimable) && handoffTight.claimable.length === 1, 'tight-budget handoff keeps claimable');
  assertValidClaimableEntry(handoffTight.claimable[0], expected, 'tight handoff.claimable[0]');

  const ownerRef = env.actorIdFor(ctxA);
  noLeak([openB, handoffB, handoffTight], ['sess-r15-user', 'sess-r15-owner-a', 'sess-r15-taker-b', ownerRef, 'g1-'], 'claimable reads');

  // B 仅用从 handoff.claimable[0] 拿到的字段直接调 board_checkpoint claim
  const picked = handoffB.claimable[0];
  const cl = await iso.call('board_checkpoint', {
    action: 'claim',
    boardKey: openB.boardKey,
    bindingId: picked.bindingId,
    itemId: picked.itemId,
    expectedRevision: picked.expectedRevision,
    requestId: 'r15-claim-b-1',
  }, ctxB);
  assert.equal(cl.ok, true, `claim using claimable fields failed: ${JSON.stringify(cl)}`);
  assert.equal(cl.generation, 2);

  // 同号重放仍幂等返回原结果
  const clReplay = await iso.call('board_checkpoint', {
    action: 'claim',
    boardKey: openB.boardKey,
    bindingId: picked.bindingId,
    itemId: picked.itemId,
    expectedRevision: picked.expectedRevision,
    requestId: 'r15-claim-b-1',
  }, ctxB);
  assert.equal(clReplay.ok, true);
  assert.equal(clReplay.replayed, true);

  // 消费后：B 自己再读 board_open 和 handoff，claimable 必须为空
  assertEmptyClaimable(await iso.call('board_open', {}, ctxB), 'board_open after claim consumed');
  assertEmptyClaimable(await iso.call('board_read', { op: 'handoff' }, ctxB), 'handoff after claim consumed');
});

// ===== 2. claimable 权限边界：其他会话、外部身份、只读/远程、过期、撤销、失效 =====

test('M11.4 R15 claimable security: never leaks to other session, owner, external actor, read-only/remote context, or after expiry/revoke/staleness', async t => {
  const env = createM114Env(t);
  const ctxUser = env.m.ctxFor('sess-sec-user');
  const ctxA = env.m.ctxFor('sess-sec-a');
  const ctxB = env.m.ctxFor('sess-sec-b');
  const ctxC = env.m.ctxFor('sess-sec-c');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso = env.spawn();

  // 未开启续做时，即使页面点了 enable 允许，也不应作为 claimable 暴露
  await env.grantEnable(iso, board, 'sess-sec-a');
  assertEmptyClaimable(await iso.call('board_open', {}, ctxA), 'board_open with enable grant only');
  assertEmptyClaimable(await iso.call('board_read', { op: 'handoff' }, ctxA), 'handoff with enable grant only');

  // A 启用管理
  const en = await iso.call('board_checkpoint', {
    action: 'enable', boardKey: board.boardKey, itemId: 'sec-item', recordId: board.recordId,
    expectedSeq: await env.seqOf(ctxUser), requestId: 'sec-en-1',
  }, ctxA);
  assert.equal(en.ok, true, JSON.stringify(en));
  const key = { bindingId: en.bindingId, itemId: 'sec-item' };

  // 给 B 授权 claim
  const g1 = await env.grantClaim(iso, 'sess-sec-b', key);

  // B 本地可写常规上下文可见
  assertSingleClaimable(await iso.call('board_open', {}, ctxB), 'board_open (local writable B)');

  // 其他会话 C 与现任负责人 A 都看不到
  for (const [label, ctx] of [
    ['other session C', ctxC],
    ['current owner A', ctxA],
    ['external actor on B', env.m.ctxFor('sess-sec-b', { actor_id: 'ext-bot-99' })],
    ['read-only workdir on B', env.m.ctxFor('sess-sec-b', { workdir_is_read_only: true })],
    ['remote workdir on B', env.m.ctxFor('sess-sec-b', { workdir_is_local: false })],
    ['empty workdir on B', env.m.ctxFor('sess-sec-b', { workdir: '' })],
  ]) {
    const o = await iso.call('board_open', {}, ctx);
    const h = await iso.call('board_read', { op: 'handoff' }, ctx);
    assertEmptyClaimable(o, `board_open (${label})`);
    assertEmptyClaimable(h, `handoff (${label})`);
    noLeak([o, h], [en.bindingId], `no bindingId leak for ${label}`);
  }

  // 撤销后不可见
  const rev = await env.page(iso, 'sess-sec-b', 'revoke', key);
  assert.equal(rev.ok, true, JSON.stringify(rev));
  assertEmptyClaimable(await iso.call('board_open', {}, ctxB), 'board_open after revoke');
  assertEmptyClaimable(await iso.call('board_read', { op: 'handoff' }, ctxB), 'handoff after revoke');

  // 重新授权后过期：不可见
  await env.grantClaim(iso, 'sess-sec-b', key);
  assertSingleClaimable(await iso.call('board_open', {}, ctxB), 'board_open after re-grant');
  await env.m.dbExec(board.dbPath, 'UPDATE resume_grant SET expires_at = ? WHERE used_at IS NULL AND revoked_at IS NULL', [Date.now() - 1000]);
  assertEmptyClaimable(await iso.call('board_open', {}, ctxB), 'board_open after expiry');
  assertEmptyClaimable(await iso.call('board_read', { op: 'handoff' }, ctxB), 'handoff after expiry');

  // 重新授权后原负责人 A 推进了 revision（允许已失效）：B 不再看到失效的 claimable
  await env.grantClaim(iso, 'sess-sec-b', key);
  assertSingleClaimable(await iso.call('board_open', {}, ctxB), 'board_open before owner revision advance');
  await doConfirm(env, iso, board, { ...key, generation: 1 }, ctxA, 'sec-cf-a-1');
  assertEmptyClaimable(await iso.call('board_open', {}, ctxB), 'board_open after owner revision advanced');
  assertEmptyClaimable(await iso.call('board_read', { op: 'handoff' }, ctxB), 'handoff after owner revision advanced');

  // 给 B 和 C 都授权后，C 先接手（代次变更）：B 的旧允许立即失效且不可见
  await env.grantClaim(iso, 'sess-sec-b', key);
  const gC = await env.grantClaim(iso, 'sess-sec-c', key);
  assertSingleClaimable(await iso.call('board_open', {}, ctxB), 'board_open before C claims');
  const clC = await iso.call('board_checkpoint', {
    action: 'claim', boardKey: board.boardKey, ...key, expectedRevision: gC.item.revision, requestId: 'sec-claim-c',
  }, ctxC);
  assert.equal(clC.ok, true, JSON.stringify(clC));
  assertEmptyClaimable(await iso.call('board_open', {}, ctxB), 'board_open after C claimed first');
  assertEmptyClaimable(await iso.call('board_read', { op: 'handoff' }, ctxB), 'handoff after C claimed first');
  assert.ok(g1.item.revision >= 1);
});

// ===== 3. 受管评论经 prepare + execute(kind=comment) 成功后立即退出 open，后续 confirm/接手不复开，不替人 resolve =====

test('M11.4 R15 comment pending: execute(kind=comment) immediately closes open pending, stays closed across confirm and handover, preserves evidence, never auto-resolves', async t => {
  const env = createM114Env(t);
  const ctxUser = env.m.ctxFor('sess-cm-user');
  const ctxA = env.m.ctxFor('sess-cm-a');
  const ctxB = env.m.ctxFor('sess-cm-b');
  const ctxC = env.m.ctxFor('sess-cm-c');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso = env.spawn();

  const en = await env.enableWork(iso, { board, itemId: 'signup', sessionId: 'sess-cm-a', requestId: 'cm-en-1' });
  const key = { bindingId: en.bindingId, itemId: 'signup' };

  // 用户在受管进度记录上发一条评论并投递给 agent
  const c1 = await env.deliveredComment(board, 'sess-cm-user', board.recordId, '是否需要帮忙借书');

  // B 通过页面授权 + claimable 取号接手
  await env.grantClaim(iso, 'sess-cm-b', key);
  const openB = await iso.call('board_open', {}, ctxB);
  const picked = assertSingleClaimable(openB, 'board_open for B before claim');
  const clB = await iso.call('board_checkpoint', {
    action: 'claim', boardKey: board.boardKey, bindingId: picked.bindingId, itemId: picked.itemId,
    expectedRevision: picked.expectedRevision, requestId: 'cm-claim-b',
  }, ctxB);
  assert.equal(clB.ok, true, JSON.stringify(clB));

  // B 首次 confirm：评论进入 pending，状态 open，页面 pendingComments = 1
  const cf1 = await doConfirm(env, iso, board, { ...key, generation: clB.generation }, ctxB, 'cm-cf-b-1');
  assert.equal(cf1.pending.length, 1);
  const p0 = cf1.pending[0];
  assert.equal(p0.threadId, c1.thread_id);
  assert.equal(p0.status, 'open');
  assert.equal((await env.listItem(iso, 'sess-cm-b', `${en.bindingId}:signup`)).pendingComments, 1);

  const payload = {
    threadId: p0.threadId,
    messageId: p0.messageId,
    msgRev: p0.msgRev,
    targetId: p0.targetId,
    targetVersion: p0.targetVersion,
  };
  const opBase = { boardKey: board.boardKey, ...key, generation: clB.generation, expectedRevision: cf1.revision, operationId: 'op-cm-1', payload };

  // 仅 prepare、尚未 execute：待办必须仍为 open，面板计数仍为 1
  const prep = await iso.call('board_checkpoint', { action: 'prepare', ...opBase, kind: 'comment' }, ctxB);
  assert.equal(prep.ok, true, JSON.stringify(prep));
  const stAfterPrep = await iso.call('board_checkpoint', { action: 'status', boardKey: board.boardKey, ...key }, ctxB);
  assert.equal(stAfterPrep.pending[0].status, 'open', 'prepared-only comment must stay open');
  assert.equal((await env.listItem(iso, 'sess-cm-b', `${en.bindingId}:signup`)).pendingComments, 1);

  // execute(kind=comment) 成功后：立即退出 open，保留记录与操作证据，不替人 resolve，面板计数立即归 0
  const ex = await iso.call('board_checkpoint', { action: 'execute', ...opBase, expectedOperationVersion: prep.operationVersion }, ctxB);
  assert.equal(ex.ok, true, JSON.stringify(ex));
  assert.equal(ex.state, 'applied');

  const stAfterExec = await iso.call('board_checkpoint', { action: 'status', boardKey: board.boardKey, ...key }, ctxB);
  assert.equal(stAfterExec.pending.length, 1, 'pending entry must be preserved for audit/evidence');
  assert.notEqual(stAfterExec.pending[0].status, 'open', `executed comment must exit open immediately, got ${stAfterExec.pending[0].status}`);
  assert.equal((await env.listItem(iso, 'sess-cm-b', `${en.bindingId}:signup`)).pendingComments, 0, 'page list pendingComments must drop to 0');

  // 绝不替用户点 resolve
  const threadRead = await iso.call('board_read', { op: 'get', collection: 'comments', doc_id: c1.thread_id }, ctxB);
  assert.ok(threadRead.ok && Array.isArray(threadRead.docs) && threadRead.docs[0]?.data, `comment get failed: ${JSON.stringify(threadRead)}`);
  assert.notEqual(threadRead.docs[0].data.resolved, true, 'execute(kind=comment) must NEVER auto-resolve the comment thread');

  // 操作证据可读且仍为 applied
  const opRead = await iso.call('board_read', { op: 'operation', ...key, operationId: 'op-cm-1' }, ctxB);
  assert.equal(opRead.ok, true, JSON.stringify(opRead));
  assert.equal(opRead.state, 'applied');

  // 后续再次 confirm：不得把已处理待办重新打开成 open
  const cf2 = await doConfirm(env, iso, board, { ...key, generation: clB.generation }, ctxB, 'cm-cf-b-2');
  assert.equal(cf2.pending.length, 1);
  assert.notEqual(cf2.pending[0].status, 'open', `confirm must not reopen handled comment, got ${cf2.pending[0].status}`);
  assert.equal((await env.listItem(iso, 'sess-cm-b', `${en.bindingId}:signup`)).pendingComments, 0);

  // 再次交接给 C 后 confirm：仍保持非 open，且评论仍未替人 resolve
  await env.grantClaim(iso, 'sess-cm-c', key);
  const handoffC = await iso.call('board_read', { op: 'handoff' }, ctxC);
  const pickedC = assertSingleClaimable(handoffC, 'handoff for C before claim');
  const clC = await iso.call('board_checkpoint', {
    action: 'claim', boardKey: board.boardKey, bindingId: pickedC.bindingId, itemId: pickedC.itemId,
    expectedRevision: pickedC.expectedRevision, requestId: 'cm-claim-c',
  }, ctxC);
  assert.equal(clC.ok, true, JSON.stringify(clC));
  assert.equal(clC.pending.length, 1);
  assert.notEqual(clC.pending[0].status, 'open', 'claim handover must preserve non-open status');
  const cf3 = await doConfirm(env, iso, board, { ...key, generation: clC.generation }, ctxC, 'cm-cf-c-1');
  assert.notEqual(cf3.pending[0].status, 'open', 'confirm after handover must not reopen handled comment');
  assert.equal((await env.listItem(iso, 'sess-cm-c', `${en.bindingId}:signup`)).pendingComments, 0);

  // 人工 resolve 后再 confirm：评论才真正 resolved，pending 保持非 open
  const resolved = await env.humanRunner.call('board_page_comment', {
    expectedSession: 'sess-cm-user', action: 'resolve', thread_id: c1.thread_id,
  }, ctxUser);
  assert.equal(resolved.ok, true, JSON.stringify(resolved));
  const cf4 = await doConfirm(env, iso, board, { ...key, generation: clC.generation }, ctxC, 'cm-cf-c-2');
  assert.notEqual(cf4.pending[0].status, 'open');
  assert.equal((await env.listItem(iso, 'sess-cm-c', `${en.bindingId}:signup`)).pendingComments, 0);
  const threadAfterResolveRead = await iso.call('board_read', { op: 'get', collection: 'comments', doc_id: c1.thread_id }, ctxC);
  assert.ok(threadAfterResolveRead.ok && Array.isArray(threadAfterResolveRead.docs) && threadAfterResolveRead.docs[0]?.data,
    `comment get after resolve failed: ${JSON.stringify(threadAfterResolveRead)}`);
  assert.equal(threadAfterResolveRead.docs[0].data.resolved, true);
});

// ===== 4. 失败执行、新回复、编辑重发、目标变化不得被误消 =====

test('M11.4 R15 comment edge cases: failed execute, new reply, edit+resend, and target change are never falsely closed', async t => {
  const env = createM114Env(t);
  const ctxUser = env.m.ctxFor('sess-ce-user');
  const ctxA = env.m.ctxFor('sess-ce-a');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso = env.spawn();

  const en = await env.enableWork(iso, { board, itemId: 'edge-item', sessionId: 'sess-ce-a', requestId: 'ce-en-1' });
  const key = { bindingId: en.bindingId, itemId: 'edge-item' };
  const c1 = await env.deliveredComment(board, 'sess-ce-user', board.recordId, '第一条要求');

  const cf1 = await doConfirm(env, iso, board, { ...key, generation: 1 }, ctxA, 'ce-cf-1');
  const p1 = cf1.pending[0];
  const payload1 = {
    threadId: p1.threadId, messageId: p1.messageId, msgRev: p1.msgRev,
    targetId: p1.targetId, targetVersion: p1.targetVersion,
  };
  const op1 = { boardKey: board.boardKey, ...key, generation: 1, expectedRevision: cf1.revision, operationId: 'op-ce-1', payload: payload1 };

  const prep1 = await iso.call('board_checkpoint', { action: 'prepare', ...op1, kind: 'comment' }, ctxA);
  assert.equal(prep1.ok, true);

  // 失败的 execute（版本号不对）：pending 必须仍为 open，面板计数仍为 1
  const badExec = await iso.call('board_checkpoint', { action: 'execute', ...op1, expectedOperationVersion: 99 }, ctxA);
  assert.equal(badExec.ok, false);
  assert.equal((await iso.call('board_checkpoint', { action: 'status', boardKey: board.boardKey, ...key }, ctxA)).pending[0].status, 'open');
  assert.equal((await env.listItem(iso, 'sess-ce-a', `${en.bindingId}:edge-item`)).pendingComments, 1);

  // 正常 execute 完成第一条
  const ex1 = await iso.call('board_checkpoint', { action: 'execute', ...op1, expectedOperationVersion: prep1.operationVersion }, ctxA);
  assert.equal(ex1.ok, true);
  assert.equal(ex1.state, 'applied');
  assert.equal((await env.listItem(iso, 'sess-ce-a', `${en.bindingId}:edge-item`)).pendingComments, 0);

  // 场景 A：同一串新回复并投递给 agent → 新回复必须进入 open，计数恢复 1
  const rep = await env.humanRunner.call('board_page_comment', {
    expectedSession: 'sess-ce-user', action: 'reply', thread_id: c1.thread_id, text: '补充第二条要求',
  }, ctxUser);
  assert.equal(rep.ok, true, JSON.stringify(rep));
  const repSent = await env.humanRunner.call('board_page_comment', {
    expectedSession: 'sess-ce-user', action: 'sent', thread_id: c1.thread_id, reply_id: rep.reply_id, expect: '补充第二条要求', sentAt: Date.now(),
  }, ctxUser);
  assert.equal(repSent.ok, true, JSON.stringify(repSent));

  const cf2 = await doConfirm(env, iso, board, { ...key, generation: 1 }, ctxA, 'ce-cf-2');
  const openAfterReply = cf2.pending.filter(p => p.status === 'open');
  assert.equal(openAfterReply.length, 1, `new reply must be open: ${JSON.stringify(cf2.pending)}`);
  assert.equal(openAfterReply[0].messageId, rep.reply_id);
  assert.equal((await env.listItem(iso, 'sess-ce-a', `${en.bindingId}:edge-item`)).pendingComments, 1);

  // 场景 B：用户编辑主贴并重发（新 msgRev）→ 新修订必须进入 open，不被旧已执行吞掉
  const ed = await env.humanRunner.call('board_page_comment', {
    expectedSession: 'sess-ce-user', action: 'edit', thread_id: c1.thread_id, text: '第一条要求（已修改）', expect: '第一条要求',
  }, ctxUser);
  assert.equal(ed.ok, true, JSON.stringify(ed));
  const edSent = await env.humanRunner.call('board_page_comment', {
    expectedSession: 'sess-ce-user', action: 'sent', thread_id: c1.thread_id, expect: '第一条要求（已修改）', sentAt: Date.now() + 10,
  }, ctxUser);
  assert.equal(edSent.ok, true, JSON.stringify(edSent));

  const cf3 = await doConfirm(env, iso, board, { ...key, generation: 1 }, ctxA, 'ce-cf-3');
  const openAfterEdit = cf3.pending.filter(p => p.status === 'open');
  assert.equal(openAfterEdit.length, 2, `both new reply and edited resend must be open: ${JSON.stringify(cf3.pending)}`);
  assert.ok(openAfterEdit.some(p => p.messageId === c1.thread_id && p.msgRev !== p1.msgRev), 'edited resend must have new msgRev in open');
  assert.equal((await env.listItem(iso, 'sess-ce-a', `${en.bindingId}:edge-item`)).pendingComments, 2);

  // 场景 C：目标块版本在 prepare 后、execute 前变化 → execute 标 review，不能误标为已处理
  const pReply = openAfterEdit.find(p => p.messageId === rep.reply_id);
  const payloadRep = {
    threadId: pReply.threadId, messageId: pReply.messageId, msgRev: pReply.msgRev,
    targetId: pReply.targetId, targetVersion: pReply.targetVersion,
  };
  const opRep = { boardKey: board.boardKey, ...key, generation: 1, expectedRevision: cf3.revision, operationId: 'op-ce-rep', payload: payloadRep };
  const prepRep = await iso.call('board_checkpoint', { action: 'prepare', ...opRep, kind: 'comment' }, ctxA);
  assert.equal(prepRep.ok, true);

  // 外部（页面用户）改动目标进度记录，使其版本递增
  const curRec = await env.currentRecord(board, ctxUser);
  const userEdit = await env.humanRunner.call('board_page_commit', {
    expectedSession: 'sess-ce-user',
    writes: [{ op: 'update', collection: 'elements', doc_id: board.recordId, if_version: curRec.recordVersion, data: { x: (curRec.recordDoc.data.x ?? 0) + 10 } }],
  }, ctxUser);
  assert.equal(userEdit.ok, true, JSON.stringify(userEdit));

  const exRep = await iso.call('board_checkpoint', { action: 'execute', ...opRep, expectedOperationVersion: prepRep.operationVersion }, ctxA);
  assert.equal(exRep.ok, true, JSON.stringify(exRep));
  assert.equal(exRep.state, 'review', 'target version drift must land in review, not applied');
  // 未 applied 时该条仍保持 open（直到下次 confirm 标 target_changed），绝不能被误判为已处理
  const stAfterReview = await iso.call('board_checkpoint', { action: 'status', boardKey: board.boardKey, ...key }, ctxA);
  assert.ok(stAfterReview.ok && Array.isArray(stAfterReview.pending), `status after review failed: ${JSON.stringify(stAfterReview)}`);
  const repRow = stAfterReview.pending.find(p => p.messageId === rep.reply_id);
  assert.ok(repRow, `reply pending row missing: ${JSON.stringify(stAfterReview.pending)}`);
  assert.equal(repRow.status, 'open', 'review-state execute must not falsely close open pending');
});

// ===== 5. 兼容旧已执行记录（0.11.0 遗留：op 已 applied 但 pending 仍 open）=====

test('M11.4 R15 legacy compat: existing applied comment op with stale open pending is reconciled out of open on confirm', async t => {
  const env = createM114Env(t);
  const ctxUser = env.m.ctxFor('sess-leg-user');
  const ctxA = env.m.ctxFor('sess-leg-a');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso = env.spawn();

  const en = await env.enableWork(iso, { board, itemId: 'leg-item', sessionId: 'sess-leg-a', requestId: 'leg-en-1' });
  const key = { bindingId: en.bindingId, itemId: 'leg-item' };
  await env.deliveredComment(board, 'sess-leg-user', board.recordId, '历史已执行评论');

  const cf1 = await doConfirm(env, iso, board, { ...key, generation: 1 }, ctxA, 'leg-cf-1');
  const p = cf1.pending[0];
  const payload = { threadId: p.threadId, messageId: p.messageId, msgRev: p.msgRev, targetId: p.targetId, targetVersion: p.targetVersion };
  const op = { boardKey: board.boardKey, ...key, generation: 1, expectedRevision: cf1.revision, operationId: 'op-leg-1', payload };
  const prep = await iso.call('board_checkpoint', { action: 'prepare', ...op, kind: 'comment' }, ctxA);
  const ex = await iso.call('board_checkpoint', { action: 'execute', ...op, expectedOperationVersion: prep.operationVersion }, ctxA);
  assert.equal(ex.ok, true);
  assert.equal(ex.state, 'applied');

  // 模拟 0.11.0 遗留库状态：resume_operation_v4 已 applied，但 resume_pending_v4 仍是 open
  await env.m.dbExec(board.dbPath, `UPDATE resume_pending_v4 SET status = 'open'
    WHERE binding_id = ? AND item_id = ? AND thread_id = ? AND message_id = ? AND msg_rev = ? AND target_version = ?`,
  [en.bindingId, 'leg-item', p.threadId, p.messageId, p.msgRev, p.targetVersion]);

  // 触发一次 confirm 后，应识别旧已执行记录并将其退出 open，面板 pendingComments 归 0
  const cf2 = await doConfirm(env, iso, board, { ...key, generation: 1 }, ctxA, 'leg-cf-2');
  assert.ok(Array.isArray(cf2.pending) && cf2.pending.length === 1, `expected 1 pending entry, got ${JSON.stringify(cf2.pending)}`);
  assert.notEqual(cf2.pending[0].status, 'open', `legacy applied op must not stay open after confirm, got ${cf2.pending[0].status}`);
  await assertPendingComments(env, iso, 'sess-leg-a', `${en.bindingId}:leg-item`, 0, 'legacy compat page list');
});
