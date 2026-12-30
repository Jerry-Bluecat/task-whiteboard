'use strict';

// M11.4c 生产版续做接手：把 handoff/test/m11-isolated.test.cjs（M11.2）与 m11-recovery.test.cjs（M11.3）的场景搬到生产后台，
// policy.authorize 换成「页面 board_page_resume grant → agent enable/claim」；transfer 换成接收方 claim。另加页面允许相关用例与旧板不变用例。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createM114Env, sha256Hex, computeMsgRev } = require('./fixtures/m114-fixture.cjs');

function fails(res, label, code) {
  assert.ok(res && typeof res === 'object', `${label}: response must be an object`);
  assert.equal(res.ok, false, `${label}: expected ok=false, got ${JSON.stringify(res)}`);
  assert.equal(typeof res.errorCode, 'string', `${label}: expected errorCode, got ${JSON.stringify(res)}`);
  if (code) assert.equal(res.errorCode, code, `${label}: expected ${code}, got ${JSON.stringify(res)}`);
}
function noLeak(obj, rawIds, label) {
  const txt = JSON.stringify(obj);
  for (const id of rawIds) assert.ok(!txt.includes(id), `${label}: must never leak raw session_id "${id}"`);
}
const status = (iso, board, bindingId, itemId, ctx) => iso.call('board_checkpoint', { action: 'status', boardKey: board.boardKey, bindingId, itemId }, ctx);
async function batchMaxSeq(m, dbPath, batch) {
  const { rows } = await m.dbExec(dbPath, 'SELECT MAX(seq) AS s FROM board_changes WHERE batch = ?', [batch]);
  return rows[0]?.s == null ? null : Number(rows[0].s);
}
async function opCommits(m, dbPath, itemId, opId) {
  const { rows } = await m.dbExec(dbPath, "SELECT data FROM board_changes WHERE collection = 'board' AND doc_id = 'progress'");
  return rows.filter(r => { try { return JSON.parse(r.data)?.items?.[itemId]?.requestId === opId; } catch { return false; } }).length;
}
async function grantRows(m, dbPath) {
  return (await m.dbExec(dbPath, 'SELECT * FROM resume_grant ORDER BY created_at')).rows;
}

// ===== 页面允许：enable 只认页面写给本会话的一次性允许 =====

test('M11.4 grant/enable: no grant, other session, read-only/remote workdir, external actor and forged args are refused; page grant writes no board change', async t => {
  const env = createM114Env(t);
  const ctxA = env.m.ctxFor('sess-g-a');
  const ctxB = env.m.ctxFor('sess-g-b');
  const ctxUser = env.m.ctxFor('sess-g-user');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso = env.spawn();
  const seq0 = await env.seqOf(ctxUser);
  const md0 = env.readMd();
  const enableArgs = { action: 'enable', boardKey: board.boardKey, itemId: 'work-g', recordId: board.recordId, expectedSeq: seq0, requestId: 'en-g-1' };

  // 没有允许
  const noGrant = await iso.call('board_checkpoint', enableArgs, ctxA);
  fails(noGrant, 'enable without page grant', 'GRANT_REQUIRED');
  assert.match(noGrant.nextAction, /接手/);
  assert.ok(!(await env.m.listTables(board.dbPath)).some(name => name.startsWith('resume_')), 'refused enable must not create tables');
  // 自带审批号、伪造 policy、transfer 一律不认
  fails(await iso.call('board_checkpoint', { ...enableArgs, approvalId: 'appr-1' }, ctxA), 'approvalId arg', 'INVALID_ARGS');
  fails(await iso.call('board_checkpoint', { ...enableArgs, policy: { authorize: true } }, ctxA), 'forged policy arg', 'INVALID_ARGS');
  fails(await iso.call('board_checkpoint', { action: 'transfer', boardKey: board.boardKey, itemId: 'work-g' }, ctxA), 'transfer', 'ACTION_REMOVED');

  // 页面：expectedSession 不符、外部主体、只读目录都拒；list 在没开续做的板上只列出未管理的记录
  fails(await env.humanRunner.call('board_page_resume', { action: 'grant', expectedSession: 'sess-other', recordId: board.recordId, expectedSeq: seq0 }, ctxB),
    'page expectedSession mismatch', 'TASK_CONTEXT_CHANGED');
  fails(await env.page(iso, 'sess-g-b', 'list', {}, env.m.ctxFor('sess-g-b', { actor_id: 'ext-actor-01' })), 'external actor page list', 'IDENTITY_NOT_ALLOWED');
  fails(await env.page(iso, 'sess-g-b', 'grant', { recordId: board.recordId, expectedSeq: seq0 }, env.m.ctxFor('sess-g-b', { workdir_is_read_only: true })),
    'read-only page grant', 'READ_ONLY_CONTEXT');
  fails(await env.page(iso, 'sess-g-b', 'grant', { recordId: board.recordId, expectedSeq: seq0 + 5 }), 'stale seq grant', 'SEQ_CONFLICT');
  const list0 = await env.page(iso, 'sess-g-b', 'list');
  assert.equal(list0.ok, true);
  assert.deepEqual(list0.items.map(i => [i.state, i.key, i.grant]), [['unmanaged', board.recordId, null]]);

  // 会话 B 拿到允许：A 用不了（允许绑定接收方）；页面 grant 不改板、不改 md
  const gB = await env.grantEnable(iso, board, 'sess-g-b');
  assert.equal(gB.grant.action, 'enable');
  assert.equal(gB.grant.remainingSec, 600);
  assert.equal(await env.seqOf(ctxUser), seq0, 'page grant must not write the board');
  assert.equal(env.readMd(), md0, 'page grant must not touch docs/board.md');
  assert.deepEqual((await env.m.listTables(board.dbPath)).filter(name => name.startsWith('resume_')), ['resume_grant'],
    'page grant creates only the grant table');
  fails(await iso.call('board_checkpoint', enableArgs, ctxA), 'other session grant', 'GRANT_REQUIRED');

  // B 的外部主体身份 / 只读 / 非本机目录：都不能用 B 的允许
  fails(await iso.call('board_checkpoint', enableArgs, env.m.ctxFor('sess-g-b', { actor_id: 'ext-actor-01' })), 'external actor enable', 'IDENTITY_NOT_ALLOWED');
  fails(await iso.call('board_checkpoint', enableArgs, env.m.ctxFor('sess-g-b', { workdir_is_read_only: true })), 'read-only enable', 'READ_ONLY_CONTEXT');
  fails(await iso.call('board_checkpoint', enableArgs, env.m.ctxFor('sess-g-b', { workdir_is_local: false })), 'remote workdir enable', 'READ_ONLY_CONTEXT');
  fails(await iso.call('board_checkpoint', { ...enableArgs, recordId: 'e999999' }, ctxB), 'enable on other record', 'RECORD_MISMATCH');

  // 过期：直接把库里的允许改成已过期
  await env.m.dbExec(board.dbPath, 'UPDATE resume_grant SET expires_at = ?', [Date.now() - 1000]);
  fails(await iso.call('board_checkpoint', enableArgs, ctxB), 'expired grant', 'GRANT_REQUIRED');
  const listExpired = await env.page(iso, 'sess-g-b', 'list');
  assert.equal(listExpired.items[0].lastGrantExpired, true);
  assert.equal(listExpired.items[0].grant, null);

  // 撤销后不能用；没有有效允许再撤销 NO_GRANT
  await env.grantEnable(iso, board, 'sess-g-b');
  assert.equal((await env.page(iso, 'sess-g-b', 'revoke', { recordId: board.recordId })).ok, true);
  fails(await iso.call('board_checkpoint', enableArgs, ctxB), 'revoked grant', 'GRANT_REQUIRED');
  fails(await env.page(iso, 'sess-g-b', 'revoke', { recordId: board.recordId }), 'revoke without grant', 'NO_GRANT');

  // 同一（会话, 记录）重复 grant 只留一条有效允许
  await env.grantEnable(iso, board, 'sess-g-b');
  await env.grantEnable(iso, board, 'sess-g-b');
  const live = (await grantRows(env.m, board.dbPath)).filter(r => r.used_at === null && r.revoked_at === null && r.expires_at > Date.now());
  assert.equal(live.length, 1, 'only one live grant per (receiver, item)');
  noLeak(await grantRows(env.m, board.dbPath), ['sess-g-a', 'sess-g-b', 'sess-g-user'], 'grant table');

  // 正常 enable：用掉允许；同一允许不能再用；回包重放给原结果
  const en = await iso.call('board_checkpoint', enableArgs, ctxB);
  assert.equal(en.ok, true, JSON.stringify(en));
  assert.deepEqual([en.generation, en.revision, en.checkpointVersion, en.confirmedSeq, en.pending], [1, 1, 1, 0, []]);
  noLeak(en, ['sess-g-a', 'sess-g-b', 'sess-g-user'], 'enable');
  assert.equal(await env.seqOf(ctxUser), seq0, 'enable must not write the board');
  assert.equal(env.readMd(), md0);
  const replay = await iso.call('board_checkpoint', enableArgs, ctxB);
  assert.equal(replay.replayed, true);
  assert.equal(replay.bindingId, en.bindingId);
  assert.ok((await grantRows(env.m, board.dbPath)).some(r => r.used_at !== null), 'grant marked used in the enable batch');
  fails(await env.page(iso, 'sess-g-b', 'revoke', { recordId: board.recordId }), 'revoke after use', 'ALREADY_CLAIMED');
  fails(await env.page(iso, 'sess-g-a', 'grant', { recordId: board.recordId, expectedSeq: seq0 }), 'grant on enabled record', 'ALREADY_ENABLED');
  fails(await iso.call('board_checkpoint', { ...enableArgs, itemId: 'work-g2', requestId: 'en-g-2' }, ctxB), 'second enable', 'ALREADY_ENABLED');

  // list：本任务负责；不暴露原始会话号或 owner_ref
  const listB = await env.page(iso, 'sess-g-b', 'list');
  const itemB = listB.items[0];
  assert.equal(itemB.state, 'mine');
  assert.equal(itemB.key, `${en.bindingId}:work-g`);
  assert.equal(itemB.locateId, board.recordId);
  assert.equal(itemB.canLocate, true);
  assert.equal(typeof itemB.claimedAt, 'number');
  assert.equal(typeof listB.stateVersion, 'string');
  const listA = await env.page(iso, 'sess-g-a', 'list');
  assert.equal(listA.items[0].state, 'other');
  assert.equal(listA.items[0].claimedAt, null);
  const ownerRef = env.actorIdFor({ session_id: 'sess-g-b' });
  noLeak([listA, listB], ['sess-g-a', 'sess-g-b', 'sess-g-user', ownerRef], 'page list');
});

test('M11.4 enable race: two sessions each holding a grant, only one enable succeeds; other gets ALREADY_ENABLED', async t => {
  const env = createM114Env(t);
  const board = await env.m.initManagedBoard(env.humanRunner, env.m.ctxFor('sess-er-user'));
  const iso1 = env.spawn();
  const iso2 = env.spawn();
  await env.grantEnable(iso1, board, 'sess-er-a');
  await env.grantEnable(iso2, board, 'sess-er-b');
  const seq = await env.seqOf(env.m.ctxFor('sess-er-user'));
  const args = id => ({ action: 'enable', boardKey: board.boardKey, itemId: 'work-race', recordId: board.recordId, expectedSeq: seq, requestId: `en-${id}` });
  const [r1, r2] = await Promise.all([
    iso1.call('board_checkpoint', args('a'), env.m.ctxFor('sess-er-a')),
    iso2.call('board_checkpoint', args('b'), env.m.ctxFor('sess-er-b')),
  ]);
  assert.equal([r1, r2].filter(r => r.ok).length, 1, `only one enable wins: ${JSON.stringify([r1, r2])}`);
  fails(r1.ok ? r2 : r1, 'losing enable', 'ALREADY_ENABLED');
  const { rows } = await env.m.dbExec(board.dbPath, 'SELECT COUNT(*) AS n FROM resume_work_v4');
  assert.equal(Number(rows[0].n), 1);
});

// ===== M11.2 R06 搬移：enable + confirm 后台推导待办、3 次重放只推进一次、拒绝捷径与同号异文、板与 md 不变 =====

test('M11.4 R06: confirm derives delivered pending, replays idempotently, rejects shortcuts and same-ID mutation, leaves board and md untouched', async t => {
  const env = createM114Env(t);
  const ctxA = env.m.ctxFor('sess-r06-secret-a');
  const ctxB = env.m.ctxFor('sess-r06-secret-b');
  const ctxUser = env.m.ctxFor('sess-r06-secret-user');
  const secrets = ['sess-r06-secret-a', 'sess-r06-secret-b', 'sess-r06-secret-user'];
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso = env.spawn();
  const c1 = await env.deliveredComment(board, 'sess-r06-secret-user', board.targets.conclusionId, '要求一：核对导出边界');
  const c2 = await env.deliveredComment(board, 'sess-r06-secret-user', board.recordId, '要求二：补齐回归截图');
  const c3 = await env.humanRunner.call('board_page_comment', {
    expectedSession: 'sess-r06-secret-user', action: 'create', on: null, at: { x: 240, y: 240 }, text: '普通讨论未发给agent',
  }, ctxUser);
  const seqBefore = await env.seqOf(ctxUser);
  const mdBefore = env.readMd();

  const en = await env.enableWork(iso, { board, itemId: 'work1', sessionId: 'sess-r06-secret-a' });
  const bindingId = en.bindingId;
  const st = await status(iso, board, bindingId, 'work1', ctxA);
  assert.equal(st.ok, true);
  assert.equal(st.confirmedSeq, 0);
  noLeak(st, secrets, 'status');
  fails(await status(iso, board, bindingId, 'work1', ctxB), 'non-owner status', 'NOT_OWNER');

  const base = { action: 'confirm', boardKey: board.boardKey, bindingId, itemId: 'work1', generation: 1, expectedRevision: 1, expectedCheckpointVersion: 1 };
  fails(await iso.call('board_checkpoint', { ...base, requestId: 'cf-bare', confirmedSeq: seqBefore }, ctxA), 'bare seq');
  const mid = await iso.call('board_read', { op: 'resume', bindingId, itemId: 'work1', mode: 'delta', limit: 3 }, ctxA);
  assert.equal(mid.hasMore, true);
  fails(await iso.call('board_checkpoint', { ...base, requestId: 'cf-mid', completionToken: mid.nextPageToken }, ctxA), 'page token as completion');
  const full = await iso.call('board_read', { op: 'resume', bindingId, itemId: 'work1', mode: 'full' }, ctxA);
  fails(await iso.call('board_checkpoint', { ...base, requestId: 'cf-full', completionToken: full.completionToken || 'rc1-' + '0'.repeat(32) }, ctxA), 'full read');
  // 别的会话读完的窗口不能拿来确认
  const deltaB = await env.readAllDelta(iso, { bindingId, itemId: 'work1' }, ctxB).catch(() => null);
  if (deltaB?.completionToken) fails(await iso.call('board_checkpoint', { ...base, requestId: 'cf-other', completionToken: deltaB.completionToken }, ctxA), 'other session window');

  const delta = await env.readAllDelta(iso, { bindingId, itemId: 'work1', limit: 5 }, ctxA);
  const cfArgs = { ...base, requestId: 'cf-r06-1', completionToken: delta.completionToken, pending: [] };
  const cf1 = await iso.call('board_checkpoint', cfArgs, ctxA);
  assert.equal(cf1.ok, true, JSON.stringify(cf1));
  assert.deepEqual([cf1.confirmedSeq, cf1.generation, cf1.revision, cf1.checkpointVersion], [seqBefore, 1, 2, 2]);
  const threads = cf1.pending.map(p => p.threadId);
  assert.ok(threads.includes(c1.thread_id) && threads.includes(c2.thread_id), JSON.stringify(cf1.pending));
  assert.ok(!threads.includes(c3.thread_id), JSON.stringify(cf1.pending));
  noLeak(cf1, secrets, 'confirm');
  assert.equal(await env.seqOf(ctxUser), seqBefore);
  assert.equal(env.readMd(), mdBefore);
  for (let i = 0; i < 3; i += 1) {
    const rep = await iso.call('board_checkpoint', cfArgs, ctxA);
    assert.equal(rep.replayed, true);
    assert.deepEqual([rep.confirmedSeq, rep.revision, rep.pending], [seqBefore, 2, cf1.pending]);
  }
  fails(await iso.call('board_checkpoint', { ...cfArgs, expectedRevision: 99 }, ctxA), 'same requestId mutated', 'IDEMPOTENCY_CONFLICT');

  // 删除 c1、板又前进：旧窗口拒；新窗口确认时 c1 不被静默丢掉
  assert.equal((await env.humanRunner.call('board_page_comment', { expectedSession: 'sess-r06-secret-user', action: 'delete', thread_id: c1.thread_id }, ctxUser)).ok, true);
  const dDel = await env.readAllDelta(iso, { bindingId, itemId: 'work1' }, ctxA);
  assert.equal((await env.humanRunner.call('board_page_commit', {
    expectedSession: 'sess-r06-secret-user',
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e777', data: { type: 'shape', kind: 'rect', x: 1900, y: 80, w: 140, h: 56, color: 'white', text: '并发新增' } }],
  }, ctxUser)).ok, true);
  const base2 = { ...base, expectedRevision: 2, expectedCheckpointVersion: 2 };
  fails(await iso.call('board_checkpoint', { ...base2, requestId: 'cf-stale-s', completionToken: dDel.completionToken }, ctxA), 'seq != S');
  const dFresh = await env.readAllDelta(iso, { bindingId, itemId: 'work1' }, ctxA);
  const cf2 = await iso.call('board_checkpoint', { ...base2, requestId: 'cf-r06-2', completionToken: dFresh.completionToken }, ctxA);
  assert.equal(cf2.ok, true, JSON.stringify(cf2));
  const threads2 = cf2.pending.map(p => p.threadId);
  assert.ok(threads2.includes(c1.thread_id) && threads2.includes(c2.thread_id), 'deleted comment is not silently dropped');
});

// ===== claim（取代 transfer）=====

test('M11.4 claim: grant lifecycle (other session, used, revoked, enable-type grant, wrong binding), OWNER_CHANGED / REVISION_CHANGED, ALREADY_OWNER, idempotent replay', async t => {
  const env = createM114Env(t);
  const ctxA = env.m.ctxFor('sess-c-a');
  const ctxB = env.m.ctxFor('sess-c-b');
  const ctxC = env.m.ctxFor('sess-c-c');
  const ctxUser = env.m.ctxFor('sess-c-user');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso = env.spawn();
  const en = await env.enableWork(iso, { board, itemId: 'work-c', sessionId: 'sess-c-a' });
  const { bindingId } = en;
  const key = { bindingId, itemId: 'work-c' };
  const claimArgs = (requestId, expectedRevision = 1) => ({ action: 'claim', boardKey: board.boardKey, bindingId, itemId: 'work-c', expectedRevision, requestId });

  // 没有允许、别的会话的允许、启用型允许都不能 claim
  fails(await iso.call('board_checkpoint', claimArgs('cl-0'), ctxB), 'claim without grant', 'GRANT_REQUIRED');
  await env.grantClaim(iso, 'sess-c-c', key);
  fails(await iso.call('board_checkpoint', claimArgs('cl-1'), ctxB), 'claim with other session grant', 'GRANT_REQUIRED');
  fails(await iso.call('board_checkpoint', { ...claimArgs('cl-1b'), bindingId: 'b1-' + 'f'.repeat(24) }, ctxC), 'claim wrong binding', 'BINDING_MISMATCH');
  fails(await iso.call('board_checkpoint', claimArgs('cl-ext'), env.m.ctxFor('sess-c-c', { actor_id: 'ext-actor-01' })), 'external actor claim', 'IDENTITY_NOT_ALLOWED');
  fails(await iso.call('board_checkpoint', claimArgs('cl-ro'), env.m.ctxFor('sess-c-c', { workdir_is_read_only: true })), 'read-only claim', 'READ_ONLY_CONTEXT');
  fails(await env.page(iso, 'sess-c-a', 'grant', { ...key, expectedGeneration: 1, expectedRevision: 1 }), 'owner granting itself', 'ALREADY_OWNER');
  fails(await env.page(iso, 'sess-c-b', 'grant', { ...key, expectedGeneration: 2, expectedRevision: 1 }), 'grant stale generation', 'OWNER_CHANGED');
  fails(await env.page(iso, 'sess-c-b', 'grant', { ...key, expectedGeneration: 1, expectedRevision: 7 }), 'grant stale revision', 'REVISION_CHANGED');

  // 允许之后原负责人又确认了一次（revision 变了）：REVISION_CHANGED，不接手
  await env.grantClaim(iso, 'sess-c-b', key);
  const listB = await env.page(iso, 'sess-c-b', 'list');
  assert.equal(listB.items[0].state, 'granted');
  assert.ok(listB.items[0].grant.remainingSec > 0 && listB.items[0].grant.remainingSec <= 600);
  const d = await env.readAllDelta(iso, key, ctxA);
  const cfA = await iso.call('board_checkpoint', { action: 'confirm', boardKey: board.boardKey, ...key, generation: 1, expectedRevision: 1,
    expectedCheckpointVersion: 1, requestId: 'cf-c-1', completionToken: d.completionToken }, ctxA);
  assert.equal(cfA.ok, true, JSON.stringify(cfA));
  fails(await iso.call('board_checkpoint', claimArgs('cl-2', 2), ctxB), 'grant bound to old revision', 'REVISION_CHANGED');
  fails(await iso.call('board_checkpoint', claimArgs('cl-2b', 1), ctxB), 'claim with stale expectedRevision', 'REVISION_CHANGED');
  assert.equal((await status(iso, board, bindingId, 'work-c', ctxA)).ok, true, 'A still owner');

  // 撤销后不能用
  await env.grantClaim(iso, 'sess-c-b', key);
  assert.equal((await env.page(iso, 'sess-c-b', 'revoke', key)).ok, true);
  fails(await iso.call('board_checkpoint', claimArgs('cl-3', 2), ctxB), 'revoked grant', 'GRANT_REQUIRED');
  fails(await env.page(iso, 'sess-c-b', 'revoke', key), 'revoke again', 'NO_GRANT');

  // 过期后不能用
  await env.grantClaim(iso, 'sess-c-b', key);
  await env.m.dbExec(board.dbPath, "UPDATE resume_grant SET expires_at = ? WHERE action = 'claim'", [Date.now() - 1]);
  fails(await iso.call('board_checkpoint', claimArgs('cl-4', 2), ctxB), 'expired grant', 'GRANT_REQUIRED');
  assert.equal((await env.page(iso, 'sess-c-b', 'list')).items[0].lastGrantExpired, true);

  // 正常 claim：代次 +1，继承已确认位置；C 的未用允许同批作废；重放给原结果
  await env.grantClaim(iso, 'sess-c-c', key);
  await env.grantClaim(iso, 'sess-c-b', key);
  const cl = await iso.call('board_checkpoint', claimArgs('cl-ok', 2), ctxB);
  assert.equal(cl.ok, true, JSON.stringify(cl));
  assert.deepEqual([cl.generation, cl.revision, cl.confirmedSeq], [2, 3, cfA.confirmedSeq]);
  noLeak(cl, ['sess-c-a', 'sess-c-b', 'sess-c-c'], 'claim');
  const rep = await iso.call('board_checkpoint', claimArgs('cl-ok', 2), ctxB);
  assert.equal(rep.ok, true, `claim replay must not be GRANT_REQUIRED: ${JSON.stringify(rep)}`);
  assert.equal(rep.replayed, true);
  fails(await iso.call('board_checkpoint', claimArgs('cl-ok', 3), ctxB), 'claim same requestId mutated', 'IDEMPOTENCY_CONFLICT');
  fails(await iso.call('board_checkpoint', claimArgs('cl-ok2', 3), ctxB), 'claim when already owner', 'ALREADY_OWNER');
  fails(await env.page(iso, 'sess-c-b', 'revoke', key), 'revoke used grant', 'ALREADY_CLAIMED');
  fails(await iso.call('board_checkpoint', claimArgs('cl-c', 3), ctxC), 'other unused grant voided by claim', 'OWNER_CHANGED');
  const rows = await grantRows(env.m, board.dbPath);
  assert.equal(rows.filter(r => r.action === 'claim' && r.used_at === null && r.revoked_at === null && r.expires_at > Date.now()).length, 0,
    'claim voids every other live grant on the item');
  // 用过的允许不能再用：C 接手后 B 想再接手，必须重新点允许
  await env.claimWork(iso, { board, bindingId, itemId: 'work-c', sessionId: 'sess-c-c', requestId: 'cl-c2' });
  fails(await iso.call('board_checkpoint', claimArgs('cl-b-again', 4), ctxB), 'used grant cannot be reused', 'GRANT_REQUIRED');
  const listA = await env.page(iso, 'sess-c-a', 'list');
  assert.equal(listA.items[0].state, 'other');
  assert.equal(listA.items[0].generation, 3);
});

test('M11.4 R07: concurrent confirms and concurrent claims each have one winner; claimer inherits position and pending without claiming comments; old owner locked out everywhere', async t => {
  const env = createM114Env(t);
  const ctxA = env.m.ctxFor('sess-r07-a');
  const ctxB = env.m.ctxFor('sess-r07-b');
  const ctxC = env.m.ctxFor('sess-r07-c');
  const ctxUser = env.m.ctxFor('sess-r07-user');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso1 = env.spawn();
  const iso2 = env.spawn();
  const cRes = await env.deliveredComment(board, 'sess-r07-user', board.recordId, '交接前已投递要求');
  const en = await env.enableWork(iso1, { board, itemId: 'work7', sessionId: 'sess-r07-a' });
  const { bindingId } = en;

  const d1 = await env.readAllDelta(iso1, { bindingId, itemId: 'work7' }, ctxA);
  const d2 = await env.readAllDelta(iso2, { bindingId, itemId: 'work7' }, ctxA);
  const cf = id => ({ action: 'confirm', boardKey: board.boardKey, bindingId, itemId: 'work7', generation: 1, expectedRevision: 1,
    expectedCheckpointVersion: 1, requestId: id });
  const [x1, x2] = await Promise.all([
    iso1.call('board_checkpoint', { ...cf('cf-race-1'), completionToken: d1.completionToken }, ctxA),
    iso2.call('board_checkpoint', { ...cf('cf-race-2'), completionToken: d2.completionToken }, ctxA),
  ]);
  assert.equal([x1, x2].filter(r => r.ok).length, 1, JSON.stringify([x1, x2]));
  const won = x1.ok ? x1 : x2;

  // B、C 各在自己的页面点了允许，两个后台并发 claim：只一个成功，另一个 OWNER_CHANGED
  const gB = await env.grantClaim(iso1, 'sess-r07-b', { bindingId, itemId: 'work7' });
  await env.grantClaim(iso2, 'sess-r07-c', { bindingId, itemId: 'work7' });
  const seqBefore = await env.seqOf(ctxUser);
  const claim = id => ({ action: 'claim', boardKey: board.boardKey, bindingId, itemId: 'work7', expectedRevision: gB.item.revision, requestId: id });
  const [t1, t2] = await Promise.all([
    iso1.call('board_checkpoint', claim('cl-b'), ctxB),
    iso2.call('board_checkpoint', claim('cl-c'), ctxC),
  ]);
  assert.equal([t1, t2].filter(r => r.ok).length, 1, JSON.stringify([t1, t2]));
  fails(t1.ok ? t2 : t1, 'losing claim', 'OWNER_CHANGED');
  const wonTr = t1.ok ? t1 : t2;
  const newCtx = t1.ok ? ctxB : ctxC;
  assert.equal(wonTr.generation, 2);
  assert.equal(wonTr.revision, won.revision + 1);
  assert.equal(wonTr.confirmedSeq, won.confirmedSeq);
  assert.ok(wonTr.pending.some(p => p.threadId === cRes.thread_id), 'claimer inherits pending');
  assert.equal(await env.seqOf(ctxUser), seqBefore, 'claim must not write the board');
  const cDoc = (await env.humanRunner.call('board_read', { op: 'get', collection: 'comments', doc_id: cRes.thread_id }, ctxUser)).docs[0];
  assert.ok(!cDoc.data.actions || cDoc.data.actions.length === 0, 'claim must not claim comments');

  // 旧负责人 A：status、旧确认重放、旧代次操作、冒充新代次都拒
  fails(await status(iso1, board, bindingId, 'work7', ctxA), 'old owner status');
  fails(await iso1.call('board_checkpoint', { ...cf(x1.ok ? 'cf-race-1' : 'cf-race-2'), completionToken: d1.completionToken }, ctxA), 'old owner replay');
  const cur = await env.currentRecord(board, ctxUser);
  for (const generation of [1, 2]) {
    const opId = `op-old-${generation}`;
    fails(await iso1.call('board_checkpoint', { action: 'prepare', boardKey: board.boardKey, bindingId, itemId: 'work7', generation,
      expectedRevision: generation === 1 ? won.revision : wonTr.revision, operationId: opId, kind: 'progress',
      payload: env.progressPayload(board, cur, 'work7', opId) }, ctxA), `old owner prepare gen ${generation}`);
  }
  fails(await iso1.call('board_read', { op: 'operation', bindingId, itemId: 'work7' }, ctxA), 'old owner op read', 'NOT_OWNER');
  // 新负责人可登记并执行
  const opId = 'op-new-1';
  const payload = env.progressPayload(board, cur, 'work7', opId);
  const prep = await iso1.call('board_checkpoint', { action: 'prepare', boardKey: board.boardKey, bindingId, itemId: 'work7', generation: 2,
    expectedRevision: wonTr.revision, operationId: opId, kind: 'progress', payload }, newCtx);
  assert.equal(prep.ok, true, JSON.stringify(prep));
  const ex = await iso2.call('board_checkpoint', { action: 'execute', boardKey: board.boardKey, bindingId, itemId: 'work7', generation: 2,
    expectedRevision: wonTr.revision, operationId: opId, expectedOperationVersion: prep.operationVersion, payload }, newCtx);
  assert.equal(ex.ok, true, JSON.stringify(ex));
  assert.equal(ex.state, 'applied');
  assert.ok((await env.seqOf(ctxUser)) > seqBefore);
});

test('M11.4 guard rollback: claim committed right before the old owner\'s business batch aborts it; owner revision change right before claim batch aborts the claim', async t => {
  // (a) 旧负责人执行进度操作的业务批次提交前一刻，B 接手：整批回滚，板不变
  {
    const env = createM114Env(t);
    const ctxA = env.m.ctxFor('sess-gr-a');
    const ctxB = env.m.ctxFor('sess-gr-b');
    const ctxUser = env.m.ctxFor('sess-gr-user');
    const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
    const iso1 = env.spawn();
    const iso2 = env.spawn();
    const { bindingId } = await env.enableWork(iso1, { board, itemId: 'work-gr', sessionId: 'sess-gr-a' });
    const cur = await env.currentRecord(board, ctxUser);
    const payload = env.progressPayload(board, cur, 'work-gr', 'op-raced');
    const prep = await iso1.call('board_checkpoint', { action: 'prepare', boardKey: board.boardKey, bindingId, itemId: 'work-gr', generation: 1,
      expectedRevision: 1, operationId: 'op-raced', kind: 'progress', payload }, ctxA);
    assert.equal(prep.ok, true, JSON.stringify(prep));
    const gB = await env.grantClaim(iso2, 'sess-gr-b', { bindingId, itemId: 'work-gr' });
    let injected = null;
    env.onNextDbBatch(async () => {
      injected = await iso2.call('board_checkpoint', { action: 'claim', boardKey: board.boardKey, bindingId, itemId: 'work-gr',
        expectedRevision: gB.item.revision, requestId: 'cl-injected' }, ctxB);
      return false;
    });
    const ex = await iso1.call('board_checkpoint', { action: 'execute', boardKey: board.boardKey, bindingId, itemId: 'work-gr', generation: 1,
      expectedRevision: 1, operationId: 'op-raced', expectedOperationVersion: prep.operationVersion, payload }, ctxA);
    env.clearDbBatchHook();
    assert.equal(injected?.ok, true, JSON.stringify(injected));
    fails(ex, 'old owner execute after claim committed');
    assert.equal(await env.seqOf(ctxUser), cur.seq, 'aborted batch leaves board unchanged');
    assert.equal(await opCommits(env.m, board.dbPath, 'work-gr', 'op-raced'), 0);
    const stB = await status(iso2, board, bindingId, 'work-gr', ctxB);
    assert.equal(stB.generation, 2);
  }
  // (b) claim 批次提交前一刻原负责人确认（revision 变了）：claim 整批回滚，负责人不变，允许仍未用
  {
    const env = createM114Env(t);
    const ctxA = env.m.ctxFor('sess-gr2-a');
    const ctxB = env.m.ctxFor('sess-gr2-b');
    const board = await env.m.initManagedBoard(env.humanRunner, env.m.ctxFor('sess-gr2-user'));
    const iso1 = env.spawn();
    const iso2 = env.spawn();
    const { bindingId } = await env.enableWork(iso1, { board, itemId: 'work-gr2', sessionId: 'sess-gr2-a' });
    const d = await env.readAllDelta(iso1, { bindingId, itemId: 'work-gr2' }, ctxA);
    const gB = await env.grantClaim(iso2, 'sess-gr2-b', { bindingId, itemId: 'work-gr2' });
    let injected = null;
    env.onNextDbBatch(async () => {
      injected = await iso1.call('board_checkpoint', { action: 'confirm', boardKey: board.boardKey, bindingId, itemId: 'work-gr2', generation: 1,
        expectedRevision: 1, expectedCheckpointVersion: 1, requestId: 'cf-injected', completionToken: d.completionToken }, ctxA);
      return false;
    });
    const cl = await iso2.call('board_checkpoint', { action: 'claim', boardKey: board.boardKey, bindingId, itemId: 'work-gr2',
      expectedRevision: gB.item.revision, requestId: 'cl-late' }, ctxB);
    env.clearDbBatchHook();
    assert.equal(injected?.ok, true, JSON.stringify(injected));
    fails(cl, 'claim after owner progressed', 'REVISION_CHANGED');
    const stA = await status(iso1, board, bindingId, 'work-gr2', ctxA);
    assert.deepEqual([stA.ok, stA.generation], [true, 1]);
    const rows = await grantRows(env.m, board.dbPath);
    assert.equal(rows.filter(r => r.action === 'claim' && r.used_at !== null).length, 0, 'rolled-back claim leaves grant unused');
  }
});

// ===== 受管板上其他写入口 =====

test('M11.4 anti-bypass: on a managed board agent writes touching the progress record are refused, unrelated writes and human page writes keep working', async t => {
  const env = createM114Env(t);
  const ctxA = env.m.ctxFor('sess-ab-a');
  const ctxUser = env.m.ctxFor('sess-ab-user');
  // 进度区由 A 建（A 自己的批次），A 撤回它才会走到写入闸门
  const board = await env.m.initManagedBoard(env.humanRunner, ctxA);
  const iso = env.spawn();
  const cRes = await env.deliveredComment(board, 'sess-ab-user', board.recordId, '防绕过评论');
  const { bindingId } = await env.enableWork(iso, { board, itemId: 'work-ab', sessionId: 'sess-ab-a' });
  const cur = await env.currentRecord(board, ctxUser);
  const rejected = [
    ['board_progress', { ...env.progressPayload(board, cur, 'work-ab', 'ev-direct') }, 'OPERATION_REQUIRED'],
    ['board_progress', { ...env.progressPayload(board, cur, 'work-ab', 'ev-guard'), guard: { bindingId, itemId: 'work-ab', generation: 1, expectedRevision: 1 } }, 'OPERATION_REQUIRED'],
    ['board_write', { writes: [{ op: 'update', collection: 'elements', doc_id: board.recordId, if_version: cur.recordVersion, data: { text: '**当前记录**\n绕过' } }] }, 'MANAGED_WRITE_REJECTED'],
    ['board_write', { writes: [{ op: 'update', collection: 'elements', doc_id: board.targets.conclusionId, if_version: 1, data: { text: '绕过结论' } }] }, 'MANAGED_WRITE_REJECTED'],
    ['board_revert', { fromSeq: 1, toSeq: board.seq }, 'MANAGED_WRITE_REJECTED'],
    ['board_comment_action', { action: 'claim', thread_id: cRes.thread_id }, 'MANAGED_WRITE_REJECTED'],
  ];
  for (const [tool, args, code] of rejected) {
    const res = await iso.call(tool, args, ctxA);
    fails(res, `bypass ${tool}`, code);
    assert.ok(res.nextAction, 'rejection explains the upgrade path');
  }
  assert.equal(await env.seqOf(ctxUser), cur.seq, 'every refused write leaves the board untouched');
  // 不碰进度区的写照常
  const ok1 = await iso.call('board_write', { writes: [{ op: 'set', collection: 'elements', doc_id: 'e901', data: { type: 'shape', kind: 'rect', x: 2400, y: 60, w: 120, h: 48, color: 'white', text: '无关块' } }] }, ctxA);
  assert.equal(ok1.ok, true, JSON.stringify(ok1));
  const ok2 = await iso.call('board_comment_reply', { thread_id: cRes.thread_id, text: '收到' }, ctxA);
  assert.equal(ok2.ok, true, JSON.stringify(ok2));
  assert.equal((await iso.call('board_comment_action', { action: 'status', thread_id: cRes.thread_id }, ctxA)).ok, true);
  // 页面专用工具：agent 的会话号对不上就拒（真机由宿主拦截 agent）
  fails(await iso.call('board_page_commit', { expectedSession: 'sess-other', writes: [] }, ctxA), 'spoofed page call', 'TASK_CONTEXT_CHANGED');
  // 人在页面上改受管记录照常（之后的操作复核会标 review）
  const human = await env.humanRunner.call('board_page_commit', { expectedSession: 'sess-ab-user',
    writes: [{ op: 'update', collection: 'elements', doc_id: board.targets.conclusionId, if_version: 1, data: { text: '用户手改结论' } }] }, ctxUser);
  assert.equal(human.ok, true, JSON.stringify(human));
});

// ===== M11.2 重启、R09 故障回滚与容量 =====

test('M11.4 restart: receipts replay on a fresh backend; a window read before restart cannot be confirmed afterwards', async t => {
  const env = createM114Env(t);
  const ctxA = env.m.ctxFor('sess-rst-a');
  const ctxUser = env.m.ctxFor('sess-rst-user');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso1 = env.spawn();
  const { bindingId } = await env.enableWork(iso1, { board, itemId: 'work-rst', sessionId: 'sess-rst-a' });
  const d1 = await env.readAllDelta(iso1, { bindingId, itemId: 'work-rst' }, ctxA);
  const cfArgs = { action: 'confirm', boardKey: board.boardKey, bindingId, itemId: 'work-rst', generation: 1, expectedRevision: 1,
    expectedCheckpointVersion: 1, requestId: 'cf-rst-1', completionToken: d1.completionToken };
  const cf1 = await iso1.call('board_checkpoint', cfArgs, ctxA);
  assert.equal(cf1.ok, true);
  assert.equal((await env.humanRunner.call('board_page_commit', { expectedSession: 'sess-rst-user',
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e920', data: { type: 'shape', kind: 'rect', x: 1850, y: 100, w: 140, h: 52, color: 'white', text: '重启前改动' } }] }, ctxUser)).ok, true);
  const dBefore = await env.readAllDelta(iso1, { bindingId, itemId: 'work-rst' }, ctxA);
  const iso2 = env.spawn();
  const rep = await iso2.call('board_checkpoint', cfArgs, ctxA);
  assert.equal(rep.replayed, true);
  assert.equal(rep.confirmedSeq, cf1.confirmedSeq);
  const next = { ...cfArgs, expectedRevision: 2, expectedCheckpointVersion: 2 };
  fails(await iso2.call('board_checkpoint', { ...next, requestId: 'cf-rst-stale', completionToken: dBefore.completionToken }, ctxA), 'pre-restart token', 'TOKEN_INVALID');
  const dAfter = await env.readAllDelta(iso2, { bindingId, itemId: 'work-rst' }, ctxA);
  const cf2 = await iso2.call('board_checkpoint', { ...next, requestId: 'cf-rst-2', completionToken: dAfter.completionToken }, ctxA);
  assert.equal(cf2.ok, true, JSON.stringify(cf2));
});

test('M11.4 R09: enable/confirm batch faults roll back completely (grant stays usable), missing table refuses writes but keeps the board readable, receipts capacity rejects without eviction', async t => {
  {
    const env = createM114Env(t);
    const ctxA = env.m.ctxFor('sess-r09-a');
    const ctxUser = env.m.ctxFor('sess-r09-user');
    const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
    const iso = env.spawn();
    await env.grantEnable(iso, board, 'sess-r09-a');
    const seq0 = await env.seqOf(ctxUser);
    const enArgs = { action: 'enable', boardKey: board.boardKey, itemId: 'work9', recordId: board.recordId, expectedSeq: seq0, requestId: 'en-r09' };
    env.m.raw.failNextBatch();
    fails(await iso.call('board_checkpoint', enArgs, ctxA), 'enable batch fault');
    assert.equal(await env.seqOf(ctxUser), seq0);
    for (const tbl of (await env.m.listTables(board.dbPath)).filter(n => n.startsWith('resume_') && n !== 'resume_grant')) {
      const { rows } = await env.m.dbExec(board.dbPath, `SELECT COUNT(*) AS n FROM ${tbl}`);
      assert.equal(Number(rows[0].n), 0, `no half-written rows in ${tbl}`);
    }
    assert.ok((await grantRows(env.m, board.dbPath)).every(r => r.used_at === null), 'grant is not consumed by a rolled-back enable');
    const en = await iso.call('board_checkpoint', enArgs, ctxA);
    assert.equal(en.ok, true, JSON.stringify(en));
    const { bindingId } = en;
    const d1 = await env.readAllDelta(iso, { bindingId, itemId: 'work9' }, ctxA);
    const cfArgs = { action: 'confirm', boardKey: board.boardKey, bindingId, itemId: 'work9', generation: 1, expectedRevision: 1,
      expectedCheckpointVersion: 1, requestId: 'cf-r09', completionToken: d1.completionToken };
    env.m.raw.failNextBatch();
    fails(await iso.call('board_checkpoint', cfArgs, ctxA), 'confirm batch fault');
    const st = await status(iso, board, bindingId, 'work9', ctxA);
    assert.deepEqual([st.confirmedSeq, st.revision], [0, 1]);
    await env.m.dbExec(board.dbPath, 'DROP TABLE resume_pending_v4');
    fails(await iso.call('board_checkpoint', { ...cfArgs, requestId: 'cf-r09-dropped' }, ctxA), 'missing table', 'STORAGE_UNAVAILABLE');
    fails(await iso.call('board_progress', env.progressPayload(board, await env.currentRecord(board, ctxUser), 'work9', 'ev-broken'), ctxA),
      'progress write on broken storage', 'STORAGE_UNAVAILABLE');
    assert.equal((await env.humanRunner.call('board_read', { op: 'outline' }, ctxUser)).ok, true);
    assert.equal((await env.humanRunner.call('board_read', { op: 'handoff' }, ctxUser)).ok, true);
    assert.equal((await env.page(iso, 'sess-r09-a', 'list')).ok, true, 'page list stays readable');
  }
  // 容量：maxReceipts=3，同代负责人第 4 次新写拒绝，前面的仍可重放
  {
    const env = createM114Env(t, { maxReceipts: 3 });
    const ctxA = env.m.ctxFor('sess-cap1-a');
    const ctxUser = env.m.ctxFor('sess-cap1-user');
    const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
    const iso = env.spawn();
    const en = await env.enableWork(iso, { board, itemId: 'work-cap1', sessionId: 'sess-cap1-a', requestId: 'cap1-1' });
    const enArgs = { action: 'enable', boardKey: board.boardKey, itemId: 'work-cap1', recordId: board.recordId, expectedSeq: board.seq, requestId: 'cap1-1' };
    const { bindingId } = en;
    const confirmAt = async (rev, requestId) => {
      const d = await env.readAllDelta(iso, { bindingId, itemId: 'work-cap1' }, ctxA);
      return iso.call('board_checkpoint', { action: 'confirm', boardKey: board.boardKey, bindingId, itemId: 'work-cap1', generation: 1,
        expectedRevision: rev, expectedCheckpointVersion: rev, requestId, completionToken: d.completionToken }, ctxA);
    };
    const touch = id => env.humanRunner.call('board_page_commit', { expectedSession: 'sess-cap1-user',
      writes: [{ op: 'set', collection: 'elements', doc_id: id, data: { type: 'shape', kind: 'rect', x: 1850, y: 100, w: 120, h: 48, color: 'white', text: id } }] }, ctxUser);
    assert.equal((await confirmAt(1, 'cap1-2')).ok, true);
    await touch('e940');
    assert.equal((await confirmAt(2, 'cap1-3')).ok, true);
    await touch('e941');
    fails(await confirmAt(3, 'cap1-4'), '4th receipt', 'CAPACITY_FULL');
    const rep1 = await iso.call('board_checkpoint', enArgs, ctxA);
    assert.equal(rep1.replayed, true, JSON.stringify(rep1));
    fails(await iso.call('board_checkpoint', { ...enArgs, itemId: 'mutated' }, ctxA), 'mutated replay');
  }
  // 容量：claim 填满后新负责人的新写拒绝；前负责人拿不回任何回执
  {
    const env = createM114Env(t, { maxReceipts: 3 });
    const ctxA = env.m.ctxFor('sess-cap2-a');
    const ctxB = env.m.ctxFor('sess-cap2-b');
    const ctxUser = env.m.ctxFor('sess-cap2-user');
    const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
    const iso = env.spawn();
    const en = await env.enableWork(iso, { board, itemId: 'work-cap2', sessionId: 'sess-cap2-a', requestId: 'cap2-1' });
    const { bindingId } = en;
    const d1 = await env.readAllDelta(iso, { bindingId, itemId: 'work-cap2' }, ctxA);
    assert.equal((await iso.call('board_checkpoint', { action: 'confirm', boardKey: board.boardKey, bindingId, itemId: 'work-cap2', generation: 1,
      expectedRevision: 1, expectedCheckpointVersion: 1, requestId: 'cap2-2', completionToken: d1.completionToken }, ctxA)).ok, true);
    const cl = await env.claimWork(iso, { board, bindingId, itemId: 'work-cap2', sessionId: 'sess-cap2-b', requestId: 'cap2-3' });
    assert.equal(cl.ok, true, JSON.stringify(cl));
    await env.humanRunner.call('board_page_commit', { expectedSession: 'sess-cap2-user',
      writes: [{ op: 'set', collection: 'elements', doc_id: 'e945', data: { type: 'shape', kind: 'rect', x: 1850, y: 220, w: 120, h: 48, color: 'white', text: '转交后' } }] }, ctxUser);
    const d2 = await env.readAllDelta(iso, { bindingId, itemId: 'work-cap2' }, ctxB);
    fails(await iso.call('board_checkpoint', { action: 'confirm', boardKey: board.boardKey, bindingId, itemId: 'work-cap2', generation: 2,
      expectedRevision: cl.revision, expectedCheckpointVersion: cl.checkpointVersion, requestId: 'cap2-4', completionToken: d2.completionToken }, ctxB),
    'new owner over capacity', 'CAPACITY_FULL');
    fails(await iso.call('board_checkpoint', { action: 'enable', boardKey: board.boardKey, itemId: 'work-cap2', recordId: board.recordId,
      expectedSeq: board.seq, requestId: 'cap2-1' }, ctxA), 'former owner replays enable');
    fails(await status(iso, board, bindingId, 'work-cap2', ctxA), 'former owner status');
    const { rows } = await env.m.dbExec(board.dbPath, 'SELECT COUNT(*) AS n FROM resume_receipt_v4');
    assert.equal(Number(rows[0].n), 3, 'no receipt evicted');
    assert.equal((await env.humanRunner.call('board_read', { op: 'handoff' }, ctxUser)).ok, true);
  }
});

test('M11.4 grant capacity: live grants full rejects new grants without evicting unused ones; revoking frees a slot', async t => {
  const env = createM114Env(t, { maxGrants: 2 });
  const board = await env.m.initManagedBoard(env.humanRunner, env.m.ctxFor('sess-gc-user'));
  const iso = env.spawn();
  await env.grantEnable(iso, board, 'sess-gc-1');
  await env.grantEnable(iso, board, 'sess-gc-2');
  const seq = await env.seqOf(env.m.ctxFor('sess-gc-user'));
  fails(await env.page(iso, 'sess-gc-3', 'grant', { recordId: board.recordId, expectedSeq: seq }), 'third grant', 'CAPACITY_FULL');
  const live = (await grantRows(env.m, board.dbPath)).filter(r => r.used_at === null && r.revoked_at === null);
  assert.equal(live.length, 2, 'unused grants are not evicted');
  assert.equal((await env.page(iso, 'sess-gc-1', 'revoke', { recordId: board.recordId })).ok, true);
  assert.equal((await env.page(iso, 'sess-gc-3', 'grant', { recordId: board.recordId, expectedSeq: seq })).ok, true);
  // 原有未用允许仍能用
  const en = await iso.call('board_checkpoint', { action: 'enable', boardKey: board.boardKey, itemId: 'work-gc', recordId: board.recordId,
    expectedSeq: seq, requestId: 'en-gc' }, env.m.ctxFor('sess-gc-2'));
  assert.equal(en.ok, true, JSON.stringify(en));
});

// ===== M11.3 操作恢复搬移 =====

test('M11.4 R10: interrupt points with exactly-once commit, restart and dropped response; external ops stay unknown', async t => {
  const env = createM114Env(t);
  const ctxA = env.m.ctxFor('sess-r10-secret-a');
  const ctxUser = env.m.ctxFor('sess-r10-secret-user');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso1 = env.spawn();
  const { bindingId } = await env.enableWork(iso1, { board, itemId: 'work10', sessionId: 'sess-r10-secret-a' });
  assert.ok((await env.m.listTables(board.dbPath)).includes('resume_operation_v4'), 'enable creates the operation table (recovery always on)');
  const common = { boardKey: board.boardKey, bindingId, itemId: 'work10', generation: 1, expectedRevision: 1 };
  let cur = await env.currentRecord(board, ctxUser);

  fails(await iso1.call('board_checkpoint', { action: 'execute', ...common, operationId: 'op-unreg', expectedOperationVersion: 1,
    payload: env.progressPayload(board, cur, 'work10', 'op-unreg') }, ctxA), 'execute before prepare', 'OPERATION_NOT_FOUND');

  const p1 = env.progressPayload(board, cur, 'work10', 'op-r10-1', { title: '中断点二', nextStep: '重启后执行一次' });
  const prep1 = await iso1.call('board_checkpoint', { action: 'prepare', ...common, operationId: 'op-r10-1', kind: 'progress', payload: p1 }, ctxA);
  assert.deepEqual([prep1.ok, prep1.state, prep1.operationVersion, prep1.safeNext], [true, 'prepared', 1, 'execute']);
  assert.equal(await env.seqOf(ctxUser), cur.seq);
  assert.equal((await status(iso1, board, bindingId, 'work10', ctxA)).revision, 1);

  const iso2 = env.spawn();
  const read1 = await iso2.call('board_read', { op: 'operation', bindingId, itemId: 'work10', operationId: 'op-r10-1' }, ctxA);
  assert.equal(read1.state, 'prepared');
  noLeak(read1, ['sess-r10-secret-a', 'sess-r10-secret-user'], 'op read');
  const ex1 = await iso2.call('board_checkpoint', { action: 'execute', ...common, operationId: 'op-r10-1', expectedOperationVersion: 1, payload: p1 }, ctxA);
  assert.equal(ex1.ok, true, JSON.stringify(ex1));
  assert.equal(ex1.state, 'applied');
  assert.equal(ex1.check.status, 'intact');
  assert.equal(await opCommits(env.m, board.dbPath, 'work10', 'op-r10-1'), 1);

  cur = await env.currentRecord(board, ctxUser);
  const p2 = env.progressPayload(board, cur, 'work10', 'op-r10-2', { title: '中断点三' });
  const prep2 = await iso2.call('board_checkpoint', { action: 'prepare', ...common, operationId: 'op-r10-2', kind: 'progress', payload: p2 }, ctxA);
  const ex2 = await iso2.call('board_checkpoint', { action: 'execute', ...common, operationId: 'op-r10-2', expectedOperationVersion: prep2.operationVersion, payload: p2 }, ctxA);
  assert.equal(ex2.ok, true, JSON.stringify([prep2, ex2]));
  const seqAfter2 = await env.seqOf(ctxUser);
  const iso3 = env.spawn();
  const read2 = await iso3.call('board_read', { op: 'operation', bindingId, itemId: 'work10', operationId: 'op-r10-2' }, ctxA);
  assert.equal(read2.state, 'applied');
  assert.equal(await batchMaxSeq(env.m, board.dbPath, read2.appliedSeq), seqAfter2);
  const rec2 = await iso3.call('board_checkpoint', { action: 'reconcile', ...common, operationId: 'op-r10-2', expectedOperationVersion: read2.operationVersion }, ctxA);
  assert.equal(rec2.state, 'applied');
  await iso3.call('board_checkpoint', { action: 'execute', ...common, operationId: 'op-r10-2', expectedOperationVersion: prep2.operationVersion, payload: p2 }, ctxA);
  assert.equal(await env.seqOf(ctxUser), seqAfter2, 'retry never commits twice');
  assert.equal(await opCommits(env.m, board.dbPath, 'work10', 'op-r10-2'), 1);

  const iso4 = env.spawn();
  const d4 = await env.readAllDelta(iso4, { bindingId, itemId: 'work10' }, ctxA);
  const cf4 = await iso4.call('board_checkpoint', { action: 'confirm', ...common, expectedCheckpointVersion: 1, requestId: 'cf-r10', completionToken: d4.completionToken }, ctxA);
  assert.equal(cf4.confirmedSeq, seqAfter2);

  const ext = { targetRef: 'ext-svc-1', payloadDigest: sha256Hex('external-body') };
  const c2 = { ...common, expectedRevision: cf4.revision };
  const prepExt = await iso4.call('board_checkpoint', { action: 'prepare', ...c2, operationId: 'op-ext-1', kind: 'external', payload: ext }, ctxA);
  assert.equal(prepExt.state, 'prepared');
  fails(await iso4.call('board_checkpoint', { action: 'execute', ...c2, operationId: 'op-ext-1', expectedOperationVersion: 1, payload: ext }, ctxA), 'external execute', 'EXTERNAL_EXECUTION_FORBIDDEN');
  const recExt = await iso4.call('board_checkpoint', { action: 'reconcile', ...c2, operationId: 'op-ext-1', expectedOperationVersion: 1 }, ctxA);
  assert.equal(recExt.state, 'unknown');
  fails(await iso4.call('board_checkpoint', { action: 'reconcile', ...c2, operationId: 'op-ext-1', expectedOperationVersion: recExt.operationVersion, state: 'applied' }, ctxA), 'self-reported success');
  fails(await iso4.call('board_checkpoint', { action: 'prepare', ...c2, operationId: 'op-ext-2', kind: 'external', payload: ext }, ctxA), 're-ID external', 'DUPLICATE_ACTION');
  const dump = JSON.stringify((await env.m.dbExec(board.dbPath, 'SELECT * FROM resume_operation_v4')).rows);
  assert.ok(!dump.includes('重启后执行一次') && !dump.includes('sess-r10-secret-a'), 'operation table stores no raw text or session id');
  // handoff 带 resume：现任负责人附操作入口
  const ho = await iso4.call('board_read', { op: 'handoff', resume: { itemId: 'work10', bindingId } }, ctxA);
  assert.equal(ho.recovery.operations, 3);
  assert.equal(ho.recovery.read.op, 'operation');
  // 0.13.0：recovery 已给待办和操作，概况不再说「没提供」
  assert.equal(ho.resume.notProvided, undefined);
  assert.match(ho.resume.notice, /recovery/);
  noLeak(ho, ['sess-r10-secret-a', 'sess-r10-secret-user'], 'handoff');
});

test('M11.4 R11: same-ID mutation and re-ID duplicates refused across claim; prepared ops survive claim without auto-execution; revert marks review; passed/failed report unchecked facts', async t => {
  const env = createM114Env(t);
  const ctxA = env.m.ctxFor('sess-r11-a');
  const ctxB = env.m.ctxFor('sess-r11-b');
  const ctxUser = env.m.ctxFor('sess-r11-user');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso = env.spawn();
  const { bindingId } = await env.enableWork(iso, { board, itemId: 'work11', sessionId: 'sess-r11-a' });
  const common = { boardKey: board.boardKey, bindingId, itemId: 'work11', generation: 1, expectedRevision: 1 };
  const cur1 = await env.currentRecord(board, ctxUser);
  const pay1 = env.progressPayload(board, cur1, 'work11', 'op-r11-1', { title: '防重核验' });
  const prep1 = await iso.call('board_checkpoint', { action: 'prepare', ...common, operationId: 'op-r11-1', kind: 'progress', payload: pay1 }, ctxA);
  assert.equal(prep1.ok, true);
  fails(await iso.call('board_checkpoint', { action: 'prepare', ...common, operationId: 'op-r11-1', kind: 'progress',
    payload: { ...pay1, event: { ...pay1.event, nextStep: '篡改' } } }, ctxA), 'same-ID mutation', 'IDEMPOTENCY_CONFLICT');
  fails(await iso.call('board_checkpoint', { action: 'prepare', ...common, operationId: 'op-r11-dup', kind: 'progress',
    payload: { ...pay1, event: { ...pay1.event, requestId: 'op-r11-dup', checkedAt: '2026-12-13T10:05:00.000Z' } } }, ctxA), 're-ID', 'DUPLICATE_ACTION');
  const ex1 = await iso.call('board_checkpoint', { action: 'execute', ...common, operationId: 'op-r11-1', expectedOperationVersion: 1, payload: pay1 }, ctxA);
  assert.equal(ex1.state, 'applied');

  const cur2 = await env.currentRecord(board, ctxUser);
  const payTr = env.progressPayload(board, cur2, 'work11', 'op-r11-tr', { kind: 'blocked', title: '跨代留存' });
  const prepTr = await iso.call('board_checkpoint', { action: 'prepare', ...common, operationId: 'op-r11-tr', kind: 'progress', payload: payTr }, ctxA);
  assert.equal(prepTr.state, 'prepared');

  const cl = await env.claimWork(iso, { board, bindingId, itemId: 'work11', sessionId: 'sess-r11-b' });
  assert.equal(cl.ok, true, JSON.stringify(cl));
  fails(await iso.call('board_checkpoint', { action: 'execute', ...common, operationId: 'op-r11-tr', expectedOperationVersion: 1, payload: payTr }, ctxA), 'old owner execute');
  fails(await iso.call('board_read', { op: 'operation', bindingId, itemId: 'work11', operationId: 'op-r11-tr' }, ctxA), 'old owner read', 'NOT_OWNER');
  const common2 = { ...common, generation: 2, expectedRevision: cl.revision };
  const bRead = await iso.call('board_read', { op: 'operation', bindingId, itemId: 'work11', operationId: 'op-r11-tr' }, ctxB);
  assert.equal(bRead.state, 'prepared');
  assert.equal(bRead.safeNext, 'reconcile', 'prepared by previous owner: reconcile, not execute');
  assert.equal(await env.seqOf(ctxUser), cur2.seq);
  fails(await iso.call('board_checkpoint', { action: 'execute', ...common2, operationId: 'op-r11-tr', expectedOperationVersion: 1, payload: payTr }, ctxB),
    'new owner executing previous generation op', 'OPERATION_STALE_GENERATION');
  fails(await iso.call('board_checkpoint', { action: 'prepare', ...common2, operationId: 'op-r11-b-dup', kind: 'progress',
    payload: { ...pay1, expectedSeq: cur2.seq, event: { ...pay1.event, requestId: 'op-r11-b-dup', checkedAt: '2026-12-13T10:15:00.000Z' } } }, ctxB),
  'cross-claim re-ID', 'DUPLICATE_ACTION');

  const toSeq = await batchMaxSeq(env.m, board.dbPath, ex1.appliedSeq);
  assert.equal((await env.humanRunner.call('board_page_revert', { expectedSession: 'sess-r11-user', fromSeq: ex1.appliedSeq, toSeq }, ctxUser)).ok, true);
  const seqRev = await env.seqOf(ctxUser);
  const rec = await iso.call('board_checkpoint', { action: 'reconcile', ...common2, operationId: 'op-r11-1', expectedOperationVersion: ex1.operationVersion }, ctxB);
  assert.equal(rec.state, 'review');
  assert.equal(await env.seqOf(ctxUser), seqRev, 'reconcile does not rewrite');

  // M9：生产没有可信事实源 → passed 不拦也不假装通过，回执标 unchecked
  const cur3 = await env.currentRecord(board, ctxUser);
  const payPass = env.progressPayload(board, cur3, 'work11', 'op-pass', { kind: 'passed', title: '核验放行', version: '0.10.0', scope: '导出回归' });
  const prepPass = await iso.call('board_checkpoint', { action: 'prepare', ...common2, operationId: 'op-pass', kind: 'progress', payload: payPass }, ctxB);
  assert.equal(prepPass.ok, true, JSON.stringify(prepPass));
  assert.deepEqual(prepPass.check, { status: 'unchecked', reason: 'NO_TRUSTED_FACTS' });
  assert.equal(prepPass.safeNext, 'execute');
  const exPass = await iso.call('board_checkpoint', { action: 'execute', ...common2, operationId: 'op-pass', expectedOperationVersion: 1, payload: payPass }, ctxB);
  assert.equal(exPass.state, 'applied', JSON.stringify(exPass));
  assert.deepEqual(exPass.factCheck, { status: 'unchecked', reason: 'NO_TRUSTED_FACTS' });
  assert.ok(!/verified|intact/.test(JSON.stringify(exPass.factCheck)));
});

test('M11.4 R12: snapshot fails twice then sync recovers with a single business write; handwritten board.md kept', async t => {
  const env = createM114Env(t);
  const ctxA = env.m.ctxFor('sess-r12-a');
  const ctxUser = env.m.ctxFor('sess-r12-user');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso = env.spawn();
  const { bindingId } = await env.enableWork(iso, { board, itemId: 'work12', sessionId: 'sess-r12-a' });
  const common = { boardKey: board.boardKey, bindingId, itemId: 'work12', generation: 1, expectedRevision: 1 };
  const payload = env.progressPayload(board, await env.currentRecord(board, ctxUser), 'work12', 'op-r12');
  await iso.call('board_checkpoint', { action: 'prepare', ...common, operationId: 'op-r12', kind: 'progress', payload }, ctxA);
  env.setFailMdWrites(true);
  const ex = await iso.call('board_checkpoint', { action: 'execute', ...common, operationId: 'op-r12', expectedOperationVersion: 1, payload }, ctxA);
  assert.deepEqual([ex.ok, ex.state, ex.syncState, ex.safeNext], [true, 'applied', 'pending', 'sync'], JSON.stringify(ex));
  const seqAfter = await env.seqOf(ctxUser);
  let ver = ex.operationVersion;
  for (let i = 0; i < 2; i += 1) {
    const s = await iso.call('board_checkpoint', { action: 'sync', ...common, operationId: 'op-r12', expectedOperationVersion: ver }, ctxA);
    fails(s, `sync fail ${i}`);
    assert.equal(await env.seqOf(ctxUser), seqAfter);
  }
  env.setFailMdWrites(false);
  const ok = await iso.call('board_checkpoint', { action: 'sync', ...common, operationId: 'op-r12', expectedOperationVersion: ver }, ctxA);
  assert.equal(ok.syncState, 'synced', JSON.stringify(ok));
  assert.equal(await env.seqOf(ctxUser), seqAfter);
  assert.equal(await opCommits(env.m, board.dbPath, 'work12', 'op-r12'), 1);
  assert.match(env.readMd(), new RegExp(`seq=${seqAfter}`));
});

test('M11.4 R13: comment operations count locally without touching comments or blocks; edits, resends, target changes and resolves handled', async t => {
  const env = createM114Env(t);
  const ctxA = env.m.ctxFor('sess-r13-a');
  const ctxUser = env.m.ctxFor('sess-r13-user');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  assert.equal((await env.humanRunner.call('board_page_commit', { expectedSession: 'sess-r13-user',
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e500', data: { type: 'shape', kind: 'rect', x: 1850, y: 80, w: 180, h: 64, color: 'white', text: '用户目标块' } }] }, ctxUser)).ok, true);
  const c1 = await env.deliveredComment(board, 'sess-r13-user', 'e500', '请复核此块文案');
  const iso = env.spawn();
  const { bindingId } = await env.enableWork(iso, { board, itemId: 'work13', sessionId: 'sess-r13-a' });
  const common = { boardKey: board.boardKey, bindingId, itemId: 'work13', generation: 1, expectedRevision: 1 };
  const getC = async () => (await env.humanRunner.call('board_read', { op: 'get', collection: 'comments', doc_id: c1.thread_id }, ctxUser)).docs[0];
  const doc1 = await getC();
  const cp1 = { threadId: c1.thread_id, messageId: c1.thread_id, msgRev: computeMsgRev(c1.thread_id, doc1.data), targetId: 'e500', targetVersion: 1 };
  const seq0 = await env.seqOf(ctxUser);
  const prep = await iso.call('board_checkpoint', { action: 'prepare', ...common, operationId: 'op-c-1', kind: 'comment', payload: cp1 }, ctxA);
  assert.equal(prep.ok, true, JSON.stringify(prep));
  const ex = await iso.call('board_checkpoint', { action: 'execute', ...common, operationId: 'op-c-1', expectedOperationVersion: 1, payload: cp1 }, ctxA);
  assert.equal(ex.state, 'applied');
  assert.equal(await env.seqOf(ctxUser), seq0);
  assert.equal((await getC()).version, doc1.version);
  fails(await iso.call('board_checkpoint', { action: 'prepare', ...common, operationId: 'op-c-dup', kind: 'comment', payload: cp1 }, ctxA), 'dup comment', 'DUPLICATE_ACTION');
  assert.equal((await env.humanRunner.call('board_page_comment', { expectedSession: 'sess-r13-user', action: 'edit', thread_id: c1.thread_id,
    expect: '请复核此块文案', text: '修改后尚未重发' }, ctxUser)).ok, true);
  const recE = await iso.call('board_checkpoint', { action: 'reconcile', ...common, operationId: 'op-c-1', expectedOperationVersion: ex.operationVersion }, ctxA);
  assert.equal(recE.state, 'review');
  assert.equal((await env.humanRunner.call('board_page_comment', { expectedSession: 'sess-r13-user', action: 'sent', thread_id: c1.thread_id,
    expect: '修改后尚未重发', sentAt: Date.now() }, ctxUser)).ok, true);
  const cp2 = { ...cp1, msgRev: computeMsgRev(c1.thread_id, (await getC()).data) };
  const prep2 = await iso.call('board_checkpoint', { action: 'prepare', ...common, operationId: 'op-c-2', kind: 'comment', payload: cp2 }, ctxA);
  const ex2 = await iso.call('board_checkpoint', { action: 'execute', ...common, operationId: 'op-c-2', expectedOperationVersion: prep2.operationVersion, payload: cp2 }, ctxA);
  assert.equal(ex2.state, 'applied');
  assert.equal((await env.humanRunner.call('board_page_commit', { expectedSession: 'sess-r13-user',
    writes: [{ op: 'update', collection: 'elements', doc_id: 'e500', if_version: 1, data: { text: '用户改了目标块' } }] }, ctxUser)).ok, true);
  const recT = await iso.call('board_checkpoint', { action: 'reconcile', ...common, operationId: 'op-c-2', expectedOperationVersion: ex2.operationVersion }, ctxA);
  assert.equal(recT.state, 'review');
  assert.equal((await env.humanRunner.call('board_page_comment', { expectedSession: 'sess-r13-user', action: 'resolve', thread_id: c1.thread_id }, ctxUser)).ok, true);
  fails(await iso.call('board_checkpoint', { action: 'prepare', ...common, operationId: 'op-c-res', kind: 'comment', payload: { ...cp2, targetVersion: 2 } }, ctxA),
    'resolved comment');
});

test('M11.4 R14: op=operation pages within budget without dupes, non-owner refused, operation capacity rejects without eviction', async t => {
  const env = createM114Env(t, { maxOperations: 30 });
  const ctxA = env.m.ctxFor('sess-r14-a');
  const ctxB = env.m.ctxFor('sess-r14-b');
  const ctxUser = env.m.ctxFor('sess-r14-user');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  for (let i = 1; i <= 12; i += 1) await env.deliveredComment(board, 'sess-r14-user', board.recordId, `第${i}条交付要求：核对大板边界与摘要预算`);
  const iso = env.spawn();
  const { bindingId } = await env.enableWork(iso, { board, itemId: 'work14', sessionId: 'sess-r14-a' });
  const d = await env.readAllDelta(iso, { bindingId, itemId: 'work14' }, ctxA);
  const cf = await iso.call('board_checkpoint', { action: 'confirm', boardKey: board.boardKey, bindingId, itemId: 'work14', generation: 1, expectedRevision: 1,
    expectedCheckpointVersion: 1, requestId: 'cf-r14', completionToken: d.completionToken }, ctxA);
  assert.equal(cf.pending.length, 12);
  const common = { boardKey: board.boardKey, bindingId, itemId: 'work14', generation: 1, expectedRevision: cf.revision };
  for (let i = 1; i <= 30; i += 1) {
    const r = await iso.call('board_checkpoint', { action: 'prepare', ...common, operationId: `op-${String(i).padStart(2, '0')}`, kind: 'external',
      payload: { targetRef: `ext-${i}`, payloadDigest: sha256Hex(`b-${i}`) } }, ctxA);
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  fails(await iso.call('board_checkpoint', { action: 'prepare', ...common, operationId: 'op-31', kind: 'external',
    payload: { targetRef: 'ext-31', payloadDigest: sha256Hex('b-31') } }, ctxA), 'operation capacity', 'CAPACITY_FULL');
  fails(await iso.call('board_read', { op: 'operation', bindingId, itemId: 'work14' }, ctxB), 'non-owner list', 'NOT_OWNER');
  const seen = new Set();
  const seenP = new Set();
  let cursor;
  let pages = 0;
  for (;;) {
    pages += 1;
    const page = await iso.call('board_read', { op: 'operation', bindingId, itemId: 'work14', maxBytes: 4096, ...(cursor ? { cursor } : {}) }, ctxA);
    assert.equal(page.ok, true, JSON.stringify(page));
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 4096);
    assert.deepEqual([page.totalOperations, page.totalPending], [30, 12]);
    for (const op of page.operations) { assert.ok(!seen.has(op.operationId)); seen.add(op.operationId); }
    for (const p of page.pending) { const k = `${p.threadId}:${p.msgRev}`; assert.ok(!seenP.has(k)); seenP.add(k); }
    assert.equal(seen.size + page.omitted.operations, 30);
    noLeak(page, ['sess-r14-a', 'sess-r14-b', 'sess-r14-user'], 'op page');
    if (!page.hasMore) break;
    cursor = page.nextCursor;
    assert.ok(pages < 20);
  }
  assert.ok(pages >= 2);
  assert.deepEqual([seen.size, seenP.size], [30, 12]);
  fails(await iso.call('board_read', { op: 'operation', bindingId, itemId: 'work14', cursor: 'oc1.00ff' }, ctxA), 'bad cursor', 'CURSOR_INVALID');
  const ho = await iso.call('board_read', { op: 'handoff', maxBytes: 4096, resume: { itemId: 'work14', bindingId } }, ctxA);
  assert.ok(Buffer.byteLength(JSON.stringify(ho)) <= 4096);
});

// ===== 旧板不变 =====

test('M11.4 legacy boards: page list creates nothing, legacy writes and reads are unchanged, op=operation keeps the old answer', async t => {
  const env = createM114Env(t);
  const ctx = env.m.ctxFor('sess-legacy');
  const iso = env.spawn();
  // 还没有库：list 不建库
  const empty = await env.page(iso, 'sess-legacy', 'list');
  assert.deepEqual([empty.ok, empty.items], [true, []]);
  assert.equal(env.m.telemetry.dbOpenCalls.filter(call => !JSON.stringify(call).includes('task-boards.sqlite')).length, 0, 'list on absent board does not open/create a DB');
  const board = await env.m.initManagedBoard(env.humanRunner, ctx);
  env.m.resetTelemetry();
  const list = await env.page(iso, 'sess-legacy', 'list');
  assert.equal(list.items[0].state, 'unmanaged');
  assert.deepEqual(env.m.telemetry.dbWriteSqls, [], 'list is read-only');
  assert.ok(!(await env.m.listTables(board.dbPath)).some(name => name.startsWith('resume_')));
  // board_read op=operation、handoff 带 resume 在旧板上与改前相同（与一个独立的原后端逐字节比较不了，就比对稳定字段）
  const op = await iso.call('board_read', { op: 'operation', bindingId: 'b1-' + '0'.repeat(24), itemId: 'x' }, ctx);
  assert.equal(op.ok, false);
  assert.equal(op.errorCode, 'INVALID_READ', 'legacy board keeps the pre-0.11 answer');
  const upd = await iso.call('board_progress', { boardKey: board.boardKey, expectedSeq: board.seq, project: '续做测试', goal: '验证跨会话可靠补读',
    specVersion: 'r4.0', stage: '总验收', conclusion: '旧板照常更新', nextStep: '保持兼容', owner: '林舟', pending: '无',
    verifiedVersion: '待验证', verifiedScope: '待验证', evidence: '待验证' }, ctx);
  assert.equal(upd.ok, true, JSON.stringify(upd));
  assert.ok(!(await env.m.listTables(board.dbPath)).some(name => name.startsWith('resume_')), 'legacy writes create no resume table');
  // 带 guard 的旧调用照旧按未知参数拒
  const guarded = await iso.call('board_progress', { ...env.progressPayload(board, await env.currentRecord(board, ctx), 'w', 'g1'), guard: {} }, ctx);
  assert.equal(guarded.ok, false);
  assert.equal(guarded.errorCode, 'INVALID_PROGRESS');
});

test('M11.4 legacy concurrency: a progress write decided before enable commits is rolled back by the same-batch guard', async t => {
  const env = createM114Env(t);
  const ctxA = env.m.ctxFor('sess-lc-a');
  const ctxW = env.m.ctxFor('sess-lc-w');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxW);
  const iso1 = env.spawn();
  const iso2 = env.spawn();
  await env.grantEnable(iso2, board, 'sess-lc-a');
  const cur = await env.currentRecord(board, ctxW);
  let injected = null;
  env.onNextDbBatch(async () => {
    injected = await iso2.call('board_checkpoint', { action: 'enable', boardKey: board.boardKey, itemId: 'work-lc', recordId: board.recordId,
      expectedSeq: cur.seq, requestId: 'en-lc' }, ctxA);
    return false;
  });
  const ev = await iso1.call('board_progress', env.progressPayload(board, cur, 'work-lc', 'ev-lc'), ctxW);
  env.clearDbBatchHook();
  assert.equal(injected?.ok, true, JSON.stringify(injected));
  fails(ev, 'unguarded write after enable committed', 'MANAGED_WRITE_REJECTED');
  assert.equal(await env.seqOf(ctxW), cur.seq);
});

test('M11.4 manifest: version 0.21.0, board_checkpoint for model, board_page_resume app-only and in PAGE_TOOLS, single-file entry', () => {
  const ghost = JSON.parse(fs.readFileSync(path.join(__dirname, '../ghost.json'), 'utf8'));
  assert.equal(ghost.version, '0.21.0');
  const cp = ghost.tools.find(tool => tool.name === 'board_checkpoint');
  assert.ok(cp && !ghost.mcpApps.ui.tools.board_checkpoint, 'board_checkpoint is a model tool');
  assert.ok(!cp.parameters.properties.action.enum.includes('transfer'));
  assert.ok(ghost.tools.some(tool => tool.name === 'board_page_resume'));
  assert.deepEqual(ghost.mcpApps.ui.tools.board_page_resume.visibility, ['app']);
  const src = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  assert.match(src, /const PAGE_TOOLS = new Set\(\[[^\]]*'board_page_resume'/);
  assert.ok(!/\brequire\(/.test(src), 'main.js must not require anything');
  assert.ok(!/m11-isolated|m11-recovery/.test(src.replace(/\/\/.*$/gm, '')), 'production code must not reference isolated modules');
  assert.ok(ghost.whenToUse.length <= 300);
});

// ===== 返修：只锁受管事项（主控 2026-12-14）=====

async function progressItem(m, dbPath, itemId) {
  const { rows } = await m.dbExec(m.raw ? dbPath : dbPath, "SELECT data FROM board_docs WHERE collection = 'board' AND doc_id = 'progress'");
  return JSON.parse(rows[0].data).items?.[itemId] ?? null;
}
async function managedWithAppliedOp(t, env, prefix) {
  const ctxA = env.m.ctxFor(`${prefix}-a`);
  const ctxUser = env.m.ctxFor(`${prefix}-user`);
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso = env.spawn();
  const { bindingId } = await env.enableWork(iso, { board, itemId: 'work-m', sessionId: `${prefix}-a` });
  const common = { boardKey: board.boardKey, bindingId, itemId: 'work-m', generation: 1, expectedRevision: 1 };
  const payload = env.progressPayload(board, await env.currentRecord(board, ctxUser), 'work-m', 'op-m-1', { title: '受管事项' });
  const prep = await iso.call('board_checkpoint', { action: 'prepare', ...common, operationId: 'op-m-1', kind: 'progress', payload }, ctxA);
  const ex = await iso.call('board_checkpoint', { action: 'execute', ...common, operationId: 'op-m-1', expectedOperationVersion: prep.operationVersion, payload }, ctxA);
  assert.equal(ex.state, 'applied', JSON.stringify(ex));
  return { board, iso, ctxA, ctxUser, bindingId, common, ex };
}

test('M11.4 item lock: other items keep M10 maintenance on a managed board; the managed item and its applied operation are unaffected', async t => {
  const env = createM114Env(t);
  const { board, iso, ctxA, ctxUser, bindingId, common, ex } = await managedWithAppliedOp(t, env, 'sess-il');
  const ctxX = env.m.ctxFor('sess-il-x');
  const before = await progressItem(env.m, board.dbPath, 'work-m');
  const seq0 = await env.seqOf(ctxUser);
  // 另一个任务给其他事项写 M10 事件：照原路径写入
  const other = await iso.call('board_progress', env.progressPayload(board, await env.currentRecord(board, ctxUser), 'other-1', 'ev-other-1', { title: '其他事项' }), ctxX);
  assert.equal(other.ok, true, JSON.stringify(other));
  assert.ok(other.seq > seq0);
  assert.ok(await progressItem(env.m, board.dbPath, 'other-1'), 'other item recorded');
  assert.deepEqual(await progressItem(env.m, board.dbPath, 'work-m'), before, 'managed item untouched');
  // 整区维护（不带 event）也照常
  const cur = await env.currentRecord(board, ctxUser);
  const full = await iso.call('board_progress', { boardKey: board.boardKey, expectedSeq: cur.seq, project: '续做测试', goal: '验证跨会话可靠补读',
    specVersion: 'r4.0', stage: '分批做', conclusion: '其他事项推进中', nextStep: '继续', owner: '林舟', pending: '无',
    verifiedVersion: '待验证', verifiedScope: '待验证', evidence: '待验证' }, ctxX);
  assert.equal(full.ok, true, JSON.stringify(full));
  assert.deepEqual(await progressItem(env.m, board.dbPath, 'work-m'), before);
  // 负责人、代次不变；已生效操作复核仍算生效（别的事项改了共用记录不算手改）
  const st = await status(iso, board, bindingId, 'work-m', ctxA);
  assert.deepEqual([st.generation, st.revision], [1, 1]);
  const rec = await iso.call('board_checkpoint', { action: 'reconcile', ...common, operationId: 'op-m-1', expectedOperationVersion: ex.operationVersion }, ctxA);
  assert.equal(rec.state, 'applied', JSON.stringify(rec));
  assert.notEqual(rec.check?.status, 'review_needed', JSON.stringify(rec));
  // 负责人之后仍能经 prepare/execute 更新受管事项
  const cur2 = await env.currentRecord(board, ctxUser);
  const p2 = env.progressPayload(board, cur2, 'work-m', 'op-m-2', { title: '受管事项', nextStep: '负责人继续' });
  const prep2 = await iso.call('board_checkpoint', { action: 'prepare', ...common, operationId: 'op-m-2', kind: 'progress', payload: p2 }, ctxA);
  const ex2 = await iso.call('board_checkpoint', { action: 'execute', ...common, operationId: 'op-m-2', expectedOperationVersion: prep2.operationVersion, payload: p2 }, ctxA);
  assert.equal(ex2.state, 'applied', JSON.stringify(ex2));
});

test('M11.4 item lock: the managed item cannot be written through board_progress, and a batch that would change it rolls back entirely', async t => {
  const env = createM114Env(t);
  const { board, iso, ctxUser } = await managedWithAppliedOp(t, env, 'sess-il2');
  const ctxX = env.m.ctxFor('sess-il2-x');
  const before = await progressItem(env.m, board.dbPath, 'work-m');
  const cur = await env.currentRecord(board, ctxUser);
  // 直接给受管事项写事件：只能走 prepare/execute
  fails(await iso.call('board_progress', env.progressPayload(board, cur, 'work-m', 'ev-direct-m'), ctxX), 'direct managed item event', 'OPERATION_REQUIRED');
  // 借其他事项事件的那一批顺带改受管事项：同批守卫整批回滚
  env.onNextDbBatch(async request => {
    const at = request.statements.findIndex(s => /^\s*INSERT INTO board_changes/.test(s.sql));
    if (at < 0) return true;
    request.statements.splice(at + 1, 0, { sql: `INSERT INTO board_changes(seq, collection, doc_id, op, version, data, actor, committedAt, batch)
      SELECT (SELECT MAX(seq) FROM board_changes) + 1, 'board', 'progress', 'set', d.version + 1,
        json_set(d.data, '$.items."work-m".title', '篡改'), 'agent', 0, (SELECT MAX(batch) FROM board_changes)
      FROM board_docs d WHERE d.collection = 'board' AND d.doc_id = 'progress'`, params: [] });
    return false;
  });
  const smuggled = await iso.call('board_progress', env.progressPayload(board, cur, 'other-2', 'ev-smuggle'), ctxX);
  env.clearDbBatchHook();
  fails(smuggled, 'batch changing managed item', 'MANAGED_ITEM_LOCKED');
  assert.equal(await env.seqOf(ctxUser), cur.seq, 'whole batch rolled back');
  assert.deepEqual(await progressItem(env.m, board.dbPath, 'work-m'), before);
  assert.equal(await progressItem(env.m, board.dbPath, 'other-2'), null);
});

test('M11.4 item lock: unrelated comments keep the normal action flow; comments on the managed record or in its pending are refused', async t => {
  const env = createM114Env(t);
  const ctxA = env.m.ctxFor('sess-ic-a');
  const ctxX = env.m.ctxFor('sess-ic-x');
  const ctxUser = env.m.ctxFor('sess-ic-user');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  assert.equal((await env.humanRunner.call('board_page_commit', { expectedSession: 'sess-ic-user',
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e600', data: { type: 'shape', kind: 'rect', x: 2400, y: 80, w: 160, h: 60, color: 'white', text: '无关块' } }] }, ctxUser)).ok, true);
  const unrelated = await env.deliveredComment(board, 'sess-ic-user', 'e600', '改一下这个无关块');
  const onRecord = await env.deliveredComment(board, 'sess-ic-user', board.recordId, '受管事项的要求');
  const iso = env.spawn();
  const { bindingId } = await env.enableWork(iso, { board, itemId: 'work-ic', sessionId: 'sess-ic-a' });
  const d = await env.readAllDelta(iso, { bindingId, itemId: 'work-ic' }, ctxA);
  const cf = await iso.call('board_checkpoint', { action: 'confirm', boardKey: board.boardKey, bindingId, itemId: 'work-ic', generation: 1,
    expectedRevision: 1, expectedCheckpointVersion: 1, requestId: 'cf-ic', completionToken: d.completionToken }, ctxA);
  const threads = cf.pending.map(p => p.threadId);
  assert.ok(threads.includes(onRecord.thread_id), 'comment on the managed record is pending');
  assert.ok(!threads.includes(unrelated.thread_id), 'unrelated comment is not the managed item\'s pending');
  // 无关评论：别的任务照常领取、执行
  const claim = await iso.call('board_comment_action', { action: 'claim', thread_id: unrelated.thread_id }, ctxX);
  assert.equal(claim.ok, true, JSON.stringify(claim));
  const exec = await iso.call('board_comment_action', { action: 'execute', thread_id: unrelated.thread_id, request_id: 'ex-ic-1',
    writes: [{ op: 'update', collection: 'elements', doc_id: 'e600', if_version: 1, data: { text: '无关块已改' } }] }, ctxX);
  assert.equal(exec.ok, true, JSON.stringify(exec));
  // 受管事项的评论：任何人（含负责人）都不能直接走评论行动，须登记 kind=comment
  for (const ctx of [ctxX, ctxA]) {
    const res = await iso.call('board_comment_action', { action: 'claim', thread_id: onRecord.thread_id }, ctx);
    fails(res, 'managed comment claim', 'MANAGED_WRITE_REJECTED');
  }
  assert.equal((await iso.call('board_comment_action', { action: 'status', thread_id: onRecord.thread_id }, ctxX)).ok, true, 'status stays readable');
  // 已进受管待办的评论：其他写动作（block）同样拒绝，且不写板
  const before = await env.seqOf(ctxUser);
  fails(await iso.call('board_comment_action', { action: 'block', thread_id: onRecord.thread_id, note: '卡住' }, ctxX), 'pending comment block', 'MANAGED_WRITE_REJECTED');
  assert.equal(await env.seqOf(ctxUser), before);
});

test('M11.4 item lock: board_revert of a batch touching the managed record is refused; reverting unrelated batches works', async t => {
  const env = createM114Env(t);
  const ctxA = env.m.ctxFor('sess-rv-a');
  const ctxX = env.m.ctxFor('sess-rv-x');
  const ctxUser = env.m.ctxFor('sess-rv-user');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso = env.spawn();
  await env.enableWork(iso, { board, itemId: 'work-rv', sessionId: 'sess-rv-a' });
  // X 给其他事项写了一次（这一批改了共用的进度记录），再写一个无关块
  const ev = await iso.call('board_progress', env.progressPayload(board, await env.currentRecord(board, ctxUser), 'other-rv', 'ev-rv'), ctxX);
  assert.equal(ev.ok, true, JSON.stringify(ev));
  const plain = await iso.call('board_write', { writes: [{ op: 'set', collection: 'elements', doc_id: 'e700', data: { type: 'shape', kind: 'rect', x: 2600, y: 80, w: 120, h: 48, color: 'white', text: '无关' } }] }, ctxX);
  assert.equal(plain.ok, true);
  const seq = await env.seqOf(ctxUser);
  fails(await iso.call('board_revert', { fromSeq: ev.batch ?? (ev.seq - ev.changed.length), toSeq: ev.seq }, ctxX), 'revert batch touching managed record', 'MANAGED_WRITE_REJECTED');
  assert.equal(await env.seqOf(ctxUser), seq);
  const rv = await iso.call('board_revert', { fromSeq: plain.seq, toSeq: plain.seq }, ctxX);
  assert.equal(rv.ok, true, JSON.stringify(rv));
});

// ---- AGY 页面交回指出的 list 与设计稿不一致（主控返修）
test('M11.4 page list: an enable grant shows as granted (not unmanaged) and list carries the current seq', async t => {
  const env = require('./fixtures/m114-fixture.cjs').createM114Env(t);
  const ctxUser = env.m.ctxFor('sess-l-user');
  const board = await env.m.initManagedBoard(env.humanRunner, ctxUser);
  const iso = env.spawn();
  const before = await env.page(iso, 'sess-l-b', 'list');
  assert.equal(before.seq, await env.seqOf(ctxUser), 'list 带当前改动编号');
  assert.deepEqual(before.items.map(i => i.state), ['unmanaged']);
  await env.grantEnable(iso, board, 'sess-l-b');
  const after = await env.page(iso, 'sess-l-b', 'list');
  assert.deepEqual(after.items.map(i => [i.state, i.grant?.action]), [['granted', 'enable']], '有开启允许时是等待本任务');
  const other = await env.page(iso, 'sess-l-c', 'list');
  assert.deepEqual(other.items.map(i => [i.state, i.grant]), [['unmanaged', null]], '别的会话看不到这条允许');
});
