'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { actorIdFor, createM11Host } = require('./fixtures/m11-fixture.cjs');

function assertFailure(res, label) {
  assert.ok(res && typeof res === 'object', `${label}: response must be an object`);
  assert.equal(res.ok, false, `${label}: expected failure, got ${JSON.stringify(res)}`);
  assert.equal(typeof res.errorCode, 'string', `${label}: expected non-empty errorCode, got ${JSON.stringify(res)}`);
  assert.ok(res.errorCode.trim().length > 0, `${label}: errorCode must be non-empty`);
}

function assertNoCompletionToken(res, label) {
  assert.ok(
    res.completionToken === undefined || res.completionToken === null || res.completionToken === '',
    `${label}: must NOT issue completionToken, got ${JSON.stringify(res.completionToken)}`,
  );
}

function assertNoRawSessionLeak(obj, rawIds, label) {
  const text = JSON.stringify(obj);
  for (const id of rawIds) {
    assert.ok(!text.includes(id), `${label}: response must NEVER leak raw identity "${id}"`);
  }
}

// ===== 1. M11.0 Feasibility: Identity Isolation, Anti-Spoofing, Dual-Backend Race, and db.batch Atomic Rollback =====

test('M11.0 Feasibility: distinct host identities, client spoofing rejected, dual independent backends race cleanly, and db.batch fault rolls back atomically', async t => {
  const m = createM11Host(t);
  const runner1 = m.spawnBackend();
  const runner2 = m.spawnBackend();

  const ctxA = m.ctxFor('sess-raw-secret-alpha');
  const ctxB = m.ctxFor('sess-raw-secret-beta');
  const ctxExt = m.ctxFor('sess-raw-secret-alpha', { actor_id: 'ext-worker-01' });

  // 1) Distinct derived actor IDs across sessions and trusted external actor_id
  const refA = actorIdFor(ctxA);
  const refB = actorIdFor(ctxB);
  const refExt = actorIdFor(ctxExt);
  assert.notEqual(refA, refB);
  assert.notEqual(refA, refExt);
  assert.notEqual(refB, refExt);

  const board = await m.initManagedBoard(runner1, ctxA);

  const safeCall = async (runner, tool, args, ctx) => {
    try {
      return await runner.call(tool, args, ctx);
    } catch (err) {
      return { ok: false, errorCode: err?.code || 'BOARD_FAILED', message: err?.message || String(err) };
    }
  };

  // 2) Two independent backends racing conditional board_write on the same element -> exactly one wins
  const seed = await runner1.call('board_write', {
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e100', data: { type: 'shape', kind: 'rect', x: 1800, y: 80, w: 180, h: 80, color: 'white', text: '初始块' } }],
  }, ctxA);
  assert.equal(seed.ok, true);

  const [raceW1, raceW2] = await Promise.all([
    safeCall(runner1, 'board_write', {
      writes: [{ op: 'update', collection: 'elements', doc_id: 'e100', if_version: 1, data: { text: '后端一写入' } }],
    }, ctxA),
    safeCall(runner2, 'board_write', {
      writes: [{ op: 'update', collection: 'elements', doc_id: 'e100', if_version: 1, data: { text: '后端二写入' } }],
    }, ctxB),
  ]);
  assert.equal([raceW1, raceW2].filter(r => r.ok).length, 1, `dual independent backends racing board_write must let only one win: r1=${JSON.stringify(raceW1)} r2=${JSON.stringify(raceW2)}`);

  // 3) Two independent backends racing board_progress with identical expectedSeq -> exactly one wins
  const openBeforeRace = await runner1.call('board_open', {}, ctxA);
  const [raceP1, raceP2] = await Promise.all([
    safeCall(runner1, 'board_progress', {
      boardKey: board.boardKey,
      expectedSeq: openBeforeRace.seq,
      project: '续做测试',
      goal: '验证跨会话可靠补读',
      specVersion: 'r4.0',
      stage: '分批做',
      conclusion: '后端一更新结论',
      nextStep: '下一步一',
      owner: '林舟',
      pending: '无',
      verifiedVersion: '待验证',
      verifiedScope: '待验证',
      evidence: '待验证',
    }, ctxA),
    safeCall(runner2, 'board_progress', {
      boardKey: board.boardKey,
      expectedSeq: openBeforeRace.seq,
      project: '续做测试',
      goal: '验证跨会话可靠补读',
      specVersion: 'r4.0',
      stage: '分批做',
      conclusion: '后端二更新结论',
      nextStep: '下一步二',
      owner: '林舟',
      pending: '无',
      verifiedVersion: '待验证',
      verifiedScope: '待验证',
      evidence: '待验证',
    }, ctxB),
  ]);
  assert.equal([raceP1, raceP2].filter(r => r.ok).length, 1, `dual independent backends racing board_progress must let only one win: p1=${JSON.stringify(raceP1)} p2=${JSON.stringify(raceP2)}`);

  // 4) db.batch fault rolls back entire multi-write transaction atomically (zero partial rows)
  const seqBeforeFault = (await runner1.call('board_open', {}, ctxA)).seq;
  m.raw.failNextBatch();
  const faultRes = await safeCall(runner1, 'board_write', {
    writes: [
      { op: 'set', collection: 'elements', doc_id: 'e101', data: { type: 'shape', kind: 'rect', x: 1800, y: 200, w: 160, h: 70, color: 'white', text: '回滚块1' } },
      { op: 'set', collection: 'elements', doc_id: 'e102', data: { type: 'shape', kind: 'rect', x: 1800, y: 300, w: 160, h: 70, color: 'white', text: '回滚块2' } },
      { op: 'set', collection: 'elements', doc_id: 'e103', data: { type: 'shape', kind: 'rect', x: 1800, y: 400, w: 160, h: 70, color: 'white', text: '回滚块3' } },
    ],
  }, ctxA);
  assertFailure(faultRes, 'db.batch fault');
  assert.equal((await runner1.call('board_open', {}, ctxA)).seq, seqBeforeFault, 'failed db.batch must not advance seq');
  const { rows: partialRows } = await m.dbExec(board.dbPath, "SELECT doc_id FROM board_changes WHERE doc_id IN ('e101','e102','e103')");
  assert.equal(partialRows.length, 0, 'failed db.batch must leave zero partial rows');

  // 5) Anti-spoofing & forbidden parameter checks on op=resume
  const spoofArgs = [
    ['client readerRef', { op: 'resume', itemId: 'item1', bindingId: 'bind1', readerRef: refB }],
    ['client actor_id', { op: 'resume', itemId: 'item1', bindingId: 'bind1', actor_id: 'ext-forged' }],
    ['client sinceSeq', { op: 'resume', itemId: 'item1', bindingId: 'bind1', sinceSeq: 0 }],
    ['client confirmedSeq', { op: 'resume', itemId: 'item1', bindingId: 'bind1', confirmedSeq: 5 }],
    ['client historyDigest', { op: 'resume', itemId: 'item1', bindingId: 'bind1', historyDigest: 'm11-v1' }],
    ['client owner', { op: 'resume', itemId: 'item1', bindingId: 'bind1', owner: 'forged' }],
    ['missing itemId', { op: 'resume', bindingId: 'bind1' }],
    ['missing bindingId', { op: 'resume', itemId: 'item1' }],
    ['non-ASCII itemId', { op: 'resume', itemId: '事项1', bindingId: 'bind1' }],
    ['too-long bindingId (>64)', { op: 'resume', itemId: 'item1', bindingId: 'b'.repeat(65) }],
    ['forbidden board_checkpoint write', null],
  ];
  for (const [label, args] of spoofArgs) {
    if (args === null) {
      const res = await runner1.call('board_checkpoint', { action: 'confirm', itemId: 'item1', bindingId: 'bind1' }, ctxA);
      assertFailure(res, label);
    } else {
      const res = await runner1.call('board_read', args, ctxA);
      assertFailure(res, label);
    }
  }
});

// ===== 2. R01: Cold Empty Board & Legacy v2 Board (Strictly Read-Only, Zero DB/Table Creation, Zero Side Effects) =====

test('M11.1 R01: cold empty board creates no DB; legacy v2 board creates no resume tables and preserves seq, cursors, comments, and snapshot across repeated reads', async t => {
  // (a) Cold empty board (no sqlite file exists yet): MUST stat first, NOT db.open/create/migrate
  {
    const m = createM11Host(t);
    const runner = m.spawnBackend();
    const ctxCold = m.ctxFor('sess-cold-secret');
    m.resetTelemetry();

    for (let round = 1; round <= 2; round++) {
      const rResume = await runner.call('board_read', { op: 'resume', itemId: 'item1', bindingId: 'bind1' }, ctxCold);
      assert.equal(rResume.ok, true, `cold empty board resume round ${round} should return read-only uninitialized state: ${JSON.stringify(rResume)}`);
      assert.equal(rResume.op, 'resume');
      assertNoCompletionToken(rResume, `cold empty board resume round ${round}`);
      assertNoRawSessionLeak(rResume, ['sess-cold-secret'], `cold empty board resume round ${round}`);

      const rHandoff = await runner.call('board_read', { op: 'handoff', resume: { itemId: 'item1', bindingId: 'bind1' } }, ctxCold);
      assert.equal(rHandoff.ok, true, `cold empty board handoff+resume round ${round} failed: ${JSON.stringify(rHandoff)}`);
      assert.ok(rHandoff.resume && typeof rHandoff.resume === 'object', 'handoff with resume param must return resume overview');
      assertNoRawSessionLeak(rHandoff, ['sess-cold-secret'], `cold empty board handoff round ${round}`);
    }

    assert.ok(m.telemetry.statCalls.length > 0, 'cold start read must probe via library stat first');
    assert.equal(m.telemetry.dbOpenCalls.filter(call => !JSON.stringify(call).includes('task-boards.sqlite')).length, 0, 'cold empty board MUST NOT open or create a sqlite DB');
    assert.equal(m.telemetry.dbMigrateCalls.length, 0, 'cold empty board MUST NOT run db.migrate');
    assert.equal(m.telemetry.dbWriteSqls.length, 0, 'cold empty board MUST execute zero write SQL');
  }

  // (b) Existing v2 board (no resume tables): repeated reads leave v2 schema, seq, cursors, comments, and docs/board.md untouched
  {
    const m = createM11Host(t);
    const runner = m.spawnBackend();
    const ctxA = m.ctxFor('sess-v2-alpha');
    const ctxUser = m.ctxFor('sess-v2-user');

    const board = await m.initManagedBoard(runner, ctxA);
    // Add a comment and establish ctxA's changes cursor BEFORE an unread user change
    const cRes = await runner.call('board_page_comment', {
      expectedSession: 'sess-v2-user',
      action: 'create',
      on: board.recordId,
      at: { x: 40, y: 120 },
      text: 'v2 旧板保留评论',
    }, ctxUser);
    assert.equal(cRes.ok, true);
    assert.equal((await runner.call('board_read', { op: 'changes', sinceSeq: 0 }, ctxA)).ok, true);

    // User makes one unread edit AFTER ctxA's changes cursor
    const unreadEdit = await runner.call('board_page_commit', {
      expectedSession: 'sess-v2-user',
      writes: [{ op: 'set', collection: 'elements', doc_id: 'e200', data: { type: 'shape', kind: 'rect', x: 1900, y: 100, w: 160, h: 64, color: 'white', text: '未读旧游标改动' } }],
    }, ctxUser);
    assert.equal(unreadEdit.ok, true);

    const mdPath = path.join(m.raw.workdir, 'docs/board.md');
    const mdBefore = fs.readFileSync(mdPath, 'utf8');
    const seqBefore = unreadEdit.seq;
    const tablesBefore = await m.listTables(board.dbPath);
    assert.ok(!tablesBefore.some(name => name.startsWith('resume_')), 'v2 board must start without resume tables');

    // Legacy handoff without resume param must keep old shape (no unexpected resume field)
    const legacyHo = await runner.call('board_read', { op: 'handoff' }, ctxA);
    assert.equal(legacyHo.ok, true);
    assert.equal(legacyHo.resume, undefined, 'legacy handoff without resume param must remain unchanged');

    // Run repeated read-only resume & handoff(resume) on a cold restarted backend!
    const coldRunner = m.spawnBackend();
    m.resetTelemetry();
    for (let round = 1; round <= 2; round++) {
      const hoRes = await coldRunner.call('board_read', { op: 'handoff', resume: { itemId: 'item1', bindingId: 'bind1' } }, ctxA);
      assert.equal(hoRes.ok, true, JSON.stringify(hoRes));
      assert.ok(hoRes.resume && typeof hoRes.resume === 'object');
      assertNoRawSessionLeak(hoRes, ['sess-v2-alpha', 'sess-v2-user'], `v2 handoff round ${round}`);

      const resFull = await coldRunner.call('board_read', { op: 'resume', itemId: 'item1', bindingId: 'bind1' }, ctxA);
      assert.equal(resFull.ok, true, `v2 board resume round ${round} failed: ${JSON.stringify(resFull)}`);
      assert.equal(resFull.op, 'resume');
      assert.ok(Array.isArray(resFull.docs), `v2 uninitialized board should support read-only full docs rebuild, got ${JSON.stringify(resFull)}`);
      assert.ok(resFull.docs.some(d => d.doc_id === 'e200'), 'full rebuild should include live board docs');
      assertNoCompletionToken(resFull, `v2 uninitialized full round ${round}`);
      assertNoRawSessionLeak(resFull, ['sess-v2-alpha', 'sess-v2-user'], `v2 resume round ${round}`);
    }

    // Handoff with resume param must respect small maxBytes budget (4096)
    const hoTiny = await coldRunner.call('board_read', { op: 'handoff', maxBytes: 4096, resume: { itemId: 'item1', bindingId: 'bind1' } }, ctxA);
    assert.equal(hoTiny.ok, true);
    assert.ok(Buffer.byteLength(JSON.stringify(hoTiny), 'utf8') <= 4096, 'handoff with resume param must obey maxBytes');

    // Zero writes/migrations/table creation on v2 DB
    assert.equal(m.telemetry.dbMigrateCalls.length, 0, 'v2 read must NOT migrate DB');
    assert.equal(m.telemetry.dbWriteSqls.length, 0, 'v2 read must execute zero write SQL');
    assert.deepEqual(await m.listTables(board.dbPath), tablesBefore, 'v2 read must NOT create resume tables');
    assert.equal(await m.userVersion(board.dbPath), 2);
    assert.equal((await runner.call('board_open', {}, ctxA)).seq, seqBefore);
    assert.equal(fs.readFileSync(mdPath, 'utf8'), mdBefore);

    // Also run resume on the original runner (which has in-memory readCursors) and verify old cursor was NOT advanced
    const resOrig = await runner.call('board_read', { op: 'resume', itemId: 'item1', bindingId: 'bind1', mode: 'full' }, ctxA);
    assert.equal(resOrig.ok, true);
    const chAfter = await runner.call('board_read', { op: 'changes' }, ctxA);
    assert.equal(chAfter.ok, true);
    assert.ok(chAfter.changes.some(c => c.doc_id === 'e200'), 'op=resume MUST NOT advance old readCursors');
  }
});

// ===== 3. R02: Independent Reader Checkpoints (A & B), User Edits, Delivered vs Discussion Comments, Deletes & Reverts =====

test('M11.1 R02: independent per-reader checkpoints deliver exact delta changes including user edits, comments, deletes, and reverts without mutating cursors or checkpoints', async t => {
  const m = createM11Host(t);
  const runner = m.spawnBackend();
  const ctxA = m.ctxFor('sess-r02-alpha');
  const ctxB = m.ctxFor('sess-r02-beta');
  const ctxUser = m.ctxFor('sess-r02-user');

  const board = await m.initManagedBoard(runner, ctxA);

  // Seed an element to be deleted later
  const preEl = await runner.call('board_write', {
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e300', data: { type: 'shape', kind: 'rect', x: 1800, y: 60, w: 160, h: 64, color: 'white', text: '待删元素' } }],
  }, ctxA);
  assert.equal(preEl.ok, true);

  const cA = preEl.seq;
  await m.seedBinding(board.dbPath, { bindingId: 'bind-r02', boardKey: board.boardKey, boardEpoch: 'ep-1', recordId: board.recordId });
  await m.seedCheckpoint(board.dbPath, {
    bindingId: 'bind-r02',
    itemId: 'item-r02',
    readerRef: actorIdFor(ctxA),
    boardKey: board.boardKey,
    boardEpoch: 'ep-1',
    recordId: board.recordId,
    generation: 2,
    revision: 1,
    confirmedSeq: cA,
  });

  // Establish ctxA's old changes cursor at cA so we can assert resume does NOT advance it
  assert.equal((await runner.call('board_read', { op: 'changes', sinceSeq: 0 }, ctxA)).ok, true);

  // 1) User edits block e300
  const userEdit = await runner.call('board_page_commit', {
    expectedSession: 'sess-r02-user',
    writes: [{ op: 'update', collection: 'elements', doc_id: 'e300', if_version: 1, data: { text: '用户改过待删块' } }],
  }, ctxUser);
  assert.equal(userEdit.ok, true);

  // 2) User creates a delivered requirement comment (c1) and an ordinary undelivered discussion (c2)
  const c1 = await runner.call('board_page_comment', {
    expectedSession: 'sess-r02-user', action: 'create', on: 'e300', at: { x: 1800, y: 60 }, text: '请补齐导出校验',
  }, ctxUser);
  assert.equal(c1.ok, true);
  const c1Sent = await runner.call('board_page_comment', {
    expectedSession: 'sess-r02-user', action: 'sent', thread_id: c1.thread_id, expect: '请补齐导出校验', sentAt: Date.now(),
  }, ctxUser);
  assert.equal(c1Sent.ok, true);

  const c2 = await runner.call('board_page_comment', {
    expectedSession: 'sess-r02-user', action: 'create', on: null, at: { x: 200, y: 200 }, text: '普通讨论不发给agent',
  }, ctxUser);
  assert.equal(c2.ok, true);

  // Seed Reader B's independent checkpoint AFTER c2 (so B should NOT see userEdit/c1/c2, only later writes!)
  const cB = (await runner.call('board_open', {}, ctxB)).seq;
  await m.seedCheckpoint(board.dbPath, {
    bindingId: 'bind-r02',
    itemId: 'item-r02',
    readerRef: actorIdFor(ctxB),
    boardKey: board.boardKey,
    boardEpoch: 'ep-1',
    recordId: board.recordId,
    generation: 2,
    revision: 1,
    confirmedSeq: cB,
  });

  // 3) User deletes e300
  const delE300 = await runner.call('board_page_commit', {
    expectedSession: 'sess-r02-user',
    writes: [{ op: 'delete', collection: 'elements', doc_id: 'e300', if_version: 2 }],
  }, ctxUser);
  assert.equal(delE300.ok, true);

  // 4) Agent B writes e301 and reverts its own batch, then writes unrelated e302
  const bWrite = await runner.call('board_write', {
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e301', data: { type: 'shape', kind: 'rect', x: 1800, y: 180, w: 160, h: 64, color: 'white', text: '临时块将被撤回' } }],
  }, ctxB);
  assert.equal(bWrite.ok, true);
  const bRevert = await runner.call('board_revert', { fromSeq: bWrite.seq, toSeq: bWrite.seq }, ctxB);
  assert.equal(bRevert.ok, true);

  const bUnrelated = await runner.call('board_write', {
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e302', data: { type: 'shape', kind: 'rect', x: 1800, y: 280, w: 160, h: 64, color: 'white', text: 'B写的无关块' } }],
  }, ctxB);
  assert.equal(bUnrelated.ok, true);
  const headSeq = bUnrelated.seq;

  // Reader A delta resume: MUST see EVERY change in (cA, headSeq], including user edit, c1, c2, delete e300, bWrite, bRevert, e302
  const resA = await runner.call('board_read', { op: 'resume', itemId: 'item-r02', bindingId: 'bind-r02', mode: 'delta' }, ctxA);
  assert.equal(resA.ok, true, `Reader A delta resume failed: ${JSON.stringify(resA)}`);
  assert.equal(resA.op, 'resume');
  assert.equal(resA.fromExclusive, cA);
  assert.equal(resA.throughInclusive, headSeq);
  assert.equal(resA.hasMore, false);
  assert.equal(resA.nextPageToken, null);
  assert.equal(resA.gapReason ?? null, null);
  assert.equal(typeof resA.completionToken, 'string', 'complete valid delta window must return completionToken');
  assert.ok(resA.completionToken.length >= 16);
  assertNoRawSessionLeak(resA, ['sess-r02-alpha', 'sess-r02-beta', 'sess-r02-user'], 'Reader A resume');

  const seqsA = resA.changes.map(c => c.seq);
  assert.equal(seqsA.length, headSeq - cA, `expected ${headSeq - cA} changes for A, got ${seqsA.length}`);
  for (let i = 0; i < seqsA.length; i++) {
    assert.equal(seqsA[i], cA + 1 + i, 'changes must be contiguous and strictly ascending');
  }
  assert.ok(resA.changes.some(c => c.collection === 'elements' && c.doc_id === 'e300' && c.op === 'delete'), 'delete op must be preserved');
  assert.ok(resA.changes.some(c => c.collection === 'elements' && c.doc_id === 'e301' && (c.revertOf != null || c.revert_of != null)), 'revert metadata must be preserved');
  assert.ok(resA.changes.some(c => c.collection === 'comments' && c.doc_id === c1.thread_id), 'delivered comment c1 must appear in delta');
  assert.ok(resA.changes.some(c => c.collection === 'comments' && c.doc_id === c2.thread_id), 'discussion c2 raw log preserved; semantics from handoff');

  // Handoff comment semantics: c1 actionable, c2 discussion only
  const hoA = await runner.call('board_read', { op: 'handoff', resume: { itemId: 'item-r02', bindingId: 'bind-r02' } }, ctxA);
  assert.equal(hoA.ok, true);
  assert.ok(hoA.comments.actionable.some(c => c.threadId === c1.thread_id));
  assert.ok(!hoA.comments.actionable.some(c => c.threadId === c2.thread_id));
  assert.ok(hoA.comments.discussions.some(c => c.threadId === c2.thread_id));

  // Reader B delta resume: independent position starting at cB (must NOT see userEdit/c1/c2)
  const resB = await runner.call('board_read', { op: 'resume', itemId: 'item-r02', bindingId: 'bind-r02', mode: 'delta' }, ctxB);
  assert.equal(resB.ok, true, `Reader B delta resume failed: ${JSON.stringify(resB)}`);
  assert.equal(resB.fromExclusive, cB);
  assert.equal(resB.throughInclusive, headSeq);
  assert.equal(resB.changes.length, headSeq - cB);
  assert.ok(!resB.changes.some(c => c.doc_id === c1.thread_id), 'B must only receive changes after cB');
  assert.ok(resB.changes.some(c => c.doc_id === 'e300' && c.op === 'delete'));

  // Reading resume MUST NOT mutate persisted checkpoints or old readCursors
  const { rows: cpRows } = await m.dbExec(board.dbPath, 'SELECT reader_ref, confirmed_seq FROM resume_checkpoint ORDER BY reader_ref');
  const cpMap = new Map(cpRows.map(r => [r.reader_ref, r.confirmed_seq]));
  assert.equal(cpMap.get(actorIdFor(ctxA)), cA, 'resume must NOT advance A persisted checkpoint');
  assert.equal(cpMap.get(actorIdFor(ctxB)), cB, 'resume must NOT advance B persisted checkpoint');

  const oldChangesA = await runner.call('board_read', { op: 'changes' }, ctxA);
  assert.ok(oldChangesA.changes.some(c => c.seq === userEdit.seq), 'resume must NOT advance A old readCursors');
});

// ===== 4. R03: 501 & 1001 Changes, Cross-Batch Preservation, Oversized Batch (>limit), Byte-Budget Overflow, Page Replay & Token Security =====

test('M11.1 R03: 501 & 1001 multi-page delta pagination preserves whole batches, replays pages idempotently, rejects bad/cross-identity/cross-board tokens, and enforces byte budgets', async t => {
  async function runScaleCase(targetDeltaCount, label) {
    const m = createM11Host(t);
    const runner = m.spawnBackend();
    const ctxA = m.ctxFor(`sess-r03-a-${targetDeltaCount}`);
    const ctxB = m.ctxFor(`sess-r03-b-${targetDeltaCount}`);

    const board = await m.initManagedBoard(runner, ctxA);

    // Seed 10 reusable elements so we can generate 501/1001 change rows without approaching the 800-element cap
    const initWrites = [];
    for (let i = 1; i <= 10; i++) {
      initWrites.push({
        op: 'set', collection: 'elements', doc_id: `e40${i}`,
        data: { type: 'shape', kind: 'rect', x: 1800, y: 40 + i * 70, w: 160, h: 56, color: 'white', text: `初${i}` },
      });
    }
    const seeded = await runner.call('board_write', { writes: initWrites }, ctxA);
    assert.equal(seeded.ok, true);

    const c0 = seeded.seq;
    await m.seedBinding(board.dbPath, { bindingId: 'bind-r03', boardKey: board.boardKey, boardEpoch: 'ep-r03', recordId: board.recordId });
    await m.seedCheckpoint(board.dbPath, {
      bindingId: 'bind-r03',
      itemId: 'item-r03',
      readerRef: actorIdFor(ctxA),
      boardKey: board.boardKey,
      boardEpoch: 'ep-r03',
      recordId: board.recordId,
      generation: 1,
      revision: 1,
      confirmedSeq: c0,
    });

    // Generate exactly targetDeltaCount changes using batches of 7 (so batches straddle the 500-row segment boundary!)
    const versions = new Map();
    for (let i = 1; i <= 10; i++) versions.set(`e40${i}`, 1);
    let generated = 0;
    let round = 0;
    while (generated < targetDeltaCount) {
      round += 1;
      const remaining = targetDeltaCount - generated;
      const batchSize = Math.min(7, remaining);
      const writes = [];
      for (let j = 1; j <= batchSize; j++) {
        const docId = `e40${j}`;
        const v = versions.get(docId);
        writes.push({ op: 'update', collection: 'elements', doc_id: docId, if_version: v, data: { text: `r${round}-${j}` } });
      }
      const wRes = await runner.call('board_write', { writes }, ctxA);
      assert.equal(wRes.ok, true, `${label} seed batch ${round} failed: ${JSON.stringify(wRes)}`);
      for (let j = 1; j <= batchSize; j++) {
        const docId = `e40${j}`;
        versions.set(docId, versions.get(docId) + 1);
      }
      generated += batchSize;
    }
    const headSeq = (await runner.call('board_open', {}, ctxA)).seq;
    assert.equal(headSeq - c0, targetDeltaCount);

    // Paginate through all pages
    const allChanges = [];
    const seenBatches = new Set();
    let page = await runner.call('board_read', { op: 'resume', itemId: 'item-r03', bindingId: 'bind-r03', mode: 'delta' }, ctxA);
    assert.equal(page.ok, true, `${label} page 1 failed: ${JSON.stringify(page)}`);
    const windowId = page.windowId;
    assert.equal(typeof windowId, 'string');
    assert.equal(page.fromExclusive, c0);
    assert.equal(page.throughInclusive, headSeq);

    let pageCount = 0;
    let savedSecondToken = null;
    let savedSecondChanges = null;
    let finalToken = null;

    while (true) {
      pageCount += 1;
      assert.equal(page.windowId, windowId, `${label}: windowId must remain constant across pages`);
      assert.equal(page.fromExclusive, c0);
      assert.equal(page.throughInclusive, headSeq);
      assert.ok(Array.isArray(page.changes) && page.changes.length > 0);

      // Batch integrity: no batch may appear across two different pages!
      const pageBatches = new Set(page.changes.map(c => c.batch).filter(b => b !== undefined && b !== null));
      for (const b of pageBatches) {
        assert.ok(!seenBatches.has(b), `${label}: batch ${b} was split across pages!`);
      }
      for (const b of pageBatches) seenBatches.add(b);
      allChanges.push(...page.changes);

      if (page.hasMore) {
        assertNoCompletionToken(page, `${label} intermediate page ${pageCount}`);
        assert.equal(typeof page.nextPageToken, 'string');
        assert.ok(page.nextPageToken.length >= 16);
        const tok = page.nextPageToken;
        if (pageCount === 1) savedSecondToken = tok;
        page = await runner.call('board_read', { op: 'resume', itemId: 'item-r03', bindingId: 'bind-r03', pageToken: tok }, ctxA);
        assert.equal(page.ok, true, `${label} page ${pageCount + 1} failed: ${JSON.stringify(page)}`);
        if (pageCount === 1) savedSecondChanges = page.changes.map(c => c.seq);
      } else {
        assert.equal(page.nextPageToken, null);
        assert.equal(typeof page.completionToken, 'string', `${label} final page must return completionToken`);
        assert.ok(page.completionToken.length >= 16);
        finalToken = page.completionToken;
        break;
      }
      assert.ok(pageCount <= 20, `${label}: unexpected infinite pagination loop`);
    }

    assert.ok(pageCount >= (targetDeltaCount > 1000 ? 3 : 2), `${label}: expected multiple pages, got ${pageCount}`);
    assert.equal(allChanges.length, targetDeltaCount, `${label}: total collected rows must equal ${targetDeltaCount}`);
    for (let i = 0; i < allChanges.length; i++) {
      assert.equal(allChanges[i].seq, c0 + 1 + i, `${label}: seq gap or reorder at index ${i}`);
    }
    assert.ok(finalToken);

    // Lost-page idempotent replay: replaying savedSecondToken returns exact same seq slice
    if (savedSecondToken) {
      const replayed = await runner.call('board_read', { op: 'resume', itemId: 'item-r03', bindingId: 'bind-r03', pageToken: savedSecondToken }, ctxA);
      assert.equal(replayed.ok, true, `${label}: replaying valid pageToken must succeed`);
      assert.deepEqual(replayed.changes.map(c => c.seq), savedSecondChanges, `${label}: replayed page must return identical slice`);

      // Security negative checks on pageToken
      assertFailure(await runner.call('board_read', { op: 'resume', itemId: 'item-r03', bindingId: 'bind-r03', pageToken: savedSecondToken }, ctxB), `${label} cross-identity pageToken`);
      assertFailure(await runner.call('board_read', { op: 'resume', itemId: 'other-item', bindingId: 'bind-r03', pageToken: savedSecondToken }, ctxA), `${label} wrong itemId with pageToken`);
      assertFailure(await runner.call('board_read', { op: 'resume', itemId: 'item-r03', bindingId: 'other-bind', pageToken: savedSecondToken }, ctxA), `${label} wrong bindingId with pageToken`);
      assertFailure(await runner.call('board_read', { op: 'resume', itemId: 'item-r03', bindingId: 'bind-r03', pageToken: savedSecondToken, mode: 'delta' }, ctxA), `${label} extra mode param with pageToken`);
      assertFailure(await runner.call('board_read', { op: 'resume', itemId: 'item-r03', bindingId: 'bind-r03', pageToken: savedSecondToken, limit: 10 }, ctxA), `${label} extra limit param with pageToken`);
      assertFailure(await runner.call('board_read', { op: 'resume', itemId: 'item-r03', bindingId: 'bind-r03', pageToken: 'forged-token-0000' }, ctxA), `${label} forged pageToken`);

      // Cross-board token rejection
      const mOther = createM11Host(t);
      const otherRunner = mOther.spawnBackend();
      const otherCtx = mOther.ctxFor(`sess-r03-a-${targetDeltaCount}`); // same session_id, DIFFERENT board!
      await mOther.initManagedBoard(otherRunner, otherCtx);
      assertFailure(
        await otherRunner.call('board_read', { op: 'resume', itemId: 'item-r03', bindingId: 'bind-r03', pageToken: savedSecondToken }, otherCtx),
        `${label} cross-board pageToken`,
      );
    }
  }

  await runScaleCase(501, '501-changes');
  await runScaleCase(1001, '1001-changes');

  // Oversized single batch (> limit) returned whole; tiny maxBytes unable to fit one batch fails explicitly
  {
    const m = createM11Host(t);
    const runner = m.spawnBackend();
    const ctxA = m.ctxFor('sess-r03-batch');
    const board = await m.initManagedBoard(runner, ctxA);
    const c0 = board.seq;
    await m.seedBinding(board.dbPath, { bindingId: 'bind-batch', boardKey: board.boardKey, boardEpoch: 'ep-b', recordId: board.recordId });
    await m.seedCheckpoint(board.dbPath, {
      bindingId: 'bind-batch', itemId: 'item-batch', readerRef: actorIdFor(ctxA),
      boardKey: board.boardKey, boardEpoch: 'ep-b', recordId: board.recordId, confirmedSeq: c0,
    });

    // Single atomic batch of 12 elements
    const bigBatch = Array.from({ length: 12 }, (_, idx) => ({
      op: 'set', collection: 'elements', doc_id: `e5${String(idx + 1).padStart(2, '0')}`,
      data: { type: 'shape', kind: 'rect', x: 1800, y: 40 + idx * 65, w: 180, h: 52, color: 'white', text: `大批次项${idx + 1}` },
    }));
    assert.equal((await runner.call('board_write', { writes: bigBatch }, ctxA)).ok, true);

    // limit=5 < batch size 12 -> MUST return all 12 rows of the batch intact (never split a batch)
    const rWhole = await runner.call('board_read', { op: 'resume', itemId: 'item-batch', bindingId: 'bind-batch', mode: 'delta', limit: 5 }, ctxA);
    assert.equal(rWhole.ok, true, `single batch > limit must return whole batch: ${JSON.stringify(rWhole)}`);
    assert.equal(rWhole.changes.length, 12, 'batch of 12 must not be split at limit=5');
    assert.equal(rWhole.hasMore, false);

    // maxBytes too small to fit even this single batch -> MUST fail explicitly with errorCode
    const rTiny = await runner.call('board_read', { op: 'resume', itemId: 'item-batch', bindingId: 'bind-batch', mode: 'delta', maxBytes: 128 }, ctxA);
    assertFailure(rTiny, 'single batch exceeding maxBytes');
  }
});

// ===== 5. R04: Fixed Upper Bound S During Concurrent Writes, Restart Mid-Pagination & Restart After Unconfirmed Read =====

test('M11.1 R04: fixes upper bound S across concurrent writes, invalidates pageToken across backend restart, and resumes cleanly from unchanged C', async t => {
  const m = createM11Host(t);
  const runner1 = m.spawnBackend();
  const ctxA = m.ctxFor('sess-r04-alpha');
  const ctxB = m.ctxFor('sess-r04-beta');

  const board = await m.initManagedBoard(runner1, ctxA);
  const c0 = board.seq;
  await m.seedBinding(board.dbPath, { bindingId: 'bind-r04', boardKey: board.boardKey, boardEpoch: 'ep-r04', recordId: board.recordId });
  await m.seedCheckpoint(board.dbPath, {
    bindingId: 'bind-r04', itemId: 'item-r04', readerRef: actorIdFor(ctxA),
    boardKey: board.boardKey, boardEpoch: 'ep-r04', recordId: board.recordId, confirmedSeq: c0,
  });

  // Create 12 single-write changes (c0+1 .. c0+12)
  for (let i = 1; i <= 12; i++) {
    const r = await runner1.call('board_write', {
      writes: [{ op: 'set', collection: 'elements', doc_id: `e60${i}`, data: { type: 'shape', kind: 'rect', x: 1800, y: 40 + i * 60, w: 160, h: 48, color: 'white', text: `窗内${i}` } }],
    }, ctxB);
    assert.equal(r.ok, true);
  }
  const s1 = (await runner1.call('board_open', {}, ctxA)).seq;

  // Start paginated delta read with limit=4 -> fixes throughInclusive = s1
  const p1 = await runner1.call('board_read', { op: 'resume', itemId: 'item-r04', bindingId: 'bind-r04', mode: 'delta', limit: 4 }, ctxA);
  assert.equal(p1.ok, true, JSON.stringify(p1));
  assert.equal(p1.throughInclusive, s1);
  assert.equal(p1.hasMore, true);
  assertNoCompletionToken(p1, 'R04 page 1');

  // Concurrent writes arrive AFTER p1 started (s1+1 .. s1+3)
  for (let j = 1; j <= 3; j++) {
    const r = await runner1.call('board_write', {
      writes: [{ op: 'set', collection: 'elements', doc_id: `e69${j}`, data: { type: 'shape', kind: 'rect', x: 2050, y: 40 + j * 60, w: 160, h: 48, color: 'white', text: `并发新增${j}` } }],
    }, ctxB);
    assert.equal(r.ok, true);
  }
  const s2 = (await runner1.call('board_open', {}, ctxA)).seq;
  assert.equal(s2, s1 + 3);

  // Finish remaining pages on runner1 -> MUST stay pinned to throughInclusive = s1 (no leap to s2!)
  const collected = [...p1.changes];
  let cur = p1;
  while (cur.hasMore) {
    cur = await runner1.call('board_read', { op: 'resume', itemId: 'item-r04', bindingId: 'bind-r04', pageToken: cur.nextPageToken }, ctxA);
    assert.equal(cur.ok, true, JSON.stringify(cur));
    assert.equal(cur.throughInclusive, s1, 'window upper bound S must stay fixed despite concurrent writes');
    collected.push(...cur.changes);
  }
  assert.equal(collected.length, s1 - c0);
  assert.equal(collected[collected.length - 1].seq, s1);
  assert.equal(typeof cur.completionToken, 'string');

  // Simulate restart mid-pagination: get a fresh token on runner1, then switch to brand-new runner2
  const midP1 = await runner1.call('board_read', { op: 'resume', itemId: 'item-r04', bindingId: 'bind-r04', mode: 'delta', limit: 4 }, ctxA);
  assert.equal(midP1.ok, true);
  assert.equal(midP1.hasMore, true);

  const runner2 = m.spawnBackend();
  // Old pageToken from runner1 MUST be rejected after restart
  assertFailure(
    await runner2.call('board_read', { op: 'resume', itemId: 'item-r04', bindingId: 'bind-r04', pageToken: midP1.nextPageToken }, ctxA),
    'pageToken after backend restart',
  );

  // Fresh resume on runner2 starts from unchanged persisted C and now sees all 15 changes up to s2!
  const afterRestart = await runner2.call('board_read', { op: 'resume', itemId: 'item-r04', bindingId: 'bind-r04', mode: 'delta' }, ctxA);
  assert.equal(afterRestart.ok, true, `fresh resume after restart failed: ${JSON.stringify(afterRestart)}`);
  assert.equal(afterRestart.fromExclusive, c0, 'unconfirmed read before restart must keep persisted C unchanged');
  assert.equal(afterRestart.throughInclusive, s2, 'fresh read after restart must include concurrent writes');
  assert.equal(afterRestart.changes.length, s2 - c0);
  assert.equal(typeof afterRestart.completionToken, 'string');
});

// ===== 6. R05: Anomaly & Integrity Detection (No Checkpoint Default Full, Tampered History Digest, C Ahead, Log Gap, Epoch/Binding/Record Mismatch, Unhealthy Zone) =====

test('M11.1 R05: detects missing checkpoint (default full), same-seq different-content digest mismatch, C ahead, log seq gap, binding/epoch/record mismatch, and unhealthy zone without issuing completionToken', async t => {
  // Helper asserting either ok=false with errorCode OR ok=true with non-null gapReason, and ALWAYS zero completionToken
  function assertAnomalyBlocked(res, label) {
    assert.ok(res && typeof res === 'object', `${label}: response must be an object`);
    assertNoCompletionToken(res, label);
    if (res.ok) {
      assert.ok(typeof res.gapReason === 'string' && res.gapReason.trim().length > 0, `${label}: ok=true anomaly MUST report non-empty gapReason, got ${JSON.stringify(res)}`);
    } else {
      assert.equal(typeof res.errorCode, 'string', `${label}: ok=false anomaly must return errorCode, got ${JSON.stringify(res)}`);
      assert.ok(res.errorCode.trim().length > 0);
    }
  }

  // 1) Binding exists, NO checkpoint row for Reader A -> default full read-only rebuild, NO completionToken
  {
    const m = createM11Host(t);
    const runner = m.spawnBackend();
    const ctxA = m.ctxFor('sess-r05-nocp');
    const board = await m.initManagedBoard(runner, ctxA);
    await m.seedBinding(board.dbPath, { bindingId: 'bind-nocp', boardKey: board.boardKey, boardEpoch: 'ep-1', recordId: board.recordId });

    const r = await runner.call('board_read', { op: 'resume', itemId: 'item-nocp', bindingId: 'bind-nocp' }, ctxA);
    assert.equal(r.ok, true, `no-checkpoint default full should succeed read-only: ${JSON.stringify(r)}`);
    assert.ok(Array.isArray(r.docs), `no-checkpoint default should fall back to full docs, got ${JSON.stringify(r)}`);
    assertNoCompletionToken(r, 'first-time full with no checkpoint');
  }

  // 2) Same-seq different-content (history_digest mismatch at seq <= C)
  {
    const m = createM11Host(t);
    const runner = m.spawnBackend();
    const ctxA = m.ctxFor('sess-r05-digest');
    const board = await m.initManagedBoard(runner, ctxA);
    const w = await runner.call('board_write', {
      writes: [{ op: 'set', collection: 'elements', doc_id: 'e701', data: { type: 'shape', kind: 'rect', x: 1800, y: 60, w: 160, h: 56, color: 'white', text: '原始历史' } }],
    }, ctxA);
    assert.equal(w.ok, true);
    const c0 = w.seq;
    await m.seedBinding(board.dbPath, { bindingId: 'bind-dig', boardKey: board.boardKey, boardEpoch: 'ep-1', recordId: board.recordId });
    await m.seedCheckpoint(board.dbPath, {
      bindingId: 'bind-dig', itemId: 'item-dig', readerRef: actorIdFor(ctxA),
      boardKey: board.boardKey, boardEpoch: 'ep-1', recordId: board.recordId, confirmedSeq: c0,
    });
    // Tamper historical row data at seq=c0 without changing seq -> same-seq different-content!
    await m.dbExec(board.dbPath, 'UPDATE board_changes SET data = ? WHERE seq = ?', [
      JSON.stringify({ type: 'shape', kind: 'rect', x: 1800, y: 60, w: 160, h: 56, color: 'white', text: '同号异文篡改' }),
      c0,
    ]);
    const r = await runner.call('board_read', { op: 'resume', itemId: 'item-dig', bindingId: 'bind-dig', mode: 'delta' }, ctxA);
    assertAnomalyBlocked(r, 'same-seq different-content (history_digest mismatch)');
  }

  // 3) confirmed_seq ahead of board head (C > S)
  {
    const m = createM11Host(t);
    const runner = m.spawnBackend();
    const ctxA = m.ctxFor('sess-r05-ahead');
    const board = await m.initManagedBoard(runner, ctxA);
    await m.seedBinding(board.dbPath, { bindingId: 'bind-ahead', boardKey: board.boardKey, boardEpoch: 'ep-1', recordId: board.recordId });
    await m.seedCheckpoint(board.dbPath, {
      bindingId: 'bind-ahead', itemId: 'item-ahead', readerRef: actorIdFor(ctxA),
      boardKey: board.boardKey, boardEpoch: 'ep-1', recordId: board.recordId,
      confirmedSeq: board.seq + 10, historyDigest: '0'.repeat(64),
    });
    const r = await runner.call('board_read', { op: 'resume', itemId: 'item-ahead', bindingId: 'bind-ahead', mode: 'delta' }, ctxA);
    assertAnomalyBlocked(r, 'confirmed_seq ahead of board head');
  }

  // 4) Log sequence gap in (C, S]
  {
    const m = createM11Host(t);
    const runner = m.spawnBackend();
    const ctxA = m.ctxFor('sess-r05-gap');
    const board = await m.initManagedBoard(runner, ctxA);
    const c0 = board.seq;
    await m.seedBinding(board.dbPath, { bindingId: 'bind-gap', boardKey: board.boardKey, boardEpoch: 'ep-1', recordId: board.recordId });
    await m.seedCheckpoint(board.dbPath, {
      bindingId: 'bind-gap', itemId: 'item-gap', readerRef: actorIdFor(ctxA),
      boardKey: board.boardKey, boardEpoch: 'ep-1', recordId: board.recordId, confirmedSeq: c0,
    });
    for (let i = 1; i <= 3; i++) {
      assert.equal((await runner.call('board_write', {
        writes: [{ op: 'set', collection: 'elements', doc_id: `e71${i}`, data: { type: 'shape', kind: 'rect', x: 1800, y: 60 * i, w: 150, h: 48, color: 'white', text: `日志${i}` } }],
      }, ctxA)).ok, true);
    }
    // Delete middle row c0+2 to simulate a log seq gap
    await m.dbExec(board.dbPath, 'DELETE FROM board_changes WHERE seq = ?', [c0 + 2]);
    const r = await runner.call('board_read', { op: 'resume', itemId: 'item-gap', bindingId: 'bind-gap', mode: 'delta' }, ctxA);
    assertAnomalyBlocked(r, 'log sequence gap');
  }

  // 5) board_epoch mismatch between binding and checkpoint
  {
    const m = createM11Host(t);
    const runner = m.spawnBackend();
    const ctxA = m.ctxFor('sess-r05-epoch');
    const board = await m.initManagedBoard(runner, ctxA);
    await m.seedBinding(board.dbPath, { bindingId: 'bind-ep', boardKey: board.boardKey, boardEpoch: 'ep-new', recordId: board.recordId });
    await m.seedCheckpoint(board.dbPath, {
      bindingId: 'bind-ep', itemId: 'item-ep', readerRef: actorIdFor(ctxA),
      boardKey: board.boardKey, boardEpoch: 'ep-old', recordId: board.recordId, confirmedSeq: board.seq,
    });
    const r = await runner.call('board_read', { op: 'resume', itemId: 'item-ep', bindingId: 'bind-ep', mode: 'delta' }, ctxA);
    assertAnomalyBlocked(r, 'board_epoch mismatch');
  }

  // 6) Binding board_key or record_id mismatch against actual managed progress zone
  {
    const m = createM11Host(t);
    const runner = m.spawnBackend();
    const ctxA = m.ctxFor('sess-r05-bind');
    const board = await m.initManagedBoard(runner, ctxA);

    await m.seedBinding(board.dbPath, { bindingId: 'bind-badkey', boardKey: '0000000000000000', boardEpoch: 'ep-1', recordId: board.recordId });
    await m.seedCheckpoint(board.dbPath, {
      bindingId: 'bind-badkey', itemId: 'item-bk', readerRef: actorIdFor(ctxA),
      boardKey: '0000000000000000', boardEpoch: 'ep-1', recordId: board.recordId, confirmedSeq: board.seq,
    });
    assertAnomalyBlocked(
      await runner.call('board_read', { op: 'resume', itemId: 'item-bk', bindingId: 'bind-badkey', mode: 'delta' }, ctxA),
      'binding board_key mismatch',
    );

    await m.seedBinding(board.dbPath, { bindingId: 'bind-badrec', boardKey: board.boardKey, boardEpoch: 'ep-1', recordId: board.targets.conclusionId });
    await m.seedCheckpoint(board.dbPath, {
      bindingId: 'bind-badrec', itemId: 'item-br', readerRef: actorIdFor(ctxA),
      boardKey: board.boardKey, boardEpoch: 'ep-1', recordId: board.targets.conclusionId, confirmedSeq: board.seq,
    });
    assertAnomalyBlocked(
      await runner.call('board_read', { op: 'resume', itemId: 'item-br', bindingId: 'bind-badrec', mode: 'delta' }, ctxA),
      'binding record_id mismatch',
    );
  }

  // 7) Unhealthy managed progress zone (manual user edit -> progressHealth.status === 'modified') blocks trusted delta completion
  {
    const m = createM11Host(t);
    const runner = m.spawnBackend();
    const ctxA = m.ctxFor('sess-r05-health');
    const ctxUser = m.ctxFor('sess-r05-user');
    const board = await m.initManagedBoard(runner, ctxA);
    const c0 = board.seq;
    await m.seedBinding(board.dbPath, { bindingId: 'bind-hlth', boardKey: board.boardKey, boardEpoch: 'ep-1', recordId: board.recordId });
    await m.seedCheckpoint(board.dbPath, {
      bindingId: 'bind-hlth', itemId: 'item-hlth', readerRef: actorIdFor(ctxA),
      boardKey: board.boardKey, boardEpoch: 'ep-1', recordId: board.recordId, confirmedSeq: c0,
    });

    const editRes = await runner.call('board_page_commit', {
      expectedSession: 'sess-r05-user',
      writes: [{ op: 'update', collection: 'elements', doc_id: board.targets.conclusionId, if_version: 1, data: { text: '用户手改导致进度区不健康' } }],
    }, ctxUser);
    assert.equal(editRes.ok, true);

    const r = await runner.call('board_read', { op: 'resume', itemId: 'item-hlth', bindingId: 'bind-hlth', mode: 'delta' }, ctxA);
    assertAnomalyBlocked(r, 'unhealthy managed progress zone');
  }
});

// ===== 7. Additional M11.1 Guards: Mid-Full Binding/Generation Drift, Post-Tamper Final Page Replay, and 4 KiB Small-Page Budget =====

test('M11.1 Guard A: mid-full pagination binding epoch or checkpoint generation change invalidates continuation pageToken', async t => {
  const m = createM11Host(t);
  const runner = m.spawnBackend();
  const ctxA = m.ctxFor('sess-guard-full');
  const board = await m.initManagedBoard(runner, ctxA);

  await m.seedBinding(board.dbPath, { bindingId: 'bind-gf', boardKey: board.boardKey, boardEpoch: 'ep-1', recordId: board.recordId });
  await m.seedCheckpoint(board.dbPath, {
    bindingId: 'bind-gf', itemId: 'item-gf', readerRef: actorIdFor(ctxA),
    boardKey: board.boardKey, boardEpoch: 'ep-1', recordId: board.recordId,
    generation: 1, revision: 1, confirmedSeq: board.seq,
  });

  // Case 1: change resume_binding.board_epoch mid-full pagination
  const p1a = await runner.call('board_read', { op: 'resume', itemId: 'item-gf', bindingId: 'bind-gf', mode: 'full', limit: 4 }, ctxA);
  assert.equal(p1a.ok, true, `full page 1 failed: ${JSON.stringify(p1a)}`);
  assert.equal(p1a.hasMore, true, '15+ elements with limit=4 must paginate');
  assert.equal(typeof p1a.nextPageToken, 'string');

  await m.dbExec(board.dbPath, 'UPDATE resume_binding SET board_epoch = ? WHERE binding_id = ?', ['ep-2', 'bind-gf']);
  const p2a = await runner.call('board_read', { op: 'resume', itemId: 'item-gf', bindingId: 'bind-gf', pageToken: p1a.nextPageToken }, ctxA);
  assertFailure(p2a, 'full continuation after binding epoch changed');
  assertNoCompletionToken(p2a, 'full continuation after binding epoch changed');

  // Align epoch back and test Case 2: increment checkpoint generation mid-full pagination
  await m.dbExec(board.dbPath, 'UPDATE resume_checkpoint SET board_epoch = ? WHERE binding_id = ?', ['ep-2', 'bind-gf']);
  const p1b = await runner.call('board_read', { op: 'resume', itemId: 'item-gf', bindingId: 'bind-gf', mode: 'full', limit: 4 }, ctxA);
  assert.equal(p1b.ok, true, `full page 1 (epoch 2) failed: ${JSON.stringify(p1b)}`);
  assert.equal(p1b.hasMore, true);

  await m.dbExec(board.dbPath, 'UPDATE resume_checkpoint SET generation = generation + 1 WHERE binding_id = ? AND item_id = ?', ['bind-gf', 'item-gf']);
  const p2b = await runner.call('board_read', { op: 'resume', itemId: 'item-gf', bindingId: 'bind-gf', pageToken: p1b.nextPageToken }, ctxA);
  assertFailure(p2b, 'full continuation after checkpoint generation changed');
  assertNoCompletionToken(p2b, 'full continuation after checkpoint generation changed');
});

test('M11.1 Guard B: replaying final delta pageToken after early-log same-seq tampering MUST NOT re-issue trusted completionToken', async t => {
  const m = createM11Host(t);
  const runner = m.spawnBackend();
  const ctxA = m.ctxFor('sess-guard-replay');
  const board = await m.initManagedBoard(runner, ctxA);

  const earlyWrite = await runner.call('board_write', {
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e800', data: { type: 'shape', kind: 'rect', x: 1800, y: 60, w: 160, h: 56, color: 'white', text: '早期已确认内容' } }],
  }, ctxA);
  assert.equal(earlyWrite.ok, true);
  const c0 = earlyWrite.seq;

  await m.seedBinding(board.dbPath, { bindingId: 'bind-gr', boardKey: board.boardKey, boardEpoch: 'ep-1', recordId: board.recordId });
  await m.seedCheckpoint(board.dbPath, {
    bindingId: 'bind-gr', itemId: 'item-gr', readerRef: actorIdFor(ctxA),
    boardKey: board.boardKey, boardEpoch: 'ep-1', recordId: board.recordId, confirmedSeq: c0,
  });

  // Add 8 single-write changes so limit=4 yields exactly 2 pages
  for (let i = 1; i <= 8; i++) {
    assert.equal((await runner.call('board_write', {
      writes: [{ op: 'set', collection: 'elements', doc_id: `e81${i}`, data: { type: 'shape', kind: 'rect', x: 1800, y: 120 + i * 55, w: 160, h: 48, color: 'white', text: `增量${i}` } }],
    }, ctxA)).ok, true);
  }

  const dp1 = await runner.call('board_read', { op: 'resume', itemId: 'item-gr', bindingId: 'bind-gr', mode: 'delta', limit: 4 }, ctxA);
  assert.equal(dp1.ok, true);
  assert.equal(dp1.hasMore, true);
  const finalPageToken = dp1.nextPageToken;
  const dp2 = await runner.call('board_read', { op: 'resume', itemId: 'item-gr', bindingId: 'bind-gr', pageToken: finalPageToken }, ctxA);
  assert.equal(dp2.ok, true);
  assert.equal(dp2.hasMore, false);
  assert.equal(typeof dp2.completionToken, 'string', 'initial final page before tampering should return completionToken');

  // Now tamper historical row at seq = c0 (same-seq different-content!)
  await m.dbExec(board.dbPath, 'UPDATE board_changes SET data = ? WHERE seq = ?', [
    JSON.stringify({ type: 'shape', kind: 'rect', x: 1800, y: 60, w: 160, h: 56, color: 'white', text: '事后同号篡改' }),
    c0,
  ]);

  // Replaying finalPageToken MUST NOT re-issue a trusted completionToken!
  const replayedFinal = await runner.call('board_read', { op: 'resume', itemId: 'item-gr', bindingId: 'bind-gr', pageToken: finalPageToken }, ctxA);
  assertNoCompletionToken(replayedFinal, 'replayed final page after early-log tamper');
  if (replayedFinal.ok) {
    assert.ok(typeof replayedFinal.gapReason === 'string' && replayedFinal.gapReason.trim().length > 0,
      `replayed final page after tamper must fail or report gapReason, got ${JSON.stringify(replayedFinal)}`);
  } else {
    assertFailure(replayedFinal, 'replayed final page after tamper');
  }
});

test('M11.1 Guard C: legal 4 KiB small-page budget stays within 4096 bytes per page and rejects oversized single batch explicitly', async t => {
  const m = createM11Host(t);
  const runner = m.spawnBackend();
  const ctxA = m.ctxFor('sess-guard-4k');
  const board = await m.initManagedBoard(runner, ctxA);
  const c0 = board.seq;

  await m.seedBinding(board.dbPath, { bindingId: 'bind-4k', boardKey: board.boardKey, boardEpoch: 'ep-1', recordId: board.recordId });
  await m.seedCheckpoint(board.dbPath, {
    bindingId: 'bind-4k', itemId: 'item-4k', readerRef: actorIdFor(ctxA),
    boardKey: board.boardKey, boardEpoch: 'ep-1', recordId: board.recordId, confirmedSeq: c0,
  });

  // Write 6 separate small-to-medium batches (~700 bytes each) -> each fits inside 4096 bytes, total > 4096 bytes
  for (let i = 1; i <= 6; i++) {
    assert.equal((await runner.call('board_write', {
      writes: [{
        op: 'set', collection: 'elements', doc_id: `e85${i}`,
        data: { type: 'text', x: 1800, y: 60 * i, wrap: 400, text: `第${i}条：` + '甲'.repeat(160) },
      }],
    }, ctxA)).ok, true);
  }

  let cur = await runner.call('board_read', { op: 'resume', itemId: 'item-4k', bindingId: 'bind-4k', mode: 'delta', maxBytes: 4096 }, ctxA);
  let pages = 0;
  const seenSeqs = [];
  while (true) {
    pages += 1;
    assert.equal(cur.ok, true, `4 KiB page ${pages} failed: ${JSON.stringify(cur)}`);
    const wireBytes = Buffer.byteLength(JSON.stringify(cur), 'utf8');
    assert.ok(wireBytes <= 4096, `4 KiB page ${pages} exceeded maxBytes=4096 (actual ${wireBytes} bytes)`);
    seenSeqs.push(...cur.changes.map(c => c.seq));
    if (!cur.hasMore) break;
    cur = await runner.call('board_read', { op: 'resume', itemId: 'item-4k', bindingId: 'bind-4k', pageToken: cur.nextPageToken }, ctxA);
    assert.ok(pages <= 12, 'unexpected pagination loop under 4 KiB budget');
  }
  assert.ok(pages >= 2, `6 ~700B items under 4 KiB budget should span multiple pages (got ${pages})`);
  assert.equal(seenSeqs.length, 6);

  // Now add a single atomic batch whose total payload exceeds 4096 bytes -> maxBytes=4096 MUST reject cleanly (never overflow!)
  const bigText = '乙'.repeat(1800); // > 5400 UTF-8 bytes in a single element
  const bigW = await runner.call('board_write', {
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e899', data: { type: 'text', x: 1800, y: 600, wrap: 400, text: bigText } }],
  }, ctxA);
  assert.equal(bigW.ok, true);

  const overRes = await runner.call('board_read', { op: 'resume', itemId: 'item-4k', bindingId: 'bind-4k', mode: 'delta', maxBytes: 4096 }, ctxA);
  let probe = overRes;
  let hitFailure = false;
  for (let guard = 0; guard < 12; guard++) {
    if (!probe.ok) {
      assertFailure(probe, 'single batch exceeding 4096 maxBytes');
      hitFailure = true;
      break;
    }
    const bytes = Buffer.byteLength(JSON.stringify(probe), 'utf8');
    assert.ok(bytes <= 4096, `response silently exceeded maxBytes=4096 (actual ${bytes} bytes)`);
    if (!probe.hasMore) break;
    probe = await runner.call('board_read', { op: 'resume', itemId: 'item-4k', bindingId: 'bind-4k', pageToken: probe.nextPageToken }, ctxA);
  }
  assert.equal(hitFailure, true, 'oversized single batch (>4096B) MUST fail explicitly under maxBytes=4096');
});
