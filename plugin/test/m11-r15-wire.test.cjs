'use strict';

// M11.4 R15（0.11.2）隔离测试：
// 1. 经真实宿主消息通道（cindy.onHostMessage -> cindy.send）验证 board_read op=operation 默认列表、4096 预算、单项及错误回包，
//    并核对 owner 查 prepared external 可拿到 targetRef（不泄露原 payload/payloadDigest/会话号）且不假装可自动核实；
// 2. 受管评论仅回复未执行时，handoff（awaiting_agent）、status（open）与页面 pendingComments 保持一致不漏办；
//    执行 kind=comment 后转 agent_handled + handledBy、不替人 resolve；同串新要求/编辑重发不吞；非受管普通评论不回归。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const { createM114Env, sha256Hex } = require('./fixtures/m114-fixture.cjs');

const MAIN_FILE = require.resolve('../main.js');

function spawnWireHost(env) {
  let receive = null;
  const sent = [];
  let wireSeq = 0;
  const cindy = {
    library: req => env.m.host.library(req),
    fs: req => env.m.host.fs(req),
    onHostMessage(fn) {
      receive = fn;
    },
    async send(msg) {
      sent.push(msg);
    },
  };
  const sandbox = {
    cindy,
    TextEncoder,
    TextDecoder,
    URL,
    console,
    setTimeout,
    clearTimeout,
    crypto: globalThis.crypto,
  };
  vm.runInNewContext(fs.readFileSync(MAIN_FILE, 'utf8').replace('{ taskBoards: true }', '{}'), sandbox, { filename: MAIN_FILE });
  assert.equal(typeof receive, 'function', 'main.js must register cindy.onHostMessage handler');

  async function callWire(tool, args = {}, ctx = env.m.ctxFor('sess-wire-default')) {
    const callId = `wire-${++wireSeq}`;
    env.m.raw.activeCalls.add(callId);
    const beforeLen = sent.length;
    await receive({ type: 'tool-call', callId, tool, args: { ...args, session_context: ctx } });
    assert.equal(sent.length, beforeLen + 1, `${tool}(${args.op ?? args.action ?? ''}): host must receive exactly one tool-result via cindy.send`);
    const frame = sent[sent.length - 1];
    assert.equal(frame.type, 'tool-result');
    assert.equal(frame.callId, callId);
    assert.equal(frame.ok, true);
    assert.ok(frame.result && typeof frame.result === 'object', 'tool-result must contain result object');
    assert.ok(frame.result.structuredContent && typeof frame.result.structuredContent === 'object', 'tool-result must contain structuredContent');
    assert.ok(Array.isArray(frame.result.content) && frame.result.content.length >= 1, 'tool-result must contain text content');
    assert.equal(frame.result.content[0].type, 'text');
    assert.equal(typeof frame.result.content[0].text, 'string');
    assert.ok(frame.result.content[0].text.length > 0, 'resultText must be non-empty');
    return { frame, body: frame.result.structuredContent, text: frame.result.content[0].text };
  }

  return { callWire, sent };
}

function noLeak(obj, secrets, label) {
  const txt = JSON.stringify(obj);
  for (const s of secrets) assert.ok(!txt.includes(s), `${label}: must not leak "${s}"`);
}

function hasTargetRef(obj, expectedRef) {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.targetRef === expectedRef) return true;
  if (obj.targetRef && typeof obj.targetRef === 'object' && obj.targetRef.targetRef === expectedRef) return true;
  return false;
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

function findActionable(handoff, threadId, messageId = threadId) {
  assert.equal(handoff.ok, true, `handoff failed: ${JSON.stringify(handoff)}`);
  assert.ok(handoff.comments && Array.isArray(handoff.comments.actionable), `handoff missing comments.actionable: ${JSON.stringify(handoff)}`);
  return handoff.comments.actionable.find(c => c.threadId === threadId && c.messageId === messageId) ?? null;
}

async function assertPendingComments(env, iso, sessionId, key, expected, label) {
  const item = await env.listItem(iso, sessionId, key);
  assert.ok(item, `${label}: item ${key} missing from page list`);
  assert.equal(item.pendingComments, expected, `${label}: expected pendingComments=${expected}, got ${item.pendingComments}`);
}

// ===== 1. 真实 onHostMessage -> send 通道：operation 默认列表、4096、单项、错误与外部分权 =====

test('M11.4 R15 wire: board_read op=operation delivers valid host tool-result via onHostMessage->send for list, 4096, single item, and errors', async t => {
  const env = createM114Env(t);
  const ctxUser = env.m.ctxFor('sess-wire-user');
  const ctxA = env.m.ctxFor('sess-wire-a');
  const ctxB = env.m.ctxFor('sess-wire-b');
  const ctxC = env.m.ctxFor('sess-wire-c');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso = env.spawn();

  const en = await env.enableWork(iso, { board, itemId: 'signup', sessionId: 'sess-wire-a', requestId: 'wire-en-1' });
  const key = { bindingId: en.bindingId, itemId: 'signup' };
  const extOpId = 'signup-write-1';
  const secretDigest = sha256Hex('secret-external-payload-body');

  // A 准备一条 external 操作（不执行）
  const prepExt = await iso.call('board_checkpoint', {
    action: 'prepare',
    boardKey: board.boardKey,
    ...key,
    generation: 1,
    expectedRevision: 1,
    kind: 'external',
    operationId: extOpId,
    payload: { targetRef: 'signup.md', payloadDigest: secretDigest },
  }, ctxA);
  assert.equal(prepExt.ok, true, JSON.stringify(prepExt));

  // B 接手成为第 2 任负责人
  const clB = await env.claimWork(iso, { board, ...key, sessionId: 'sess-wire-b', requestId: 'wire-claim-b' });
  assert.equal(clB.ok, true, JSON.stringify(clB));

  // 启动真实宿主消息通道实例（直接加载 plugin/main.js，经 onHostMessage -> cindy.send）
  const wire = spawnWireHost(env);

  // 1) 默认列表
  const listRes = await wire.callWire('board_read', { op: 'operation', ...key }, ctxB);
  assert.equal(listRes.body.ok, true, JSON.stringify(listRes.body));
  assert.ok(Array.isArray(listRes.body.operations) && listRes.body.operations.length === 1,
    `expected 1 operation in list, got ${JSON.stringify(listRes.body)}`);
  const listOp = listRes.body.operations[0];
  assert.equal(listOp.operationId, extOpId);
  assert.equal(listOp.state, 'prepared');
  assert.equal(listOp.operationVersion, 1);
  assert.ok(hasTargetRef(listOp, 'signup.md'), `list item must expose targetRef=signup.md, got ${JSON.stringify(listOp)}`);
  noLeak(listRes.frame, ['sess-wire-a', 'sess-wire-b', 'sess-wire-user', secretDigest], 'operation list wire frame');

  // 2) 4096 字节预算列表
  const tightRes = await wire.callWire('board_read', { op: 'operation', ...key, maxBytes: 4096 }, ctxB);
  assert.equal(tightRes.body.ok, true, JSON.stringify(tightRes.body));
  assert.ok(Buffer.byteLength(JSON.stringify(tightRes.body), 'utf8') <= 4096, '4096-budget response must fit within 4096 bytes');
  assert.ok(Array.isArray(tightRes.body.operations) && tightRes.body.operations.length === 1);
  assert.ok(hasTargetRef(tightRes.body.operations[0], 'signup.md'),
    `4096 list item must expose targetRef=signup.md, got ${JSON.stringify(tightRes.body.operations[0])}`);

  // 3) 单项查询：必须返回 operationId、状态、版本、可核查 targetRef，不泄露原 payloadDigest，且不假装能自动执行/核实外部副作用
  const singleRes = await wire.callWire('board_read', { op: 'operation', ...key, operationId: extOpId }, ctxB);
  assert.equal(singleRes.body.ok, true, JSON.stringify(singleRes.body));
  assert.equal(singleRes.body.operationId, extOpId);
  assert.equal(singleRes.body.state, 'prepared');
  assert.equal(singleRes.body.operationVersion, 1);
  assert.equal(singleRes.body.safeNext, 'reconcile', `external prepared op must not claim auto-execute, got ${JSON.stringify(singleRes.body)}`);
  assert.ok(hasTargetRef(singleRes.body, 'signup.md'), `single item must expose targetRef=signup.md, got ${JSON.stringify(singleRes.body)}`);
  assert.equal('payload' in singleRes.body, false, 'must not expose raw payload');
  noLeak(singleRes.frame, ['sess-wire-a', 'sess-wire-b', 'sess-wire-user', secretDigest], 'operation single wire frame');

  // 4) 错误回包：不存在的操作号
  const absentRes = await wire.callWire('board_read', { op: 'operation', ...key, operationId: 'absent-op' }, ctxB);
  assert.equal(absentRes.body.ok, false);
  assert.equal(absentRes.body.errorCode, 'OPERATION_NOT_FOUND');

  // 5) 分权保护：旧负责人 A 与其他会话 C 均返回 NOT_OWNER 且不泄露 targetRef 或 operationId
  for (const [label, ctx] of [['former owner A', ctxA], ['other session C', ctxC]]) {
    const denied = await wire.callWire('board_read', { op: 'operation', ...key }, ctx);
    assert.equal(denied.body.ok, false, `${label} must be denied`);
    assert.equal(denied.body.errorCode, 'NOT_OWNER');
    noLeak(denied.frame, [extOpId, 'signup.md', secretDigest], `denied ${label}`);
  }
});

// ===== 2. 受管评论仅回复未执行不漏办；执行后保留 handledBy 且不替人解决；新要求不吞；普通评论不回归 =====

test('M11.4 R15 managed comment reply-only stays awaiting_agent across handoff/status/panel; execute handles it with handledBy; normal comment keeps reply-clears behavior', async t => {
  const env = createM114Env(t);
  const ctxUser = env.m.ctxFor('sess-mc-user');
  const ctxA = env.m.ctxFor('sess-mc-a');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso = env.spawn();

  // 先放一个非受管无关块，用来验证普通评论不回归
  const addBlock = await env.humanRunner.call('board_page_commit', {
    expectedSession: 'sess-mc-user',
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e500', data: { type: 'shape', kind: 'rect', x: 2400, y: 80, w: 160, h: 60, color: 'white', text: '普通块' } }],
  }, ctxUser);
  assert.equal(addBlock.ok, true, JSON.stringify(addBlock));

  const en = await env.enableWork(iso, { board, itemId: 'doc-item', sessionId: 'sess-mc-a', requestId: 'mc-en-1' });
  const key = { bindingId: en.bindingId, itemId: 'doc-item' };
  const listKey = `${en.bindingId}:doc-item`;

  // 用户在受管进度记录上发评论 c1，并在普通块 e500 上发评论 c2
  const cManaged = await env.deliveredComment(board, 'sess-mc-user', board.recordId, '是否需要帮忙借书');
  const cNormal = await env.deliveredComment(board, 'sess-mc-user', 'e500', '这个普通块字号改大一点');

  // 确认补读：cManaged 进入受管待办（open），cNormal 不进受管待办
  const cf1 = await doConfirm(env, iso, board, { ...key, generation: 1 }, ctxA, 'mc-cf-1');
  assert.equal(cf1.pending.length, 1);
  assert.equal(cf1.pending[0].threadId, cManaged.thread_id);
  assert.equal(cf1.pending[0].status, 'open');
  await assertPendingComments(env, iso, 'sess-mc-a', listKey, 1, 'initial managed pending');

  // 1) agent 仅对受管评论回复说明（例如暂停等待确认），未执行 kind=comment
  const repManaged = await iso.call('board_comment_reply', { thread_id: cManaged.thread_id, text: '已看到，暂缓处理等确认' }, ctxA);
  assert.equal(repManaged.ok, true, JSON.stringify(repManaged));

  // 回复后立即查 handoff / status / 页面计数：三处必须一致仍为待处理，绝不能漏办！
  const hAfterReply = await iso.call('board_read', { op: 'handoff' }, ctxA);
  const actManagedAfterReply = findActionable(hAfterReply, cManaged.thread_id);
  assert.ok(actManagedAfterReply, `reply-only managed comment must stay in handoff.comments.actionable, got ${JSON.stringify(hAfterReply.comments)}`);
  assert.ok(Array.isArray(actManagedAfterReply.reasons) && actManagedAfterReply.reasons.includes('awaiting_agent')
    && !actManagedAfterReply.reasons.includes('agent_handled'),
  `reply-only managed comment must stay awaiting_agent, got ${JSON.stringify(actManagedAfterReply)}`);
  assert.ok(hAfterReply.comments.actionableTotal >= 1);

  const stAfterReply = await iso.call('board_checkpoint', { action: 'status', boardKey: board.boardKey, ...key }, ctxA);
  assert.equal(stAfterReply.ok, true);
  assert.equal(stAfterReply.pending[0].status, 'open', 'reply-only managed comment must stay open in status');
  await assertPendingComments(env, iso, 'sess-mc-a', listKey, 1, 'reply-only managed comment must stay 1 in panel');

  // 再 confirm 一次后依然不漏办
  const cf2 = await doConfirm(env, iso, board, { ...key, generation: 1 }, ctxA, 'mc-cf-2');
  assert.equal(cf2.pending[0].status, 'open');
  const hAfterCf2 = await iso.call('board_read', { op: 'handoff' }, ctxA);
  const actAfterCf2 = findActionable(hAfterCf2, cManaged.thread_id);
  assert.ok(actAfterCf2 && actAfterCf2.reasons.includes('awaiting_agent'),
    `confirm after reply-only must still show awaiting_agent, got ${JSON.stringify(actAfterCf2)}`);

  // 2) 非受管普通评论 cNormal：回复后应按旧语义退出 awaiting_agent（不回归）
  const hNormalBefore = await iso.call('board_read', { op: 'handoff' }, ctxA);
  const actNormalBefore = findActionable(hNormalBefore, cNormal.thread_id);
  assert.ok(actNormalBefore && actNormalBefore.reasons.includes('awaiting_agent'),
    `normal comment should start awaiting_agent, got ${JSON.stringify(actNormalBefore)}`);

  const repNormal = await iso.call('board_comment_reply', { thread_id: cNormal.thread_id, text: '已调大字号' }, ctxA);
  assert.equal(repNormal.ok, true, JSON.stringify(repNormal));

  const hNormalAfter = await iso.call('board_read', { op: 'handoff' }, ctxA);
  assert.equal(findActionable(hNormalAfter, cNormal.thread_id), null,
    `normal comment after agent reply should leave actionable, got ${JSON.stringify(hNormalAfter.comments)}`);

  // 3) 对受管评论执行 prepare + execute(kind=comment)：三处同步转为已处理，保留 handledBy，绝不替人 resolve
  const p0 = cf2.pending[0];
  const cmPayload = {
    threadId: p0.threadId, messageId: p0.messageId, msgRev: p0.msgRev,
    targetId: p0.targetId, targetVersion: p0.targetVersion,
  };
  const cmOp = {
    boardKey: board.boardKey, ...key, generation: 1, expectedRevision: cf2.revision,
    operationId: 'op-mc-handle-1', payload: cmPayload,
  };
  const prep = await iso.call('board_checkpoint', { action: 'prepare', ...cmOp, kind: 'comment' }, ctxA);
  assert.equal(prep.ok, true, JSON.stringify(prep));
  const ex = await iso.call('board_checkpoint', { action: 'execute', ...cmOp, expectedOperationVersion: prep.operationVersion }, ctxA);
  assert.equal(ex.ok, true, JSON.stringify(ex));
  assert.equal(ex.state, 'applied');

  const stHandled = await iso.call('board_checkpoint', { action: 'status', boardKey: board.boardKey, ...key }, ctxA);
  assert.equal(stHandled.pending[0].status, 'handled');
  assert.equal(stHandled.pending[0].handledBy, 'op-mc-handle-1');
  await assertPendingComments(env, iso, 'sess-mc-a', listKey, 0, 'panel drops to 0 after execute');

  const hHandled = await iso.call('board_read', { op: 'handoff' }, ctxA);
  const actHandled = findActionable(hHandled, cManaged.thread_id);
  assert.ok(actHandled, `handled-but-unresolved managed comment should stay visible as agent_handled, got ${JSON.stringify(hHandled.comments)}`);
  assert.ok(actHandled.reasons.includes('agent_handled') && !actHandled.reasons.includes('awaiting_agent'),
    `expected agent_handled, got ${JSON.stringify(actHandled)}`);
  assert.equal(actHandled.handledBy, 'op-mc-handle-1');
  assert.ok((hHandled.comments.agentHandledTotal ?? 0) >= 1);

  const threadDoc = (await iso.call('board_read', { op: 'get', collection: 'comments', doc_id: cManaged.thread_id }, ctxA)).docs?.[0]?.data;
  assert.ok(threadDoc);
  assert.notEqual(threadDoc.resolved, true, 'must never auto-resolve for user');

  // 4) 同串新要求（用户新回复投递）不被吞；即便 agent 只回复了新消息，新消息仍保持 awaiting_agent / open / 面板 1
  const newRep = await env.humanRunner.call('board_page_comment', {
    expectedSession: 'sess-mc-user', action: 'reply', thread_id: cManaged.thread_id, text: '那帮我再借两本',
  }, ctxUser);
  assert.equal(newRep.ok, true, JSON.stringify(newRep));
  const newRepSent = await env.humanRunner.call('board_page_comment', {
    expectedSession: 'sess-mc-user', action: 'sent', thread_id: cManaged.thread_id, reply_id: newRep.reply_id, expect: '那帮我再借两本', sentAt: Date.now() + 20,
  }, ctxUser);
  assert.equal(newRepSent.ok, true, JSON.stringify(newRepSent));

  const cf3 = await doConfirm(env, iso, board, { ...key, generation: 1 }, ctxA, 'mc-cf-3');
  const newRow = cf3.pending.find(p => p.threadId === cManaged.thread_id && p.messageId === newRep.reply_id);
  assert.ok(newRow && newRow.status === 'open', `new reply on same thread must be open, got ${JSON.stringify(cf3.pending)}`);
  await assertPendingComments(env, iso, 'sess-mc-a', listKey, 1, 'new reply raises panel count to 1');

  // agent 仅回复一句说明，不执行处理：新回复仍须留在 handoff awaiting_agent
  const repAgain = await iso.call('board_comment_reply', { thread_id: cManaged.thread_id, text: '收到新要求，稍后处理' }, ctxA);
  assert.equal(repAgain.ok, true, JSON.stringify(repAgain));
  const hNewReply = await iso.call('board_read', { op: 'handoff' }, ctxA);
  const actNewReply = findActionable(hNewReply, cManaged.thread_id, newRep.reply_id);
  assert.ok(actNewReply && actNewReply.reasons.includes('awaiting_agent') && !actNewReply.reasons.includes('agent_handled'),
    `reply-only on new managed reply must stay awaiting_agent, got ${JSON.stringify(actNewReply)}`);
});
