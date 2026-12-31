'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const vm = require('node:vm');

const { createBoardBackend } = require('../main.js');
const { createFakeHost } = require('../../work/agy-preview/fake-host.cjs');

const BOARD_HTML_PATH = path.join(__dirname, '../ui/board.html');
const GHOST_JSON_PATH = path.join(__dirname, '../ghost.json');

const sha256Buf = buf => crypto.createHash('sha256').update(buf).digest('hex');

// Minimal spec-compliant PNG generator (supports arbitrary dimensions and padding via tEXt chunk)
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makePng(width, height, { extraBytes = 0, omitIend = false } = {}) {
  const sig = Buffer.from('89504e470d0a1a0a', 'hex');
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  // Tiny valid scanline buffer (for header-only or real small images, cap raw allocation)
  const rawW = Math.min(width, 64);
  const rawH = Math.min(height, 64);
  const raw = Buffer.alloc(rawH * (1 + rawW * 3), 0x42);
  for (let y = 0; y < rawH; y++) raw[y * (1 + rawW * 3)] = 0;
  const idat = zlib.deflateSync(raw);
  const chunks = [sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat)];
  if (extraBytes > 0) {
    const pad = Buffer.alloc(extraBytes, 0x61);
    chunks.push(pngChunk('tEXt', Buffer.concat([Buffer.from('pad\0', 'ascii'), pad])));
  }
  if (!omitIend) chunks.push(pngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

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
    const callId = `v010-${++seqN}`;
    fake.activeCalls?.add(callId);
    return backend.handle({ tool, callId, args: { ...args, session_context: ctx } });
  };

  const progressInput = (boardKey, expectedSeq, overrides = {}) => ({
    boardKey,
    expectedSeq,
    project: '演示项目',
    goal: '完成 0.10.0 核心体验升级',
    specVersion: 'r4.0',
    stage: '分批做',
    conclusion: '前后端与整板导出完成',
    nextStep: '执行回归并验收',
    owner: 'AGY',
    pending: '无',
    verifiedVersion: '0.10.0',
    verifiedScope: '离线回归测试',
    evidence: 'ev-v010-1',
    ...overrides,
  });

  return { fake, backend, ctxFor, call, progressInput };
}

// Helper to extract top-level 2-space-indented function bodies from plugin/ui/board.html script
function extractBoardFunctions(fnNames) {
  const html = fs.readFileSync(BOARD_HTML_PATH, 'utf8');
  const scriptMatches = [...html.matchAll(/<script(?:\s+type="([^"]+)")?>([\s\S]*?)<\/script>/g)];
  const mainScript = scriptMatches.find(([, type]) => !type || type === 'module' || type === 'text/javascript')?.[2];
  assert.ok(mainScript, 'board.html main script not found');
  const extracted = [];
  for (const name of fnNames) {
    const re = new RegExp(`\\n  (?:async\\s+)?function\\s+${name}\\([\\s\\S]*?\\n  \\}(?=\\r?\\n)`);
    const m = re.exec(mainScript);
    assert.ok(m, `function ${name} not found in board.html`);
    extracted.push(m[0].trim());
  }
  return extracted.join('\n\n');
}

test('0.10.0 manifest & board.html JS syntax integrity', () => {
  const manifest = JSON.parse(fs.readFileSync(GHOST_JSON_PATH, 'utf8'));
  assert.equal(manifest.version, '0.23.0');
  const readTool = manifest.tools.find(tool => tool.name === 'board_read');
  assert.ok(readTool.parameters.properties.op.enum.includes('handoff'));
  const progressTool = manifest.tools.find(tool => tool.name === 'board_progress');
  assert.equal(progressTool.parameters.properties.acceptCurrent.type, 'boolean');

  const html = fs.readFileSync(BOARD_HTML_PATH, 'utf8');
  const scripts = [...html.matchAll(/<script(?:\s+type="([^"]+)")?>([\s\S]*?)<\/script>/g)];
  let checked = 0;
  for (const [, type, body] of scripts) {
    if (type && type !== 'module' && type !== 'text/javascript') continue;
    new Function(body.replace(/\bimport\s+[^;]+;/g, ''));
    checked++;
  }
  assert.equal(checked, 1);
  // Required UI controls & CSP-safe export / narrow-screen menu rules present
  assert.ok(html.includes('id="progress-candidates-popover"'));
  assert.ok(html.includes('id="export-png-dialog"'));
  assert.ok(html.includes('dataset.zoomAction') && html.includes('回到当前进度') && html.includes('导出整板 PNG'));
  assert.ok(html.includes('待我处理'));
  assert.ok(html.includes('comment-missing-target-banner'));
  // CSP img-src 'self' data: red line — export preview MUST NEVER use blob: URLs
  assert.equal(html.includes('URL.createObjectURL'), false, 'board.html must not use URL.createObjectURL (blocked by host CSP img-src self data:)');
  assert.ok(html.includes('buildExportPreviewDataUrl'));
  assert.ok(html.includes('decodePreviewImageInElement'));
  assert.ok(html.includes('#export-png-dialog, #export-png-backdrop, #progress-candidates-popover'));
  // #zoom-menu & 420px narrow screen scroll / clamp rules
  assert.match(html, /#zoom-menu\s*\{[\s\S]*?overflow-y:\s*auto/);
  assert.match(html, /@media\s*\(max-width:\s*559px\)[\s\S]*?#zoom-menu\s*\{[\s\S]*?max-height:/);
});

test('Item 3: progressHealth across all 7 states in board_open, outline, and handoff', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const ctxUser = env.ctxFor('sess-user');

  // 1. none (empty board)
  const openEmpty = await env.call('board_open', {}, ctxA);
  assert.equal(openEmpty.progressHealth.status, 'none');
  const outEmpty = await env.call('board_read', { op: 'outline' }, ctxA);
  assert.equal(outEmpty.progressHealth.status, 'none');

  // 2. unmanaged (single manually created 当前记录 without board/progress metadata)
  const w1 = await env.call('board_write', {
    writes: [{
      op: 'set', collection: 'elements', doc_id: 'e1',
      data: { type: 'text', x: 100, y: 100, wrap: 400, size: 'body', text: '**当前记录**\n阶段：分批做\n结论：手工草稿' },
    }],
  }, ctxA);
  assert.equal(w1.ok, true);
  const openUnmanaged = await env.call('board_open', {}, ctxA);
  assert.equal(openUnmanaged.progressHealth.status, 'unmanaged');
  assert.equal(openUnmanaged.progressHealth.recordId, 'e1');

  // 3. ambiguous (second unmanaged 当前记录)
  const w2 = await env.call('board_write', {
    writes: [{
      op: 'set', collection: 'elements', doc_id: 'e2',
      data: { type: 'text', x: 600, y: 100, wrap: 400, size: 'body', text: '**当前记录**\n阶段：收尾\n结论：另一份草稿' },
    }],
  }, ctxA);
  assert.equal(w2.ok, true);
  const openAmb = await env.call('board_open', {}, ctxA);
  assert.equal(openAmb.progressHealth.status, 'ambiguous');

  // Clean board for managed lifecycle
  const del12 = await env.call('board_write', {
    writes: [
      { op: 'delete', collection: 'elements', doc_id: 'e1', if_version: 1 },
      { op: 'delete', collection: 'elements', doc_id: 'e2', if_version: 1 },
    ],
  }, ctxA);
  assert.equal(del12.ok, true);

  // 4. ok (created via board_progress)
  const created = await env.call('board_progress', env.progressInput(openEmpty.boardKey, del12.seq), ctxA);
  assert.equal(created.ok, true, JSON.stringify(created));
  const openOk = await env.call('board_open', {}, ctxA);
  assert.equal(openOk.progressHealth.status, 'ok');
  assert.equal(openOk.progressHealth.recordId, created.targets.recordId);

  // 5. modified (user hand-edits conclusion block)
  const conclDoc = (await env.call('board_read', { op: 'get', collection: 'elements', doc_id: created.targets.conclusionId }, ctxA)).docs[0];
  const userEdit = await env.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [{
      op: 'update', collection: 'elements', doc_id: created.targets.conclusionId,
      if_version: conclDoc.version,
      data: { text: '用户手工补充的最新结论' },
    }],
  }, ctxUser);
  assert.equal(userEdit.ok, true, JSON.stringify(userEdit));
  const openMod = await env.call('board_open', {}, ctxA);
  assert.equal(openMod.progressHealth.status, 'modified');
  assert.equal(openMod.progressHealth.recordId, created.targets.recordId);

  // 6. locked (user locks title block)
  const titleDoc = (await env.call('board_read', { op: 'get', collection: 'elements', doc_id: created.targets.titleId }, ctxA)).docs[0];
  const userLock = await env.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [{
      op: 'update', collection: 'elements', doc_id: created.targets.titleId,
      if_version: titleDoc.version,
      data: { locked: true },
    }],
  }, ctxUser);
  assert.equal(userLock.ok, true, JSON.stringify(userLock));
  const openLocked = await env.call('board_open', {}, ctxA);
  assert.equal(openLocked.progressHealth.status, 'locked');

  // Unlock and delete decision block -> 7. missing
  const userUnlock = await env.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [{
      op: 'update', collection: 'elements', doc_id: created.targets.titleId,
      if_version: titleDoc.version + 1,
      data: { locked: false },
    }],
  }, ctxUser);
  assert.equal(userUnlock.ok, true);
  const decDoc = (await env.call('board_read', { op: 'get', collection: 'elements', doc_id: created.targets.decisionId }, ctxA)).docs[0];
  const userDel = await env.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [{
      op: 'delete', collection: 'elements', doc_id: created.targets.decisionId,
      if_version: decDoc.version,
    }],
  }, ctxUser);
  assert.equal(userDel.ok, true);
  const openMissing = await env.call('board_open', {}, ctxA);
  assert.equal(openMissing.progressHealth.status, 'missing');
});

test('Item 3: board_read handoff is read-only, never consumes changes cursor, separates actionable/discussions, and respects 16 KiB budget', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const ctxB = env.ctxFor('sess-b');
  const ctxUser = env.ctxFor('sess-user');

  const opened = await env.call('board_open', {}, ctxA);
  const created = await env.call('board_progress', env.progressInput(opened.boardKey, 0), ctxA);
  assert.equal(created.ok, true);

  // Add a target element e90 and a soon-to-be-deleted element e91
  const wEls = await env.call('board_write', {
    writes: [
      { op: 'set', collection: 'elements', doc_id: 'e90', data: { type: 'shape', kind: 'rounded', x: 900, y: 100, w: 180, h: 70, color: 'blue', text: '目标块' } },
      { op: 'set', collection: 'elements', doc_id: 'e91', data: { type: 'shape', kind: 'rounded', x: 900, y: 220, w: 180, h: 70, color: 'white', text: '待删除块' } },
    ],
  }, ctxA);
  assert.equal(wEls.ok, true);

  // Establish changes cursor for sess-a BEFORE user changes
  const chBefore = await env.call('board_read', { op: 'changes' }, ctxA);
  assert.equal(chBefore.ok, true);
  const cursorSeqBefore = chBefore.seq;

  // User adds via real board_page_comment:
  // (c1) delivered awaiting_agent on e90, (c2) undelivered discussion on e90, (c3) delivered on e91 then deletes e91
  const c1 = await env.call('board_page_comment', { expectedSession: 'sess-user', action: 'create', on: 'e90', at: { x: 920, y: 120 }, text: '请把 e90 改成绿色' }, ctxUser);
  assert.equal(c1.ok, true, JSON.stringify(c1));
  const c1Send = await env.call('board_page_comment', { expectedSession: 'sess-user', action: 'sent', thread_id: c1.thread_id }, ctxUser);
  assert.equal(c1Send.ok, true, JSON.stringify(c1Send));

  const c2 = await env.call('board_page_comment', { expectedSession: 'sess-user', action: 'create', on: 'e90', at: { x: 940, y: 140 }, text: '先记一下自己的想法，暂不发给 agent' }, ctxUser);
  assert.equal(c2.ok, true, JSON.stringify(c2));

  const c3 = await env.call('board_page_comment', { expectedSession: 'sess-user', action: 'create', on: 'e91', at: { x: 920, y: 240 }, text: '这个块稍后删掉' }, ctxUser);
  assert.equal(c3.ok, true, JSON.stringify(c3));
  const c3Send = await env.call('board_page_comment', { expectedSession: 'sess-user', action: 'sent', thread_id: c3.thread_id }, ctxUser);
  assert.equal(c3Send.ok, true, JSON.stringify(c3Send));

  const wDel91 = await env.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [{ op: 'delete', collection: 'elements', doc_id: 'e91', if_version: 1 }],
  }, ctxUser);
  assert.equal(wDel91.ok, true, JSON.stringify(wDel91));
  const wComm = wDel91;

  // Call handoff from BOTH sess-a and sess-b
  const h1 = await env.call('board_read', { op: 'handoff' }, ctxA);
  assert.equal(h1.ok, true, JSON.stringify(h1));
  assert.equal(h1.op, 'handoff');
  assert.equal(h1.readOnly, true);
  assert.equal(h1.seq, wComm.seq);
  assert.equal(h1.boardKey, opened.boardKey);
  assert.equal(h1.progressHealth.status, 'ok');
  assert.equal(h1.current.recordId, created.targets.recordId);
  assert.equal(h1.current.source, 'bound');
  assert.equal(h1.current.conclusion.id, created.targets.conclusionId);

  // Actionable vs discussions separation
  const actIds = h1.comments.actionable.map(i => i.threadId);
  const discIds = h1.comments.discussions.map(i => i.threadId);
  assert.ok(actIds.includes('c1'), 'c1 must be actionable');
  assert.ok(actIds.includes('c3'), 'c3 must be actionable');
  assert.ok(discIds.includes('c2'), 'c2 undelivered must stay in discussions');
  assert.ok(!actIds.includes('c2'), 'c2 undelivered must not enter actionable');
  const c1Item = h1.comments.actionable.find(i => i.threadId === 'c1');
  assert.equal(c1Item.delivered, true);
  assert.ok(c1Item.reasons.includes('awaiting_agent'));
  const c3Item = h1.comments.actionable.find(i => i.threadId === 'c3');
  assert.equal(c3Item.target.missing, true);

  // Verify userChanges captured without advancing changes cursor!
  assert.ok(h1.userChanges.total >= 4);
  const chAfter = await env.call('board_read', { op: 'changes' }, ctxA);
  assert.equal(chAfter.ok, true);
  assert.ok(chAfter.changes.length >= 4, 'handoff must NOT have consumed changes cursor');
  assert.ok(chAfter.changes.some(c => c.doc_id === 'c1'));
  assert.equal(chAfter.changes[0].seq > cursorSeqBefore, true);

  // Verify 16 KiB default budget & truncation when many comments exist
  for (let i = 10; i < 60; i++) {
    const cr = await env.call('board_page_comment', {
      expectedSession: 'sess-user', action: 'create', on: 'e90', at: { x: 920 + i, y: 120 },
      text: `第 ${i} 条很长的测试评论内容：${'验证截断与字节上限 '.repeat(22)}`,
    }, ctxUser);
    assert.equal(cr.ok, true, JSON.stringify(cr));
    const sm = await env.call('board_page_comment', {
      expectedSession: 'sess-user', action: 'sent', thread_id: cr.thread_id,
    }, ctxUser);
    assert.equal(sm.ok, true, JSON.stringify(sm));
  }

  const hBudget = await env.call('board_read', { op: 'handoff' }, ctxB);
  assert.equal(hBudget.ok, true);
  const bytes = Buffer.byteLength(JSON.stringify(hBudget), 'utf8');
  assert.ok(bytes <= 16 * 1024, `default handoff exceeded 16 KiB: ${bytes}`);
  assert.equal(hBudget.truncated, true);
  assert.ok(hBudget.omitted);
  assert.ok(hBudget.continue.handoff);
});

test('Item 3: board_progress acceptCurrent dryRun, apply (zero element mutation), revert, and rejections', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const ctxUser = env.ctxFor('sess-user');

  const opened = await env.call('board_open', {}, ctxA);
  const created = await env.call('board_progress', env.progressInput(opened.boardKey, 0), ctxA);
  assert.equal(created.ok, true);

  // User hand-edits conclusion & pending decision block
  const conclBefore = (await env.call('board_read', { op: 'get', collection: 'elements', doc_id: created.targets.conclusionId }, ctxA)).docs[0];
  const decBefore = (await env.call('board_read', { op: 'get', collection: 'elements', doc_id: created.targets.decisionId }, ctxA)).docs[0];
  const userEdit = await env.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [
      { op: 'update', collection: 'elements', doc_id: created.targets.conclusionId, if_version: conclBefore.version, data: { text: '用户改写的结论' } },
      { op: 'update', collection: 'elements', doc_id: created.targets.decisionId, if_version: decBefore.version, data: { text: '**要你定的**\n确认发布窗口', color: 'yellow' } },
    ],
  }, ctxUser);
  assert.equal(userEdit.ok, true, JSON.stringify(userEdit));
  assert.equal((await env.call('board_open', {}, ctxA)).progressHealth.status, 'modified');

  // Normal board_progress update is rejected due to hand edit
  const blockedUpd = await env.call('board_progress', env.progressInput(opened.boardKey, userEdit.seq, { conclusion: '想直接覆盖' }), ctxA);
  assert.equal(blockedUpd.ok, false);
  assert.equal(blockedUpd.errorCode, 'USER_EDIT_CONFLICT');

  // acceptCurrent dryRun shows exact diff + previewToken without mutating seq
  const preview = await env.call('board_progress', {
    boardKey: opened.boardKey,
    expectedSeq: userEdit.seq,
    adoptRecordId: created.targets.recordId,
    acceptCurrent: true,
    dryRun: true,
  }, ctxA);
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(preview.dryRun, true);
  assert.equal(preview.action, 'accept');
  assert.equal(preview.diff.length, 2);
  assert.match(preview.previewToken, /^pv1-[a-f0-9]{64}$/);
  assert.equal((await env.call('board_open', {}, ctxA)).seq, userEdit.seq);

  // Reject missing previewToken when there are pending diffs
  const noTok = await env.call('board_progress', {
    boardKey: opened.boardKey,
    expectedSeq: userEdit.seq,
    adoptRecordId: created.targets.recordId,
    acceptCurrent: true,
  }, ctxA);
  assert.equal(noTok.ok, false);
  assert.equal(noTok.errorCode, 'PROGRESS_PREVIEW_REQUIRED');

  // Reject stale expectedSeq
  const stale = await env.call('board_progress', {
    boardKey: opened.boardKey,
    expectedSeq: userEdit.seq - 1,
    adoptRecordId: created.targets.recordId,
    acceptCurrent: true,
    previewToken: preview.previewToken,
  }, ctxA);
  assert.equal(stale.ok, false);
  assert.equal(stale.errorCode, 'SEQ_CONFLICT');

  // Reject wrong adoptRecordId
  const wrongRec = await env.call('board_progress', {
    boardKey: opened.boardKey,
    expectedSeq: userEdit.seq,
    adoptRecordId: 'e999',
    acceptCurrent: true,
    previewToken: preview.previewToken,
  }, ctxA);
  assert.equal(wrongRec.ok, false);
  assert.equal(wrongRec.errorCode, 'PROGRESS_ALREADY_BOUND');

  // Snapshot all element docs & versions BEFORE acceptCurrent
  const elementsBefore = (await env.call('board_read', { op: 'list', collection: 'elements' }, ctxA)).docs;

  // Apply acceptCurrent: true with matching expectedSeq + previewToken
  const accepted = await env.call('board_progress', {
    boardKey: opened.boardKey,
    expectedSeq: userEdit.seq,
    adoptRecordId: created.targets.recordId,
    acceptCurrent: true,
    previewToken: preview.previewToken,
  }, ctxA);
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.action, 'accept');
  assert.deepEqual(accepted.changed, []);
  assert.equal(accepted.mdSync, 'skipped');
  assert.equal(accepted.accepted.length, 2);

  // Verify ZERO canvas elements changed (exact versions & data preserved!)
  const elementsAfter = (await env.call('board_read', { op: 'list', collection: 'elements' }, ctxA)).docs;
  assert.deepEqual(elementsAfter, elementsBefore);
  assert.equal((await env.call('board_open', {}, ctxA)).progressHealth.status, 'ok');

  // No-op acceptCurrent when already ok does NOT require previewToken
  const noopRes = await env.call('board_progress', {
    boardKey: opened.boardKey,
    expectedSeq: accepted.seq,
    adoptRecordId: created.targets.recordId,
    acceptCurrent: true,
  }, ctxA);
  assert.equal(noopRes.ok, true, JSON.stringify(noopRes));
  assert.equal(noopRes.action, 'noop');

  // Revert acceptCurrent via board_revert -> back to modified
  const reverted = await env.call('board_revert', { fromSeq: accepted.fromSeq, toSeq: accepted.toSeq }, ctxA);
  assert.equal(reverted.ok, true, JSON.stringify(reverted));
  assert.equal((await env.call('board_open', {}, ctxA)).progressHealth.status, 'modified');

  // Re-preview & re-accept and verify normal board_progress update now succeeds
  const preview2 = await env.call('board_progress', {
    boardKey: opened.boardKey,
    expectedSeq: reverted.seq,
    adoptRecordId: created.targets.recordId,
    acceptCurrent: true,
    dryRun: true,
  }, ctxA);
  assert.equal(preview2.ok, true, JSON.stringify(preview2));
  const accepted2 = await env.call('board_progress', {
    boardKey: opened.boardKey,
    expectedSeq: reverted.seq,
    adoptRecordId: created.targets.recordId,
    acceptCurrent: true,
    previewToken: preview2.previewToken,
  }, ctxA);
  assert.equal(accepted2.ok, true, JSON.stringify(accepted2));
  const nextUpd = await env.call('board_progress', env.progressInput(opened.boardKey, accepted2.seq, {
    stage: '总验收',
    conclusion: '采纳手改后顺利推进到总验收',
  }), ctxA);
  assert.equal(nextUpd.ok, true, JSON.stringify(nextUpd));
});

test('Item 4 backend: board_page_asset export_begin/chunk/save/abort (multi-chunk, cancel, failure, cleanup, validation, board invariance)', async t => {
  const env = makeEnv(t);
  const ctxUser = env.ctxFor('sess-user');
  const opened = await env.call('board_open', {}, ctxUser);
  const w1 = await env.call('board_write', {
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e1', data: { type: 'shape', kind: 'rounded', x: 0, y: 0, w: 200, h: 80, color: 'blue', text: '不可变块' } }],
  }, ctxUser);
  assert.equal(w1.ok, true);
  const seqBefore = w1.seq;

  // Build a real multi-chunk PNG (> 512 KiB so it spans 2 chunks)
  const bigPng = makePng(1200, 800, { extraBytes: 600 * 1024 });
  assert.ok(bigPng.length > 512 * 1024);
  const expectedHash = sha256Buf(bigPng);

  async function streamExport(pngBuf) {
    const begin = await env.call('board_page_asset', {
      expectedSession: 'sess-user',
      action: 'export_begin',
      totalBytes: pngBuf.length,
    }, ctxUser);
    assert.equal(begin.ok, true, JSON.stringify(begin));
    const CHUNK = 512 * 1024;
    let seq = 0;
    for (let off = 0; off < pngBuf.length; off += CHUNK) {
      const slice = pngBuf.subarray(off, Math.min(pngBuf.length, off + CHUNK));
      const ch = await env.call('board_page_asset', {
        expectedSession: 'sess-user',
        action: 'export_chunk',
        uploadId: begin.uploadId,
        seq: seq++,
        data: slice.toString('base64'),
      }, ctxUser);
      assert.equal(ch.ok, true, JSON.stringify(ch));
      assert.equal(ch.nextSeq, seq);
    }
    return env.call('board_page_asset', {
      expectedSession: 'sess-user',
      action: 'export_save',
      uploadId: begin.uploadId,
    }, ctxUser);
  }

  // 1. Normal multi-chunk save
  env.fake.setSaveAsBehavior('ok');
  const saved = await streamExport(bigPng);
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(saved.cancelled, false);
  assert.equal(saved.bytes, bigPng.length);
  assert.equal(saved.width, 1200);
  assert.equal(saved.height, 800);
  assert.equal(saved.sha256, expectedHash);
  assert.equal(env.fake.savedAs.length, 1);
  assert.equal(env.fake.savedAs[0].sha256, expectedHash);
  assert.equal(env.fake.savedAs[0].bytes.equals(bigPng), true);
  assert.equal(env.fake.libraryFiles.size, 0, 'temp export file must be deleted after save');

  // 2. User cancels Save As dialog -> cancelled: true, no savedAs entry, temp deleted
  env.fake.setSaveAsBehavior('cancel');
  const smallPng = makePng(640, 480);
  const cancelled = await streamExport(smallPng);
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.cancelled, true);
  assert.equal(env.fake.savedAs.length, 1, 'cancelled export must not record saved file');
  assert.equal(env.fake.libraryFiles.size, 0, 'temp export file must be deleted after cancel');

  // 3. Host save failure -> ok: false, temp deleted
  env.fake.setSaveAsBehavior('error');
  const failed = await streamExport(smallPng);
  assert.equal(failed.ok, false);
  assert.equal(failed.errorCode, 'EXPORT_FAILED');
  assert.equal(env.fake.libraryFiles.size, 0, 'temp export file must be deleted after failure');

  // 4. Cleanup failure reported honestly
  env.fake.setSaveAsBehavior('ok');
  env.fake.failNextLibraryDelete();
  const cleanFail = await streamExport(smallPng);
  assert.equal(cleanFail.ok, true);
  assert.equal(cleanFail.cancelled, false);
  assert.equal(cleanFail.cleanup, 'failed');

  // 5. Abort mid-upload frees slot immediately
  const bAbort = await env.call('board_page_asset', { expectedSession: 'sess-user', action: 'export_begin', totalBytes: smallPng.length }, ctxUser);
  assert.equal(bAbort.ok, true);
  const ab = await env.call('board_page_asset', { expectedSession: 'sess-user', action: 'export_abort', uploadId: bAbort.uploadId }, ctxUser);
  assert.equal(ab.ok, true);
  const afterAbort = await env.call('board_page_asset', { expectedSession: 'sess-user', action: 'export_save', uploadId: bAbort.uploadId }, ctxUser);
  assert.equal(afterAbort.ok, false);
  assert.equal(afterAbort.errorCode, 'NOT_FOUND');

  // 6. Reject oversized PNG (> 8192px edge), missing IEND, and non-PNG bytes
  const tooWidePng = makePng(9000, 100);
  const bWide = await env.call('board_page_asset', { expectedSession: 'sess-user', action: 'export_begin', totalBytes: tooWidePng.length }, ctxUser);
  assert.equal(bWide.ok, true);
  const chWide = await env.call('board_page_asset', {
    expectedSession: 'sess-user', action: 'export_chunk', uploadId: bWide.uploadId, seq: 0, data: tooWidePng.toString('base64'),
  }, ctxUser);
  assert.equal(chWide.ok, false);
  assert.equal(chWide.errorCode, 'LIMIT_EXCEEDED');
  assert.equal(chWide.limitReason, 'EXPORT_TOO_LARGE');

  const noIend = makePng(100, 100, { omitIend: true });
  const noIendRes = await streamExport(noIend);
  assert.equal(noIendRes.ok, false);
  assert.equal(noIendRes.errorCode, 'INVALID_IMAGE');

  // 7. Board seq & elements completely untouched after all exports
  const openAfter = await env.call('board_open', {}, ctxUser);
  assert.equal(openAfter.seq, seqBefore);
  assert.equal(openAfter.elementCount, 1);
  assert.equal(openAfter.boardKey, opened.boardKey);
});

test('Item 1, 2, 4 frontend pure logic in board.html: progress resolution, pending-me filter, export plan & bounds', () => {
  const code = extractBoardFunctions([
    'computeFullExportPlan',
    'computeFullExportBounds',
    'formatExportBytes',
    'describeExportPngError',
    'resolveProgressRecordTargets',
    'getPendingMeItemsForThread',
  ]);

  // 1. Test export plan & bounds with offscreen negative coords, free-end arrows + labels, container titles
  const elements = new Map([
    ['e1', { doc_id: 'e1', data: { type: 'container', x: -800, y: -500, w: 400, h: 260, text: '负坐标分区标题' } }],
    ['e2', { doc_id: 'e2', data: { type: 'shape', x: 2400, y: 1600, w: 220, h: 90, text: '远端角块' } }],
    ['e3', { doc_id: 'e3', data: { type: 'arrow', from: [-900, 1700], to: [2700, -450], label: '跨全板自由箭头标签' } }],
    ['e4', { doc_id: 'e4', data: { type: 'text', x: 0, y: 0, wrap: 360, text: '**当前记录**\n阶段：分批做\n结论：正常进展' } }],
    ['e5', { doc_id: 'e5', data: { type: 'text', x: 500, y: 0, wrap: 360, text: '**当前记录**\n阶段：历史\n结论：旧记录' } }],
  ]);
  const boardDocs = new Map([
    ['progress', { doc_id: 'progress', data: { targets: { recordId: 'e4', containerId: 'e1' } } }],
  ]);

  const sandbox = {
    tr: s => s,
    bi: (_en, zh) => zh,
    EXPORT_PNG_DEFAULT_SCALE: 2,
    EXPORT_PNG_MAX_SIDE: 8192,
    EXPORT_PNG_MAX_PIXELS: 32_000_000,
    EXPORT_PNG_PAD: 32,
    INITIAL_CURRENT_RECORD_HEAD_RE: /^(?:\*\*)?当前记录(?:\*\*)?(?:\s|$)/,
    INITIAL_CURRENT_RECORD_FACT_RE: /(?:^|\n)\s*(?:阶段|结论|下一步|负责人|负责|待决定|已验证|范围|依据)\s*[：:]/,
    elementsMap: elements,
    boardDocsMap: boardDocs,
    getOrderedElements: () => [...elements.values()],
    getEffectiveElementData: doc => doc.data,
    getElementBounds: doc => {
      const d = doc.data;
      if (d.type === 'text') return { x: d.x, y: d.y, w: d.wrap || 200, h: 80, cx: d.x + 180, cy: d.y + 40 };
      return { x: d.x, y: d.y, w: d.w, h: d.h, cx: d.x + d.w / 2, cy: d.y + d.h / 2 };
    },
    measureTextGlyphWorldBounds: doc => ({ x: doc.data.x, y: doc.data.y, w: 360, h: 110 }),
    computeAllArrowGeometries: () => new Map([
      ['e3', {
        bounds: { x: -900, y: -450, w: 3600, h: 2150 },
        mid: { x: 900, y: 625 },
      }],
    ]),
    computeArrowGeometry: () => null,
    isProgressCurrentRecordDoc: doc => typeof doc?.data?.text === 'string' && doc.data.text.includes('当前记录'),
    getElementPlainText: doc => String(doc?.data?.text || '').replace(/\*\*/g, ''),
    findContainingSectionTitle: () => '测试分区',
    findEnclosingContainerTitle: () => '测试分区',
    threadActionDisplay: (_tid, d) => {
      if (!d._mockActions || !d._mockActions.length) return null;
      return { current: d._mockActions[0], others: d._mockActions.slice(1) };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);

  // Bounds include negative coords, container top title (-500 - 36), free-end arrow (-900 - 14), and far corner (2700 + 14)
  const box = sandbox.computeFullExportBounds();
  assert.ok(box.x <= -900 - 14 - 32, `minX missed free arrow: ${box.x}`);
  assert.ok(box.y <= -500 - 36 - 32, `minY missed container title band: ${box.y}`);
  assert.ok(box.x + box.w >= 2700 + 14 + 32, `maxX missed far arrow end: ${box.x + box.w}`);
  assert.ok(box.y + box.h >= 1700 + 14 + 32, `maxY missed bottom corner: ${box.y + box.h}`);

  // Scale plan: normal board gets exact 2x; giant board downsamples strictly <= 8192 & <= 32MP
  const normalPlan = sandbox.computeFullExportPlan({ w: 1200, h: 800 });
  assert.equal(normalPlan.scale, 2);
  assert.equal(normalPlan.cw, 2400);
  assert.equal(normalPlan.ch, 1600);
  assert.equal(normalPlan.downsampled, false);

  const widePlan = sandbox.computeFullExportPlan({ w: 10000, h: 1000 });
  assert.ok(widePlan.cw <= 8192 && widePlan.ch <= 8192);
  assert.ok(widePlan.cw * widePlan.ch <= 32_000_000);
  assert.equal(widePlan.downsampled, true);
  assert.equal(widePlan.downsampleReason, 'side');

  const hugeSquarePlan = sandbox.computeFullExportPlan({ w: 7000, h: 7000 });
  assert.ok(hugeSquarePlan.cw <= 8192 && hugeSquarePlan.ch <= 8192);
  assert.ok(hugeSquarePlan.cw * hugeSquarePlan.ch <= 32_000_000);
  assert.equal(hugeSquarePlan.downsampled, true);
  assert.equal(hugeSquarePlan.downsampleReason, 'pixels');

  // Item 1: resolveProgressRecordTargets priority (bound > duplicate, missing never hijacks, unbound ambiguous, unbound unique)
  const resBound = sandbox.resolveProgressRecordTargets();
  assert.equal(resBound.kind, 'bound');
  assert.equal(resBound.primary.doc_id, 'e4');

  // Bound record deleted -> missing (does NOT hijack e5!)
  elements.delete('e4');
  const resMissing = sandbox.resolveProgressRecordTargets();
  assert.equal(resMissing.kind, 'missing');
  assert.equal(resMissing.missingRecordId, 'e4');

  // Unbound unique
  boardDocs.delete('progress');
  const resUnique = sandbox.resolveProgressRecordTargets();
  assert.equal(resUnique.kind, 'unique');
  assert.equal(resUnique.primary.doc_id, 'e5');

  // Unbound ambiguous (2 candidates)
  elements.set('e4', { doc_id: 'e4', data: { type: 'text', x: 0, y: 0, wrap: 360, text: '**当前记录**\n阶段：分批做\n结论：第二份候选' } });
  const resAmb = sandbox.resolveProgressRecordTargets();
  assert.equal(resAmb.kind, 'ambiguous');
  assert.equal(resAmb.candidates.length, 2);

  // Item 2: getPendingMeItemsForThread covers needs_review, blocked, verified, unread agent reply, and excludes resolved
  const pNeeds = sandbox.getPendingMeItemsForThread('c1', {
    resolved: false, unread: false, replies: [],
    _mockActions: [{ record: { messageId: 'c1', targetId: 'e1' }, eff: { status: 'needs_review' } }],
  });
  assert.equal(pNeeds.length, 1);
  assert.equal(pNeeds[0].statusKind, 'needs_review');
  assert.equal(pNeeds[0].reason, '需复核');

  const pBlocked = sandbox.getPendingMeItemsForThread('c2', {
    resolved: false, unread: false, replies: [{ id: 'r1', by: 'user', text: '追问' }],
    _mockActions: [{ record: { messageId: 'r1', targetId: 'e2' }, eff: { status: 'blocked' } }],
  });
  assert.equal(pBlocked.length, 1);
  assert.equal(pBlocked[0].statusKind, 'blocked');
  assert.equal(pBlocked[0].messageId, 'r1');

  const pVerified = sandbox.getPendingMeItemsForThread('c3', {
    resolved: false, unread: false, replies: [],
    _mockActions: [{ record: { messageId: 'c3', targetId: 'e1' }, eff: { status: 'verified' } }],
  });
  assert.equal(pVerified.length, 1);
  assert.equal(pVerified[0].statusKind, 'verified');

  const pUnreadAgent = sandbox.getPendingMeItemsForThread('c4', {
    resolved: false, unread: true,
    replies: [{ id: 'r2', by: 'agent', text: '已按要求修改，请确认' }],
    _mockActions: [],
  });
  assert.equal(pUnreadAgent.length, 1);
  assert.equal(pUnreadAgent[0].statusKind, 'unread_agent');

  const pResolved = sandbox.getPendingMeItemsForThread('c5', {
    resolved: true, unread: true,
    replies: [{ id: 'r3', by: 'agent', text: '旧回复' }],
    _mockActions: [{ record: { messageId: 'c5', targetId: 'e1' }, eff: { status: 'needs_review' } }],
  });
  assert.equal(pResolved.length, 0);
});

test('Item 4 CSP & decode gate in board.html: data: downscaled preview (no blob:), decode gate before Save, failure/retry & stale callback isolation', async () => {
  const code = extractBoardFunctions([
    'buildExportPreviewDataUrl',
    'decodePreviewImageInElement',
    'formatExportBytes',
    'setExportPngStatus',
    'abortActiveExportUpload',
    'closeExportBoardPngDialog',
    'runExportBoardPngPreview',
    'saveExportPngToHost',
  ]);

  const fakeSmallPngDataUrl = 'data:image/png;base64,' + makePng(64, 40).toString('base64');
  const fullResBytes = new Uint8Array(makePng(5592, 3460, { extraBytes: 64 * 1024 }));
  let previewCanvasCreated = null;

  // Mock <img> enforcing strict host CSP: img-src 'self' data: (blocks blob:, http:, etc.)
  function makeCspImg({ failDataDecode = false, delayMs = 10 } = {}) {
    let _src = '';
    const img = {
      hidden: true,
      complete: false,
      naturalWidth: 0,
      naturalHeight: 0,
      onload: null,
      onerror: null,
      removeAttribute(attr) {
        if (attr === 'src') { _src = ''; this.complete = false; this.naturalWidth = 0; this.naturalHeight = 0; }
      },
      get src() { return _src; },
      set src(val) {
        _src = String(val || '');
        const allowed = /^data:image\/png;base64,/i.test(_src);
        this.complete = false;
        this.naturalWidth = 0;
        this.naturalHeight = 0;
        setTimeout(() => {
          if (_src !== val) return;
          if (!allowed || failDataDecode) {
            // Mirror real Chromium CSP block: complete=true, naturalWidth=0, fires onerror (or zero-size onload)
            this.complete = true;
            this.naturalWidth = 0;
            this.naturalHeight = 0;
            if (failDataDecode === 'zero-onload') this.onload?.();
            else this.onerror?.();
          } else {
            this.complete = true;
            this.naturalWidth = 1200;
            this.naturalHeight = 742;
            this.onload?.();
          }
        }, delayMs);
      },
    };
    return img;
  }

  function makeClassList() {
    const s = new Set();
    return { toggle: (k, v) => (v ? s.add(k) : s.delete(k)), remove: k => s.delete(k), has: k => s.has(k) };
  }

  let renderMock = null;
  let serverCalls = [];
  const imgEl = makeCspImg();
  const loadingEl = { hidden: true, textContent: '' };
  const metaEl = { textContent: '' };
  const warnEl = { hidden: true, children: [], replaceChildren() { this.children = []; }, appendChild(c) { this.children.push(c); } };
  const statusEl = { hidden: true, textContent: '', dataset: {}, classList: makeClassList() };
  const saveBtn = { disabled: true, textContent: '另存为 PNG' };
  const retryBtn = { disabled: false };
  const backdropEl = { hidden: false };
  const dialogEl = { hidden: false };

  const sandbox = {
    tr: s => s,
    bi: (_en, zh) => zh,
    EXPORT_PNG_PREVIEW_MAX_SIDE: 1200,
    EXPORT_PNG_PREVIEW_TIMEOUT_MS: 2000,
    EXPORT_PNG_CHUNK_BYTES: 512 * 1024,
    tornDown: false,
    exportPngSeq: 1,
    exportPngState: { open: true, sessionId: 1, rendering: false, saving: false, previewReady: false, activeUploadId: null, result: null },
    exportPngImgEl: imgEl,
    exportPngLoadingEl: loadingEl,
    exportPngMetaEl: metaEl,
    exportPngWarningsEl: warnEl,
    exportPngStatusEl: statusEl,
    exportPngSaveBtn: saveBtn,
    exportPngRetryBtn: retryBtn,
    exportPngBackdropEl: backdropEl,
    exportPngDialogEl: dialogEl,
    document: {
      createElement(tag) {
        if (tag === 'canvas') {
          previewCanvasCreated = {
            width: 0, height: 0, drawArgs: null,
            getContext: () => ({
              imageSmoothingEnabled: false, imageSmoothingQuality: '',
              drawImage(...args) { previewCanvasCreated.drawArgs = args; },
            }),
            toDataURL: () => fakeSmallPngDataUrl,
          };
          return previewCanvasCreated;
        }
        return { className: '', textContent: '' };
      },
    },
    renderFullBoardForExport: async () => renderMock(),
    getExpectedSession: () => 'sess-csp',
    callOptions: () => ({}),
    extractPayload: r => r,
    bytesToBase64: b => Buffer.from(b).toString('base64'),
    showToast: () => {},
    app: { callServerTool: async req => { serverCalls.push(req); return { ok: true }; } },
    setTimeout,
    clearTimeout,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);

  // 1. Downscaled offscreen canvas preview (5592x3460 -> maxSide 1200, data:image/png;base64)
  const previewUrl = sandbox.buildExportPreviewDataUrl({ width: 5592, height: 3460, toDataURL: () => 'should-not-use-full' });
  assert.equal(previewUrl.startsWith('data:image/png;base64,'), true);
  assert.equal(previewCanvasCreated.width, 1200);
  assert.equal(previewCanvasCreated.height, Math.round(3460 * (1200 / 5592)));

  // 2. CSP-rejected blob: URL or zero-size decode MUST keep Save disabled and show error
  const blobRes = await sandbox.decodePreviewImageInElement(imgEl, 'blob:https://host/fake-id', () => true);
  assert.equal(blobRes.ok, false);
  assert.equal(blobRes.reason, 'INVALID_DATA_URL');

  sandbox.exportPngImgEl = makeCspImg({ failDataDecode: 'zero-onload', delayMs: 5 });
  renderMock = async () => ({
    ok: true, bytes: fullResBytes, previewDataUrl: fakeSmallPngDataUrl,
    w: 5592, h: 3460, scale: 1.5, elementCount: 197,
    missingImages: [{ docId: 'e9', kind: 'image', alt: '缺图样本' }],
    clippedTableCells: [{ docId: 'e42', rowIndex: 2, colIndex: 2, hiddenLines: 3, totalLines: 5 }],
    downsampled: true, downsampleReason: 'pixels', blank: false, largeBoardNote: false,
  });
  await sandbox.runExportBoardPngPreview(1);
  assert.equal(sandbox.exportPngState.previewReady, false);
  assert.equal(saveBtn.disabled, true, 'Save MUST stay disabled when naturalWidth === 0');
  assert.equal(retryBtn.disabled, false, 'Retry MUST remain enabled on decode failure');
  assert.equal(statusEl.dataset.tone, 'error');
  assert.equal(sandbox.exportPngImgEl.hidden, true);
  // Preview warnings MUST include both missing image AND clipped table cell coordinates!
  assert.equal(warnEl.hidden, false);
  assert.ok(warnEl.children.some(c => c.textContent.includes('[e9]')), 'preview warning must mention missing image e9');
  assert.ok(warnEl.children.some(c => c.textContent.includes('[e42] 第2行第2列')), 'preview warning must list exact clipped table cell');
  // Attempting save while previewReady=false must NOT hit server
  await sandbox.saveExportPngToHost();
  assert.equal(serverCalls.length, 0);

  // 3. Valid data:image/png;base64 decode succeeds -> Save enabled, full-res bytes preserved
  sandbox.exportPngImgEl = makeCspImg({ failDataDecode: false, delayMs: 5 });
  sandbox.exportPngState.sessionId = 2;
  await sandbox.runExportBoardPngPreview(2);
  assert.equal(sandbox.exportPngState.previewReady, true);
  assert.equal(saveBtn.disabled, false);
  assert.equal(sandbox.exportPngImgEl.hidden, false);
  assert.equal(sandbox.exportPngImgEl.src.startsWith('data:image/png;base64,'), true);
  assert.equal(sandbox.exportPngState.result.bytes.length, fullResBytes.length);

  // 4. Stale render/decode callback after closing dialog MUST NOT overwrite closed state or enable Save
  let releaseOldRender;
  renderMock = () => new Promise(r => { releaseOldRender = r; });
  sandbox.exportPngState.sessionId = 3;
  sandbox.exportPngSeq = 3;
  const inflight = sandbox.runExportBoardPngPreview(3);
  assert.equal(saveBtn.disabled, true);
  // User closes dialog via backdrop / close button before render #3 finishes
  sandbox.closeExportBoardPngDialog();
  assert.equal(sandbox.exportPngState.open, false);
  assert.equal(backdropEl.hidden, true);
  assert.equal(dialogEl.hidden, true);
  // Old render resolves late
  releaseOldRender({
    ok: true, bytes: fullResBytes, previewDataUrl: fakeSmallPngDataUrl,
    w: 5592, h: 3460, scale: 1.5, elementCount: 197,
    missingImages: [], downsampled: false, blank: false, largeBoardNote: false,
  });
  await inflight;
  assert.equal(sandbox.exportPngState.open, false);
  assert.equal(sandbox.exportPngState.previewReady, false);
  assert.equal(saveBtn.disabled, true, 'stale callback must NOT re-enable Save after close');
  assert.equal(sandbox.exportPngImgEl.hidden, true);
});

test('R2 Blocker 1: acceptCurrent previewToken binds board/actor/seq/full-diff, rejects post-preview edit, cross-actor token, tail-beyond-300-char change & oversized diff', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const ctxB = env.ctxFor('sess-b');
  const ctxUser = env.ctxFor('sess-user');

  const opened = await env.call('board_open', {}, ctxA);
  const created = await env.call('board_progress', env.progressInput(opened.boardKey, 0), ctxA);
  assert.equal(created.ok, true);

  // User edits conclusion to > 350 chars so tail past char 300 is distinct
  const concl1 = (await env.call('board_read', { op: 'get', collection: 'elements', doc_id: created.targets.conclusionId }, ctxA)).docs[0];
  const prefix320 = '前段固定说明文本'.repeat(40); // 320 chars
  const tailA = 'TAIL-MARKER-ALPHA-350';
  const tailB = 'TAIL-MARKER-BETA-999';
  const edit1 = await env.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [{ op: 'update', collection: 'elements', doc_id: created.targets.conclusionId, if_version: concl1.version, data: { text: prefix320 + tailA } }],
  }, ctxUser);
  assert.equal(edit1.ok, true);

  // dryRun MUST return full text including tail past 300 chars + previewToken
  const pv1 = await env.call('board_progress', {
    boardKey: opened.boardKey, expectedSeq: edit1.seq, adoptRecordId: created.targets.recordId, acceptCurrent: true, dryRun: true,
  }, ctxA);
  assert.equal(pv1.ok, true, JSON.stringify(pv1));
  assert.equal(pv1.diff.length, 1);
  assert.equal(pv1.diff[0].after.text, prefix320 + tailA, 'dryRun must NOT truncate after.text at 300 chars');
  assert.ok(pv1.diff[0].after.text.includes(tailA));
  assert.match(pv1.previewToken, /^pv1-[a-f0-9]{64}$/);

  // Another actor (sess-b) cannot reuse sess-a's previewToken
  const crossActor = await env.call('board_progress', {
    boardKey: opened.boardKey, expectedSeq: edit1.seq, adoptRecordId: created.targets.recordId, acceptCurrent: true, previewToken: pv1.previewToken,
  }, ctxB);
  assert.equal(crossActor.ok, false);
  assert.equal(crossActor.errorCode, 'PROGRESS_PREVIEW_STALE');

  // User modifies ONLY the tail beyond char 300 AFTER preview
  const edit2 = await env.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [{ op: 'update', collection: 'elements', doc_id: created.targets.conclusionId, if_version: concl1.version + 1, data: { text: prefix320 + tailB } }],
  }, ctxUser);
  assert.equal(edit2.ok, true);

  // Even if Agent refreshes expectedSeq to edit2.seq, reusing old pv1.previewToken MUST be rejected!
  const staleAfterEdit = await env.call('board_progress', {
    boardKey: opened.boardKey, expectedSeq: edit2.seq, adoptRecordId: created.targets.recordId, acceptCurrent: true, previewToken: pv1.previewToken,
  }, ctxA);
  assert.equal(staleAfterEdit.ok, false);
  assert.equal(staleAfterEdit.errorCode, 'PROGRESS_PREVIEW_STALE');

  // Fresh preview sees tailB in full and succeeds
  const pv2 = await env.call('board_progress', {
    boardKey: opened.boardKey, expectedSeq: edit2.seq, adoptRecordId: created.targets.recordId, acceptCurrent: true, dryRun: true,
  }, ctxA);
  assert.equal(pv2.ok, true);
  assert.notEqual(pv2.previewToken, pv1.previewToken);
  assert.equal(pv2.diff[0].after.text, prefix320 + tailB);
  const okAccept = await env.call('board_progress', {
    boardKey: opened.boardKey, expectedSeq: edit2.seq, adoptRecordId: created.targets.recordId, acceptCurrent: true, previewToken: pv2.previewToken,
  }, ctxA);
  assert.equal(okAccept.ok, true, JSON.stringify(okAccept));

  // Oversized diff (> limit) MUST fail explicitly with PROGRESS_DIFF_TOO_LARGE and NO previewToken (never silent truncate)
  const recDoc = (await env.call('board_read', { op: 'get', collection: 'elements', doc_id: created.targets.recordId }, ctxA)).docs[0];
  const hugeRecord = recDoc.data.text + '\n' + '超长正文防静默裁剪校验'.repeat(2600);
  const hugeEdit = await env.call('board_page_commit', {
    expectedSession: 'sess-user',
    writes: [{ op: 'update', collection: 'elements', doc_id: created.targets.recordId, if_version: recDoc.version, data: { text: hugeRecord } }],
  }, ctxUser);
  assert.equal(hugeEdit.ok, true, JSON.stringify(hugeEdit));
  const tooLargePv = await env.call('board_progress', {
    boardKey: opened.boardKey, expectedSeq: hugeEdit.seq, adoptRecordId: created.targets.recordId, acceptCurrent: true, dryRun: true,
  }, ctxA);
  assert.equal(tooLargePv.ok, false);
  assert.equal(tooLargePv.errorCode, 'PROGRESS_DIFF_TOO_LARGE');
  assert.equal(tooLargePv.previewToken, undefined);
});

test('R2 Blockers 2 & 3 + Suggestion 1: handoff multi-message awaiting_agent, bound ambiguous current=null, and short-list text truncation flag', async t => {
  const env = makeEnv(t);
  const ctxA = env.ctxFor('sess-a');
  const ctxUser = env.ctxFor('sess-user');

  const opened = await env.call('board_open', {}, ctxA);
  const created = await env.call('board_progress', env.progressInput(opened.boardKey, 0), ctxA);
  assert.equal(created.ok, true);

  // Target block for multi-message thread
  const wEl = await env.call('board_write', {
    writes: [{ op: 'set', collection: 'elements', doc_id: 'e88', data: { type: 'shape', x: 900, y: 100, w: 180, h: 70, text: '测试块' } }],
  }, ctxA);
  assert.equal(wEl.ok, true);

  // Blocker 2: Same thread receives 2 delivered user messages + 1 undelivered reply before agent replies
  const t1 = await env.call('board_page_comment', { expectedSession: 'sess-user', action: 'create', on: 'e88', at: { x: 910, y: 110 }, text: '首条：先改颜色' }, ctxUser);
  assert.equal((await env.call('board_page_comment', { expectedSession: 'sess-user', action: 'sent', thread_id: t1.thread_id }, ctxUser)).ok, true);
  const r1 = await env.call('board_page_comment', { expectedSession: 'sess-user', action: 'reply', thread_id: t1.thread_id, text: '补充：再改标题字号' }, ctxUser);
  assert.equal((await env.call('board_page_comment', { expectedSession: 'sess-user', action: 'sent', thread_id: t1.thread_id, reply_id: r1.reply_id }, ctxUser)).ok, true);
  const r2Undelivered = await env.call('board_page_comment', { expectedSession: 'sess-user', action: 'reply', thread_id: t1.thread_id, text: '草稿：暂不发给 agent' }, ctxUser);
  assert.equal(r2Undelivered.ok, true);

  const hMulti = await env.call('board_read', { op: 'handoff' }, ctxA);
  assert.equal(hMulti.ok, true);
  const t1Items = hMulti.comments.actionable.filter(i => i.threadId === t1.thread_id);
  const t1MsgIds = new Set(t1Items.map(i => i.messageId));
  assert.equal(t1MsgIds.has(t1.thread_id), true, 'must include first delivered message');
  assert.equal(t1MsgIds.has(r1.reply_id), true, 'must include second delivered message');
  assert.equal(t1MsgIds.has(r2Undelivered.reply_id), false, 'must NOT include undelivered reply');
  assert.ok(t1Items.every(i => i.delivered === true && i.reasons.includes('awaiting_agent')));

  // After agent replies, old messages are answered; two new delivered replies appear without re-listing old ones
  assert.equal((await env.call('board_comment_reply', { thread_id: t1.thread_id, text: '两条已收到并处理' }, ctxA)).ok, true);
  const hAfterReply = await env.call('board_read', { op: 'handoff' }, ctxA);
  assert.equal(hAfterReply.comments.actionable.filter(i => i.threadId === t1.thread_id).length, 0, 'answered messages must not stay awaiting_agent');

  const r3 = await env.call('board_page_comment', { expectedSession: 'sess-user', action: 'reply', thread_id: t1.thread_id, text: '追问一：把边框改虚线' }, ctxUser);
  assert.equal((await env.call('board_page_comment', { expectedSession: 'sess-user', action: 'sent', thread_id: t1.thread_id, reply_id: r3.reply_id }, ctxUser)).ok, true);
  const r4 = await env.call('board_page_comment', { expectedSession: 'sess-user', action: 'reply', thread_id: t1.thread_id, text: '追问二：' + '超长评论文本触发摘要裁剪标记'.repeat(30) }, ctxUser);
  assert.equal((await env.call('board_page_comment', { expectedSession: 'sess-user', action: 'sent', thread_id: t1.thread_id, reply_id: r4.reply_id }, ctxUser)).ok, true);

  const hFollow = await env.call('board_read', { op: 'handoff' }, ctxA);
  const followIds = new Set(hFollow.comments.actionable.filter(i => i.threadId === t1.thread_id).map(i => i.messageId));
  assert.deepEqual([...followIds].sort(), [r3.reply_id, r4.reply_id].sort());
  // Suggestion 1: short list with clipped long message MUST mark truncated: true + omitted.clippedTexts > 0 + continue
  assert.equal(hFollow.truncated, true, 'clipped text in short list must set truncated: true');
  assert.ok(hFollow.omitted.clippedTexts >= 1);
  const r4Item = hFollow.comments.actionable.find(i => i.messageId === r4.reply_id);
  assert.equal(r4Item.textTruncated, true);
  assert.ok(hFollow.continue.comment);

  // Blocker 3: second 当前记录 inside bound container -> progressHealth.status === 'ambiguous' AND current === null
  const contDoc = (await env.call('board_read', { op: 'get', collection: 'elements', doc_id: created.targets.containerId }, ctxA)).docs[0];
  const dupRec = await env.call('board_write', {
    writes: [{
      op: 'set', collection: 'elements', doc_id: 'e89',
      data: {
        type: 'text',
        x: contDoc.data.x + 20,
        y: contDoc.data.y + 20,
        wrap: 360,
        size: 'body',
        text: '**当前记录**\n阶段：分批做\n结论：同容器第二份歧义记录',
      },
    }],
  }, ctxA);
  assert.equal(dupRec.ok, true);

  const hAmb = await env.call('board_read', { op: 'handoff' }, ctxA);
  assert.equal(hAmb.ok, true);
  assert.equal(hAmb.progressHealth.status, 'ambiguous');
  assert.ok(hAmb.progressHealth.candidates.includes(created.targets.recordId));
  assert.ok(hAmb.progressHealth.candidates.includes('e89'));
  assert.equal(hAmb.current, null, 'handoff MUST return current: null when progressHealth is ambiguous');
});

test('R2 Blocker 4 + Suggestion 2: full multi-line table canvas rendering (no 48-char/first-line loss), visible overflow clipping warning, and cancel/error cleanup-failed notice', async () => {
  const code = extractBoardFunctions([
    'parseInnerStrikeOrUnderlineRuns',
    'parseInlineMarkdownRuns',
    'parseCanvasFontHints',
    'buildCanvasRunFont',
    'wrapRichCanvasLines',
    'drawRichCanvasLine',
    'drawWrappedCanvasText',
    'drawExportWrappedText',
    'getExportMeasureCtx',
    'wrapExportTableCellLines',
    'measureExportTableLayout',
    'drawExportTable',
    'computeFullExportBounds',
    'formatExportBytes',
    'describeExportPngError',
    'setExportPngStatus',
    'abortActiveExportUpload',
    'saveExportPngToHost',
  ]);

  const drawnTexts = [];
  const mockCtx = {
    font: '13px sans-serif',
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    textAlign: 'left',
    textBaseline: 'alphabetic',
    save() {},
    restore() {},
    beginPath() {},
    rect() {},
    clip() {},
    fillRect() {},
    strokeRect() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    measureText(str) {
      let w = 0;
      for (const ch of String(str || '')) w += ch.charCodeAt(0) > 255 ? 13 : 7.5;
      return { width: w };
    },
    fillText(str, x, y) {
      drawnTexts.push({ str: String(str), x, y, font: this.font, fillStyle: this.fillStyle });
    },
  };

  const multiLineCell = '第一行：必须完整保留显式换行\n第二行：这段说明超过四十八个字符，用来验证按列宽自动换行绝不能在四十八字处静默截断，尾部标记END-OF-LONG-CELL-999\n第三行：最后一行同样完整绘制';
  const tableDoc = {
    doc_id: 'e42',
    data: {
      type: 'table',
      x: 100,
      y: 200,
      head: true,
      cols: { c1: { i: 0, w: 120 }, c2: { i: 1, w: 220 } },
      rows: {
        r1: { i: 0, c1: '字段', c2: '多行长说明' },
        r2: { i: 1, c1: '表格渲染', c2: multiLineCell },
      },
    },
  };

  const elementsMap = new Map([['e42', tableDoc]]);
  const statusEl = { hidden: true, textContent: '', dataset: {}, classList: { toggle() {}, remove() {} } };
  const saveBtn = { disabled: false, textContent: '另存为 PNG' };
  const retryBtn = { disabled: false };
  let mockSavePayload = { ok: true, cancelled: true, cleanup: 'failed' };

  const sandbox = {
    tr: s => s,
    bi: (_en, zh) => zh,
    ALLOWED_LINK_RE: /^(?:https?:\/\/\S+|cindy:\/\/session\/\S+)$/i,
    INLINE_INNER_RE: /(~~([^~\n]+)~~)|(<u>([^<\n]+)<\/u>)/g,
    INLINE_TOKEN_RE: /(`[^`\n]+`)|(\[([^\]\n]+)\]\(([^)\s]+)\))|(\*\*\*([^*\n]+)\*\*\*)|(\*\*([^*\n]+)\*\*)|(\*([^*\n]+)\*)|(~~([^~\n]+)~~)|(<u>([^<\n]+)<\/u>)/g,
    EXPORT_PNG_PAD: 32,
    EXPORT_PNG_CHUNK_BYTES: 512 * 1024,
    EXPORT_TABLE_PAD_X: 10,
    EXPORT_TABLE_PAD_Y: 7,
    EXPORT_TABLE_MAX_ROW_H: 1600,
    EXPORT_TABLE_MAX_TOTAL_H: 6400,
    _exportMeasureCtx: mockCtx,
    tornDown: false,
    elementsMap,
    exportPngStatusEl: statusEl,
    exportPngSaveBtn: saveBtn,
    exportPngRetryBtn: retryBtn,
    exportPngState: { open: true, sessionId: 1, rendering: false, saving: false, previewReady: true, activeUploadId: null, result: { bytes: new Uint8Array(makePng(100, 100)), w: 100, h: 100 } },
    getOrderedElements: () => [...elementsMap.values()],
    getEffectiveElementData: doc => doc.data,
    getElementBounds: doc => ({ x: doc.data.x, y: doc.data.y, w: 340, h: 74, cx: doc.data.x + 170, cy: doc.data.y + 37 }),
    getSortedTableCols: d => Object.entries(d.cols).sort((a, b) => a[1].i - b[1].i),
    getSortedTableRows: d => Object.entries(d.rows).sort((a, b) => a[1].i - b[1].i),
    resolveFontSize: () => 13,
    resolveFillColor: () => '#fef08a',
    isDarkHex: () => false,
    computeAllArrowGeometries: () => new Map(),
    computeArrowGeometry: () => null,
    measureTextGlyphWorldBounds: () => null,
    getExpectedSession: () => 'sess-r2',
    callOptions: () => ({}),
    extractPayload: r => r,
    bytesToBase64: b => Buffer.from(b).toString('base64'),
    showToast: () => {},
    app: {
      callServerTool: async ({ arguments: a }) => {
        if (a.action === 'export_begin') return { ok: true, uploadId: 'u-r2' };
        if (a.action === 'export_chunk') return { ok: true, nextSeq: a.seq + 1 };
        if (a.action === 'export_save') return mockSavePayload;
        return { ok: true };
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);

  // 1. Normal multi-line & >48-char table renders EVERY line cleanly with zero silent clipping
  const layout = sandbox.drawExportTable(mockCtx, tableDoc, tableDoc.data, { x: 100, y: 200, w: 340, h: 74 }, { isDark: false, fgHex: '#1f2328' });
  assert.equal(layout.clippedCells.length, 0);
  assert.ok(layout.totalH > 120, `multi-line table must expand totalH beyond single-line estimate, got ${layout.totalH}`);
  const joinedDrawn = drawnTexts.map(t => t.str).join('\n');
  const flatDrawn = drawnTexts.map(t => t.str).join('');
  assert.ok(flatDrawn.includes('第一行：必须完整保留显式换行'), 'must draw line 1');
  assert.ok(flatDrawn.includes('END-OF-LONG-CELL-999'), 'must draw tail past 48 chars without silent truncation');
  assert.ok(flatDrawn.includes('第三行：最后一行同样完整绘制'), 'must draw explicit line 3');
  assert.ok(drawnTexts.length >= 8, `expected multi-line wrapped draws, got ${drawnTexts.length}: ${joinedDrawn}`);

  // computeFullExportBounds MUST include full expanded table height (not just 74px)
  const bounds = sandbox.computeFullExportBounds();
  assert.ok(bounds.y + bounds.h >= 200 + layout.totalH + 32, 'full export bounds must enclose expanded multi-line table');

  // 2. When cell genuinely exceeds renderable maxRowH, MUST mark visible badge in canvas AND report exact docId/row/col
  drawnTexts.length = 0;
  const clippedLayout = sandbox.drawExportTable(mockCtx, tableDoc, tableDoc.data, { x: 100, y: 200, w: 340, h: 74 }, {
    isDark: false, fgHex: '#1f2328', maxRowH: 60,
  });
  assert.equal(clippedLayout.clippedCells.length, 1);
  assert.equal(clippedLayout.clippedCells[0].docId, 'e42');
  assert.equal(clippedLayout.clippedCells[0].rowIndex, 2);
  assert.equal(clippedLayout.clippedCells[0].colIndex, 2);
  assert.ok(clippedLayout.clippedCells[0].hiddenLines >= 1);
  assert.ok(drawnTexts.some(t => /已裁剪/.test(t.str)), 'clipped cell must draw visible in-canvas clipping marker');

  // 3. Suggestion 2: cleanup === 'failed' MUST appear on cancelled AND failed save branches
  mockSavePayload = { ok: true, cancelled: true, cleanup: 'failed' };
  await sandbox.saveExportPngToHost();
  assert.match(statusEl.textContent, /已取消保存/);
  assert.match(statusEl.textContent, /临时文件清理失败/);
  assert.equal(statusEl.dataset.tone, 'error');

  mockSavePayload = { ok: false, errorCode: 'EXPORT_FAILED', cleanup: 'failed' };
  await sandbox.saveExportPngToHost();
  assert.match(statusEl.textContent, /保存失败/);
  assert.match(statusEl.textContent, /临时文件清理失败/);
  assert.equal(statusEl.dataset.tone, 'error');
});

test('R3 Blocker fix: export inline Markdown matches live page DOM exactly across tables, shapes, and text (preserves operators, unpaired marks, code stars, renders paired bold/italic/link)', () => {
  const html = fs.readFileSync(BOARD_HTML_PATH, 'utf8');
  // Ensure no global mark-stripping regex remains anywhere in board.html
  assert.equal(/replace\(\/\\\*\\\*\|~~\|\\\*\|`\/g/.test(html), false, 'must not globally strip *, **, ~~, ` in export');

  const code = extractBoardFunctions([
    'parseInnerStrikeOrUnderlineRuns',
    'parseInlineMarkdownRuns',
    'appendInnerStrikeOrUnderline',
    'projectLink',
    'appendInlineTokens',
    'parseCanvasFontHints',
    'buildCanvasRunFont',
    'wrapRichCanvasLines',
    'drawRichCanvasLine',
    'drawWrappedCanvasText',
    'drawExportWrappedText',
    'wrapExportTableCellLines',
    'measureExportTableLayout',
    'drawExportTable',
  ]);

  // Lightweight DOM node collector to run the REAL live-page appendInlineTokens as oracle
  function makeDomNode(tag = '#fragment') {
    const node = {
      tag,
      children: [],
      textContent: '',
      className: '',
      href: '',
      rel: '',
      addEventListener() {},
      appendChild(c) { this.children.push(c); return c; },
      visibleText() {
        if (this.tag === '#text') return this.textContent;
        if (this.children.length === 0) return this.textContent;
        return this.children.map(c => c.visibleText()).join('');
      },
    };
    return node;
  }

  const drawn = [];
  const strokeCount = { n: 0 };
  const fillRectCount = { n: 0 };
  const mockCtx = {
    font: '13px sans-serif',
    fillStyle: '#1f2328',
    strokeStyle: '#1f2328',
    lineWidth: 1,
    textAlign: 'left',
    textBaseline: 'alphabetic',
    save() {},
    restore() {},
    beginPath() {},
    rect() {},
    clip() {},
    fillRect() { fillRectCount.n++; },
    strokeRect() {},
    moveTo() {},
    lineTo() {},
    stroke() { strokeCount.n++; },
    measureText(str) {
      let w = 0;
      for (const ch of String(str || '')) w += ch.charCodeAt(0) > 255 ? 13 : 7.5;
      return { width: w };
    },
    fillText(str, x, y) {
      drawn.push({ str: String(str), font: this.font, fillStyle: this.fillStyle, x, y });
    },
  };

  const sandbox = {
    tr: s => s,
    bi: (_en, zh) => zh,
    ALLOWED_LINK_RE: /^(?:https?:\/\/\S+|cindy:\/\/session\/\S+)$/i,
    INLINE_INNER_RE: /(~~([^~\n]+)~~)|(<u>([^<\n]+)<\/u>)/g,
    INLINE_TOKEN_RE: /(`[^`\n]+`)|(\[([^\]\n]+)\]\(([^)\s]+)\))|(\*\*\*([^*\n]+)\*\*\*)|(\*\*([^*\n]+)\*\*)|(\*([^*\n]+)\*)|(~~([^~\n]+)~~)|(<u>([^<\n]+)<\/u>)/g,
    EXPORT_TABLE_PAD_X: 10,
    EXPORT_TABLE_PAD_Y: 7,
    EXPORT_TABLE_MAX_ROW_H: 1600,
    EXPORT_TABLE_MAX_TOTAL_H: 6400,
    document: {
      documentElement: { dataset: { theme: 'light' } },
      createElement: tag => makeDomNode(tag),
      createTextNode: text => { const n = makeDomNode('#text'); n.textContent = String(text); return n; },
    },
    getSortedTableCols: d => Object.entries(d.cols).sort((a, b) => a[1].i - b[1].i),
    getSortedTableRows: d => Object.entries(d.rows).sort((a, b) => a[1].i - b[1].i),
    resolveFontSize: () => 13,
    resolveFillColor: () => '#ffffff',
    isDarkHex: () => false,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);

  // Oracle helper: visible text rendered by live page appendInlineTokens
  const domVisibleFor = text => text.split('\n').map(line => {
    const root = makeDomNode('div');
    sandbox.appendInlineTokens(root, line, { editable: false });
    return root.visibleText();
  }).join('\n');

  const cases = [
    { name: 'literal multiply operator', input: '数量：12*30', expected: '数量：12*30' },
    { name: 'cross-line unpaired stars', input: '单价 12 * 30\n合计 40 * 50', expected: '单价 12 * 30\n合计 40 * 50' },
    { name: 'unpaired bold/italic/backtick/tilde', input: '**未闭合粗体\n*单个星号\n`未闭合反引号\n~~未闭合波浪\n约 ~10%', expected: '**未闭合粗体\n*单个星号\n`未闭合反引号\n~~未闭合波浪\n约 ~10%' },
    { name: 'stars and marks inside inline code', input: '公式 `a * b + c` 与 `**raw** ~~raw~~`', expected: '公式 a * b + c 与 **raw** ~~raw~~' },
    { name: 'paired bold italic strike underline link', input: '**粗体** *斜体* ***粗斜*** ~~删掉~~ <u>下划</u> [文档](https://example.com/a)', expected: '粗体 斜体 粗斜 删掉 下划 文档' },
    { name: 'nested bold wrapping strike/underline', input: '**重点 ~~旧值~~ <u>新值</u>**', expected: '重点 旧值 新值' },
    { name: 'disallowed link stays literal', input: '安全：[bad](javascript:alert(1))', expected: '安全：[bad](javascript:alert(1))' },
  ];

  // 1. Verify exact 1:1 equivalence with live DOM appendInlineTokens on every single case!
  for (const tc of cases) {
    const domOut = domVisibleFor(tc.input);
    assert.equal(domOut, tc.expected, `DOM oracle mismatch for ${tc.name}`);

    // (a) Full-board & region table export (drawExportTable)
    drawn.length = 0;
    const tDoc = {
      doc_id: 'e77',
      data: {
        type: 'table', x: 0, y: 0, head: false,
        cols: { c1: { i: 0, w: 600 } },
        rows: { r1: { i: 0, c1: tc.input } },
      },
    };
    const tLayout = sandbox.drawExportTable(mockCtx, tDoc, tDoc.data, { x: 0, y: 0, w: 600, h: 60 }, { isDark: false, fgHex: '#1f2328' });
    assert.equal(tLayout.clippedCells.length, 0);
    const tableVisible = tLayout.rowLayouts[0].cells[0].visibleLines.map(l => l.plainText).join('\n');
    assert.equal(tableVisible, domOut, `table layout mismatch for ${tc.name}`);
    assert.equal(drawn.map(d => d.str).join(''), domOut.replace(/\n/g, ''), `table drawn chars mismatch for ${tc.name}`);

    // (b) Full-board shape/text export (drawExportWrappedText)
    drawn.length = 0;
    mockCtx.font = '15px -apple-system, sans-serif';
    mockCtx.fillStyle = '#1f2328';
    sandbox.drawExportWrappedText(mockCtx, tc.input, 0, 0, 600, 400, 20, 'left', 'top');
    assert.equal(drawn.map(d => d.str).join(''), domOut.replace(/\n/g, ''), `drawExportWrappedText mismatch for ${tc.name}`);

    // (c) Region shot shape/text export (drawWrappedCanvasText)
    drawn.length = 0;
    mockCtx.font = '15px -apple-system, sans-serif';
    mockCtx.fillStyle = '#1f2328';
    sandbox.drawWrappedCanvasText(mockCtx, tc.input, 0, 0, 600, 400, 20, 'left');
    assert.equal(drawn.map(d => d.str).join(''), domOut.replace(/\n/g, ''), `drawWrappedCanvasText mismatch for ${tc.name}`);
  }

  // 2. Verify rich styling actually applies on Canvas (bold font 600, italic font, monospace code + bg, link blue + underline)
  drawn.length = 0;
  strokeCount.n = 0;
  fillRectCount.n = 0;
  const styledDoc = {
    doc_id: 'e78',
    data: {
      type: 'table', x: 0, y: 0, head: false,
      cols: { c1: { i: 0, w: 600 } },
      rows: { r1: { i: 0, c1: '**加粗** *斜体* `a*b` ~~删除~~ [链接](https://example.com)' } },
    },
  };
  sandbox.drawExportTable(mockCtx, styledDoc, styledDoc.data, { x: 0, y: 0, w: 600, h: 60 }, { isDark: false, fgHex: '#1f2328' });
  assert.ok(drawn.some(d => d.str === '加粗' && /600/.test(d.font)), 'paired bold must render with 600 font weight');
  assert.ok(drawn.some(d => d.str === '斜体' && /italic/.test(d.font)), 'paired italic must render with italic font');
  assert.ok(drawn.some(d => d.str === 'a*b' && /monospace/.test(d.font)), 'inline code must preserve * and render monospace');
  assert.ok(drawn.some(d => d.str === '链接' && d.fillStyle === '#2563eb'), 'valid link must render with link accent color');
  assert.ok(strokeCount.n >= 2, 'strike and link underline must draw line strokes');
});
