'use strict';
// r4.0 第二轮总审阻塞回归：B01（已验证终态）、B02（同串多消息分条保存）、B03（有效状态贯通 status/大纲/md/页面）、
// B06（Markdown 圆点端不当箭头）。每项都覆盖审查给出的触发路径。
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const crypto = require('node:crypto');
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
    const callId = `b-${++callN}`;
    fake.activeCalls?.add(callId);
    return backend.handle({ tool, callId, args: { ...args, session_context: ctx } });
  };
  const user = (action, args) => call('board_page_comment', { expectedSession: 'sess-user', action, ...args }, ctxFor('sess-user'));
  const seqNow = async () => (await call('board_open', {}, ctxFor('sess-user'))).seq;
  return { fake, call, ctxFor, user, seqNow };
}

async function seedTargetAndSentComment(env, ctxA, text = '改成蓝色') {
  assert.equal((await env.call('board_write', {
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e1', data: { type: 'shape', x: 0, y: 0, w: 160, h: 80, text: '初稿' } }],
  }, ctxA)).ok, true);
  assert.equal((await env.user('create', { on: 'e1', at: { x: 160, y: 0 }, text })).ok, true);
  assert.equal((await env.user('sent', { thread_id: 'c1', expect: text, sentAt: 1000 })).ok, true);
}

async function verifyOnce(env, ctx, { messageId, reqId, toVersion }) {
  const cl = await env.call('board_comment_action', { action: 'claim', thread_id: 'c1', ...(messageId ? { message_id: messageId } : {}) }, ctx);
  assert.equal(cl.ok, true, JSON.stringify(cl));
  const ex = await env.call('board_comment_action', {
    action: 'execute', thread_id: 'c1', ...(messageId ? { message_id: messageId } : {}), msg_rev: cl.action.msgRev, request_id: reqId,
    writes: [{ op: 'update', collection: 'elements', doc_id: 'e1', if_version: toVersion - 1, data: { color: 'blue' } }],
  }, ctx);
  assert.equal(ex.ok, true, JSON.stringify(ex));
  const vf = await env.call('board_comment_action', {
    action: 'verify', thread_id: 'c1', ...(messageId ? { message_id: messageId } : {}), msg_rev: cl.action.msgRev,
    evidence: `已核对 e1 v${toVersion}`,
  }, ctx);
  assert.equal(vf.ok, true, JSON.stringify(vf));
  return { cl, ex, vf };
}

test('B01: verified 是该修订终态——block 不能改回、之后 execute/claim/verify 全拒且零写入；原请求仍可幂等重放', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a', { actor_label: 'AGY' });
  const ctxB = env.ctxFor('sess-b', { actor_label: 'Codex' });
  await seedTargetAndSentComment(env, ctxA);
  const { cl, ex } = await verifyOnce(env, ctxA, { reqId: 'req-1', toVersion: 2 });
  const seqAfterVerify = await env.seqNow();

  // 审查触发路径：原领取者先 block，再用新请求号 execute
  const blk = await env.call('board_comment_action', { action: 'block', thread_id: 'c1', msg_rev: cl.action.msgRev, note: '想改回阻塞' }, ctxA);
  assert.equal(blk.ok, false);
  assert.equal(blk.errorCode, 'ACTION_ALREADY_VERIFIED');
  const reExec = await env.call('board_comment_action', {
    action: 'execute', thread_id: 'c1', msg_rev: cl.action.msgRev, request_id: 'req-2',
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e9', data: { type: 'shape', x: 400, y: 0, w: 100, h: 60, text: '不应写入' } }],
  }, ctxA);
  assert.equal(reExec.errorCode, 'ACTION_ALREADY_VERIFIED');
  const reVerify = await env.call('board_comment_action', { action: 'verify', thread_id: 'c1', msg_rev: cl.action.msgRev, evidence: '再验一次' }, ctxA);
  assert.equal(reVerify.errorCode, 'ACTION_ALREADY_VERIFIED');
  // 他人也不能重新领取已验证修订
  const steal = await env.call('board_comment_action', { action: 'claim', thread_id: 'c1' }, ctxB);
  assert.equal(steal.errorCode, 'ACTION_ALREADY_VERIFIED');
  const blkB = await env.call('board_comment_action', { action: 'block', thread_id: 'c1', message_id: 'c1', note: 'B 想阻塞' }, ctxB);
  assert.equal(blkB.errorCode, 'ACTION_ALREADY_VERIFIED');
  assert.equal(await env.seqNow(), seqAfterVerify, '终态之后的拒绝不得产生任何改动');

  // 原请求幂等重放仍返回原结果
  const replay = await env.call('board_comment_action', {
    action: 'execute', thread_id: 'c1', msg_rev: cl.action.msgRev, request_id: 'req-1',
    writes: [{ op: 'update', collection: 'elements', doc_id: 'e1', if_version: 1, data: { color: 'blue' } }],
  }, ctxA);
  assert.equal(replay.ok, true);
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.seq, ex.seq);

  const st = await env.call('board_comment_action', { action: 'status', thread_id: 'c1' }, ctxA);
  assert.equal(st.action.status, 'verified');
  assert.equal(st.evidence.length, 1);
  assert.equal(st.evidence[0].targetVersion, 2);
  assert.equal(st.evidence[0].msgRev, cl.action.msgRev);

  // 用户编辑并重发 → 新修订可重新领取执行
  await env.user('edit', { thread_id: 'c1', expect: '改成蓝色', text: '改成深蓝' });
  await env.user('sent', { thread_id: 'c1', expect: '改成深蓝', sentAt: 3000 });
  const cl2 = await env.call('board_comment_action', { action: 'claim', thread_id: 'c1' }, ctxB);
  assert.equal(cl2.ok, true, JSON.stringify(cl2));
  assert.notEqual(cl2.action.msgRev, cl.action.msgRev);
});

test('B02: 同串不同消息各记一条——后领取不覆盖先领取的领取者、证据与已验证；旧消息不能重新进入领取', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a', { actor_label: 'AGY' });
  const ctxB = env.ctxFor('sess-b', { actor_label: 'Codex' });
  await seedTargetAndSentComment(env, ctxA, '第一条：改成蓝色');

  const clA = await env.call('board_comment_action', { action: 'claim', thread_id: 'c1', message_id: 'c1' }, ctxA);
  assert.equal(clA.ok, true);

  // Alex 在同串追加第二条行动要求并发给 agent
  const rep = await env.user('reply', { thread_id: 'c1', text: '第二条：加个边框' });
  assert.equal(rep.ok, true);
  assert.equal((await env.user('sent', { thread_id: 'c1', reply_id: rep.reply_id, expect: '第二条：加个边框', sentAt: 2000 })).ok, true);

  const clB = await env.call('board_comment_action', { action: 'claim', thread_id: 'c1', message_id: rep.reply_id }, ctxB);
  assert.equal(clB.ok, true, JSON.stringify(clB));
  assert.equal(clB.action.messageId, rep.reply_id);

  let st = await env.call('board_comment_action', { action: 'status', thread_id: 'c1' }, ctxA);
  assert.equal(st.actions.length, 2, '两条消息各一条记录');
  const recA = st.actions.find(a => a.messageId === 'c1');
  const recB = st.actions.find(a => a.messageId === rep.reply_id);
  assert.equal(recA.ownerId, clA.action.ownerId, 'A 的领取者未被覆盖');
  assert.equal(recA.status, 'claimed');
  assert.equal(recB.ownerId, clB.action.ownerId);

  // A 完成并验证第一条；B 的第二条不受影响
  const exA = await env.call('board_comment_action', {
    action: 'execute', thread_id: 'c1', message_id: 'c1', msg_rev: clA.action.msgRev, request_id: 'a-1',
    writes: [{ op: 'update', collection: 'elements', doc_id: 'e1', if_version: 1, data: { color: 'blue' } }],
  }, ctxA);
  assert.equal(exA.ok, true, JSON.stringify(exA));
  const vfA = await env.call('board_comment_action', {
    action: 'verify', thread_id: 'c1', message_id: 'c1', msg_rev: clA.action.msgRev, evidence: '已核对 e1 v2 蓝色',
  }, ctxA);
  assert.equal(vfA.ok, true, JSON.stringify(vfA));

  // B 处理第二条（目标块已被 A 改到 v2，B 领取时记的是 v1，需先复核：执行被拒）
  const exBStale = await env.call('board_comment_action', {
    action: 'execute', thread_id: 'c1', message_id: rep.reply_id, msg_rev: clB.action.msgRev, request_id: 'b-1',
  }, ctxB);
  assert.equal(exBStale.errorCode, 'TARGET_VERSION_CHANGED');
  // B 阻塞后重新领取同一修订，按新版本继续；原阻塞历史保留
  assert.equal((await env.call('board_comment_action', {
    action: 'block', thread_id: 'c1', message_id: rep.reply_id, msg_rev: clB.action.msgRev, note: '目标已被改，复核',
  }, ctxB)).ok, true);
  const reclB = await env.call('board_comment_action', { action: 'claim', thread_id: 'c1', message_id: rep.reply_id }, ctxB);
  assert.equal(reclB.ok, true, JSON.stringify(reclB));
  assert.equal(reclB.action.targetVersion, 2);
  const exB = await env.call('board_comment_action', {
    action: 'execute', thread_id: 'c1', message_id: rep.reply_id, msg_rev: clB.action.msgRev, request_id: 'b-2',
    writes: [{ op: 'update', collection: 'elements', doc_id: 'e1', if_version: 2, data: { text: '初稿（加边框）' } }],
  }, ctxB);
  assert.equal(exB.ok, true, JSON.stringify(exB));

  // 第一条仍是 A 的已验证记录，证据保留；旧消息不能重新领取
  st = await env.call('board_comment_action', { action: 'status', thread_id: 'c1', message_id: 'c1' }, ctxA);
  assert.equal(st.action.recordedStatus, 'verified');
  assert.equal(st.action.ownerId, clA.action.ownerId);
  assert.equal(st.evidence.at(-1).summary, '已核对 e1 v2 蓝色');
  const reclaimOld = await env.call('board_comment_action', { action: 'claim', thread_id: 'c1', message_id: 'c1' }, ctxB);
  assert.equal(reclaimOld.errorCode, 'ACTION_ALREADY_VERIFIED');

  // 两条记录都在大纲里
  const out = await env.call('board_read', { op: 'outline' }, ctxA);
  const th = out.threads.find(x => x.id === 'c1');
  assert.equal(th.actions.length, 2);
  assert.deepEqual(th.actions.map(a => a.messageId).sort(), ['c1', rep.reply_id].sort());
});

test('B03: 编辑评论或改目标块后，status、大纲、md 一律显示需复核并保留旧证据与版本', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a', { actor_label: 'AGY' });
  await seedTargetAndSentComment(env, ctxA);
  await verifyOnce(env, ctxA, { reqId: 'req-1', toVersion: 2 });

  // 有效时三处都是 verified
  let out = await env.call('board_read', { op: 'outline' }, ctxA);
  assert.equal(out.threads.find(x => x.id === 'c1').action.status, 'verified');

  // 其他人改了目标块
  assert.equal((await env.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [{ op: 'update', collection: 'elements', doc_id: 'e1', if_version: 2, data: { text: 'Alex 又改了' } }],
  }, env.ctxFor('sess-user'))).ok, true);

  let st = await env.call('board_comment_action', { action: 'status', thread_id: 'c1' }, ctxA);
  assert.equal(st.action.status, 'needs_review');
  assert.equal(st.action.recordedStatus, 'verified');
  assert.equal(st.action.review.targetChanged, true);
  assert.equal(st.action.review.currentTargetVersion, 3);
  assert.equal(st.action.targetVersion, 2, '保留证据对应的版本');
  assert.equal(st.stale.targetChanged, true);
  assert.equal(st.evidence.length, 1);

  out = await env.call('board_read', { op: 'outline' }, ctxA);
  const th = out.threads.find(x => x.id === 'c1');
  assert.equal(th.action.status, 'needs_review');
  assert.equal(th.action.recordedStatus, 'verified');

  // 触发一次 md 同步（agent 回复会刷新快照），md 不能再写 verified
  assert.equal((await env.call('board_comment_reply', { thread_id: 'c1', text: '看到目标块被改了，需要复核' }, ctxA)).ok, true);
  const md = readFileSync(join(env.fake.workdir, 'docs/board.md'), 'utf8');
  const line = md.split('\n').find(l => l.includes('[c1 ·'));
  assert.ok(line, md);
  assert.ok(line.includes('needs_review') && line.includes('原为 verified') && line.includes('e1 v2'), line);
  assert.equal(/\[verified/.test(line), false, line);

  // 编辑原评论（不重发）也要需复核
  const env2 = makeEnv(t);
  const ctxA2 = env2.ctxFor('sess-a', { actor_label: 'AGY' });
  await seedTargetAndSentComment(env2, ctxA2);
  await verifyOnce(env2, ctxA2, { reqId: 'req-1', toVersion: 2 });
  await env2.user('edit', { thread_id: 'c1', expect: '改成蓝色', text: '改成红色' });
  const st2 = await env2.call('board_comment_action', { action: 'status', thread_id: 'c1', message_id: 'c1' }, ctxA2);
  assert.equal(st2.action.status, 'needs_review');
  assert.equal(st2.action.review.delivered, false);
  assert.equal(st2.action.review.msgChanged, true);
});

test('B02/B03 兼容：旧数据的单个 thread.action 照样读；无修订依据时显示需复核，已验证仍是终态', async t => {
  const env = makeEnv(t);
  const ctxB = env.ctxFor('sess-b');
  const opened = await env.call('board_open', {}, ctxB);
  const dbPath = `boards/${opened.boardKey}/board.sqlite`;
  const text = '旧版行动';
  const sentAt = 1000;
  const sentSeq = 1;
  const msgRev = crypto.createHash('sha256').update(JSON.stringify(['c1', text, 0, sentAt, sentSeq])).digest('hex').slice(0, 16);
  const legacy = {
    on: null, at: { x: 0, y: 0 }, by: 'user', text, createdAt: 900, toAgent: true, sentAt, sentSeq,
    replies: [], reactions: {}, resolved: false, unread: false,
    action: {
      status: 'verified', messageId: 'c1', msgRev, ownerId: 'ses:0000000000000000', targetId: null, targetVersion: null,
      updatedAt: 1100, evidence: [{ summary: '旧证据', at: 1100 }], requests: {},
    },
  };
  await env.fake.library({
    op: 'db.exec', dbPath,
    sql: `INSERT INTO board_changes(seq, collection, doc_id, op, version, data, actor, committedAt, batch, revert_of, actor_id)
          VALUES (1, 'comments', 'c1', 'set', 1, ?, 'user', 1000, 1, NULL, NULL)`,
    params: [JSON.stringify(legacy)],
  });

  const st = await env.call('board_comment_action', { action: 'status', thread_id: 'c1' }, ctxB);
  assert.equal(st.ok, true);
  assert.equal(st.actions.length, 1);
  assert.equal(st.action.recordedStatus, 'verified');
  assert.equal(st.action.status, 'needs_review', '旧记录没有修订依据，不能直接显示已验证');
  assert.equal(st.evidence[0].summary, '旧证据');

  const claim = await env.call('board_comment_action', { action: 'claim', thread_id: 'c1' }, ctxB);
  assert.equal(claim.errorCode, 'ACTION_ALREADY_VERIFIED', '旧的已验证修订同样是终态');
});

test('B03: 页面 board.html 的有效状态函数与后台逐字一致', () => {
  const grab = file => {
    const src = readFileSync(join(__dirname, '..', file), 'utf8');
    const start = src.indexOf('// ACTION-EFFECTIVE-BEGIN');
    const end = src.indexOf('// ACTION-EFFECTIVE-END');
    assert.ok(start >= 0 && end > start, `${file} 缺少 ACTION-EFFECTIVE 标记`);
    return src.slice(start, end).split('\n').map(l => l.trim()).filter(Boolean).join('\n');
  };
  assert.equal(grab('ui/board.html'), grab('main.js'));
  const html = readFileSync(join(__dirname, '../ui/board.html'), 'utf8');
  assert.equal(/buildCommentActionBadge\([^)]*\.action\)/.test(html), false, '页面不能再直接用存下的 action.status');
  assert.ok(html.includes('needs_review: "需复核"'));
});

test('B06: Markdown 分开处理 none / circle / arrow，圆点不当箭头，关系清单写真实端点', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const res = await env.call('board_write', {
    writes: [
      { op: 'set', collection: 'elements', doc_id: 'e1', data: { type: 'shape', x: 0, y: 0, w: 140, h: 60, text: '甲' } },
      { op: 'set', collection: 'elements', doc_id: 'e2', data: { type: 'shape', x: 240, y: 0, w: 140, h: 60, text: '乙' } },
      { op: 'set', collection: 'elements', doc_id: 'e3', data: { type: 'shape', x: 480, y: 0, w: 140, h: 60, text: '丙' } },
      { op: 'set', collection: 'elements', doc_id: 'e4', data: { type: 'arrow', from: 'e1', to: 'e2', heads: ['circle', 'arrow'] } },
      { op: 'set', collection: 'elements', doc_id: 'e5', data: { type: 'arrow', from: 'e2', to: 'e3', heads: ['none', 'circle'] } },
      { op: 'set', collection: 'elements', doc_id: 'e6', data: { type: 'arrow', from: 'e1', to: 'e3', heads: ['circle', 'circle'], dash: true } },
      { op: 'set', collection: 'elements', doc_id: 'e7', data: { type: 'arrow', from: 'e3', to: 'e1', heads: ['arrow', 'circle'] } },
    ],
  }, ctxA);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.mdSync, 'written');
  const md = readFileSync(join(env.fake.workdir, 'docs/board.md'), 'utf8');
  const lines = md.split('\n');
  // ["circle","arrow"]：单向 e1→e2，绝不能变双向
  assert.ok(lines.includes('  e1 --> e2'), md);
  assert.equal(lines.includes('  e1 <--> e2'), false, md);
  // ["none","circle"]：无箭头，绝不能变成单向 -->
  assert.ok(lines.includes('  e2 --- e3'), md);
  assert.equal(lines.includes('  e2 --> e3'), false, md);
  // 双圆点虚线：无箭头虚线
  assert.ok(lines.includes('  e1 -.- e3'), md);
  // ["arrow","circle"]：起点箭头 → 反向
  assert.ok(lines.includes('  e3 <-- e1'), md);
  // 关系清单写真实端点
  assert.ok(md.includes('[e4] e1 → e2（实线、起点圆点、终点箭头、单向）'), md);
  assert.ok(md.includes('[e5] e2 — e3（实线、起点无、终点圆点、无箭头）'), md);
  assert.ok(md.includes('[e6] e1 ┄ e3（虚线、起点圆点、终点圆点、无箭头）'), md);
  assert.ok(md.includes('[e7] e3 ← e1（实线、起点箭头、终点圆点、反向）'), md);
});
