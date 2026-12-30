'use strict';

// M11.4c 生产版续做接手的测试环境：同一个假宿主上起多个生产后台（plugin/main.js 的 createBoardBackend），
// 授权只走页面专用工具 board_page_resume 写的允许；不再有 policy.authorize。
// 设 M114_MAIN=<路径> 可换成别的 main.js（用于在改前代码上确认新测试是红的）。

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { createM11Host, actorIdFor } = require('./m11-fixture.cjs');

const MAIN_PATH = process.env.M114_MAIN ? path.resolve(process.env.M114_MAIN) : path.resolve(__dirname, '../../main.js');
const { createBoardBackend } = require(MAIN_PATH);

const sha256Hex = text => crypto.createHash('sha256').update(Buffer.from(String(text), 'utf8')).digest('hex');
// 与 plugin/main.js computeMsgRev 同式
const computeMsgRev = (messageId, msg) => sha256Hex(JSON.stringify([messageId, msg?.text ?? '', msg?.editedAt ?? 0, msg?.sentAt ?? 0,
  msg?.sentSeq ?? 0])).slice(0, 16);

function createM114Env(t, limits = {}) {
  const m = createM11Host(t);

  // 在下一次 db.batch 提交前插入一段动作（模拟别的任务抢在最后一刻写入）
  const origLibrary = m.raw.library;
  let batchHook = null;
  let hookActive = false;
  m.raw.library = async request => {
    if (request?.op === 'db.batch' && batchHook && !hookActive) {
      const fn = batchHook;
      hookActive = true;
      try {
        if (!await fn(request)) batchHook = null;
      } finally {
        hookActive = false;
      }
    }
    return origLibrary(request);
  };
  // docs/*.md 快照写失败开关
  const origFs = m.raw.fs;
  let failMd = false;
  m.raw.fs = async request => {
    if (failMd && request?.op === 'write' && typeof request.path === 'string' && request.path.endsWith('.md')) {
      return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Simulated snapshot write failure' };
    }
    return origFs(request);
  };
  t.after(() => {
    m.raw.library = origLibrary;
    m.raw.fs = origFs;
  });

  let callSeq = 0;
  // 生产后台：页面与 agent 共用同一个后台（真机所有任务共用一个插件后台），身份只看宿主注入的 session_context
  function spawn(opts = limits) {
    const backend = createBoardBackend(m.host, opts);
    const call = async (tool, args = {}, ctx = m.ctxFor('sess-default')) => {
      const callId = `m114-${++callSeq}`;
      m.raw.activeCalls.add(callId);
      try {
        return await backend.handle({ tool, callId, args: { ...args, session_context: ctx } });
      } catch (err) {
        return { ok: false, errorCode: err?.code || 'BOARD_FAILED', message: err?.message || String(err) };
      }
    };
    return { backend, call };
  }
  const humanRunner = spawn();

  // 页面调用：同一任务的页面带的 session_context 与 agent 相同，只多 expectedSession（真机 P5）
  const page = (runner, sessionId, action, args = {}, ctx = m.ctxFor(sessionId)) =>
    runner.call('board_page_resume', { action, expectedSession: sessionId, ...args }, ctx);
  const seqOf = async ctx => (await humanRunner.call('board_open', {}, ctx)).seq;

  async function grantEnable(runner, board, sessionId) {
    const res = await page(runner, sessionId, 'grant', { recordId: board.recordId, expectedSeq: await seqOf(m.ctxFor(sessionId)) });
    assert.equal(res.ok, true, `page grant(enable) failed: ${JSON.stringify(res)}`);
    return res;
  }
  async function listItem(runner, sessionId, key) {
    const list = await page(runner, sessionId, 'list');
    assert.equal(list.ok, true, JSON.stringify(list));
    return list.items.find(item => item.key === key) ?? null;
  }
  async function grantClaim(runner, sessionId, { bindingId, itemId }) {
    const item = await listItem(runner, sessionId, `${bindingId}:${itemId}`);
    assert.ok(item, 'item must be listed');
    const res = await page(runner, sessionId, 'grant', { bindingId, itemId, expectedGeneration: item.generation, expectedRevision: item.revision });
    assert.equal(res.ok, true, `page grant(claim) failed: ${JSON.stringify(res)}`);
    return { ...res, item };
  }
  async function enableWork(iso, { board, itemId, sessionId, requestId = 'en-m114-1', ctx = m.ctxFor(sessionId) }) {
    await grantEnable(iso, board, sessionId);
    const res = await iso.call('board_checkpoint', {
      action: 'enable', boardKey: board.boardKey, itemId, recordId: board.recordId, expectedSeq: await seqOf(ctx), requestId,
    }, ctx);
    assert.equal(res.ok, true, `enableWork(${itemId}) failed: ${JSON.stringify(res)}`);
    return res;
  }
  // 接收方会话在自己的页面点「允许本任务接手」，再由接收方 agent claim
  async function claimWork(iso, { board, bindingId, itemId, sessionId, requestId = `claim-${sessionId}`, ctx = m.ctxFor(sessionId) }) {
    const { item } = await grantClaim(iso, sessionId, { bindingId, itemId });
    return iso.call('board_checkpoint', {
      action: 'claim', boardKey: board.boardKey, bindingId, itemId, expectedRevision: item.revision, requestId,
    }, ctx);
  }

  async function readAllDelta(iso, { bindingId, itemId, limit }, ctx) {
    let page0 = await iso.call('board_read', { op: 'resume', bindingId, itemId, mode: 'delta', ...(limit ? { limit } : {}) }, ctx);
    assert.equal(page0.ok, true, `readAllDelta page 1 failed: ${JSON.stringify(page0)}`);
    const pages = [page0];
    let guard = 0;
    while (page0.hasMore) {
      guard += 1;
      assert.ok(guard <= 30, 'readAllDelta exceeded guard');
      page0 = await iso.call('board_read', { op: 'resume', bindingId, itemId, pageToken: page0.nextPageToken }, ctx);
      assert.equal(page0.ok, true, `readAllDelta page ${guard + 1} failed: ${JSON.stringify(page0)}`);
      pages.push(page0);
    }
    return { pages, lastPage: page0, completionToken: page0.completionToken };
  }

  async function currentRecord(board, ctx) {
    const opened = await humanRunner.call('board_open', {}, ctx);
    const rec = (await humanRunner.call('board_read', { op: 'get', collection: 'elements', doc_id: board.recordId }, ctx)).docs[0];
    return { seq: opened.seq, recordVersion: rec.version, recordDoc: rec };
  }

  // 事件时间逐次递增：M10 不收比已记录更旧的事件
  let eventClock = Date.UTC(2026, 11, 13, 8, 0);
  const progressPayload = (board, cur, itemId, opId, extra = {}) => ({
    boardKey: board.boardKey, expectedSeq: cur.seq, project: '续做测试',
    event: {
      requestId: opId, itemId, recordId: board.recordId, recordVersion: cur.recordVersion,
      kind: 'delivered', title: '续做事件', nextStep: '继续推进', owner: '林舟',
      source: `src-${opId}`, checkedAt: new Date(eventClock += 60_000).toISOString(), ...extra,
    },
  });

  async function deliveredComment(board, sessionId, on, text) {
    const ctx = m.ctxFor(sessionId);
    const c = await humanRunner.call('board_page_comment', {
      expectedSession: sessionId, action: 'create', on, at: { x: 80, y: 120 }, text,
    }, ctx);
    assert.equal(c.ok, true, JSON.stringify(c));
    const sent = await humanRunner.call('board_page_comment', {
      expectedSession: sessionId, action: 'sent', thread_id: c.thread_id, expect: text, sentAt: Date.now(),
    }, ctx);
    assert.equal(sent.ok, true, JSON.stringify(sent));
    return c;
  }

  return {
    m, humanRunner, spawn, page, seqOf, grantEnable, grantClaim, listItem, enableWork, claimWork, readAllDelta, currentRecord,
    progressPayload, deliveredComment, actorIdFor, sha256Hex, computeMsgRev, MAIN_PATH,
    onNextDbBatch(fn) { batchHook = fn; },
    clearDbBatchHook() { batchHook = null; },
    setFailMdWrites(flag) { failMd = Boolean(flag); },
    mdPath: () => path.join(m.raw.workdir, 'docs/board.md'),
    readMd: () => fs.readFileSync(path.join(m.raw.workdir, 'docs/board.md'), 'utf8'),
  };
}

module.exports = { createM114Env, sha256Hex, computeMsgRev, actorIdFor };
