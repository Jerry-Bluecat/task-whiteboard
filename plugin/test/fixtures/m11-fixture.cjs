'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { createBoardBackend } = require('../../main.js');
const { createFakeHost } = require('../../../work/agy-preview/fake-host.cjs');

const TRUSTED_ACTOR_ID = /^[a-z0-9:_-]{4,128}$/i;

function sha256Hex(text) {
  return crypto.createHash('sha256').update(Buffer.from(String(text), 'utf8')).digest('hex');
}

// Mirrors plugin/main.js actorIdFor(context)
function actorIdFor(context) {
  if (typeof context?.actor_id === 'string' && TRUSTED_ACTOR_ID.test(context.actor_id)) {
    return 'ext:' + sha256Hex('ext:' + context.actor_id).slice(0, 16);
  }
  return 'ses:' + sha256Hex('ses:' + String(context?.session_id ?? '')).slice(0, 16);
}

/**
 * Wraps createFakeHost so:
 * 1) `library({ op: 'stat', path: 'boards/<key>/board.sqlite' })` reflects whether
 *    that in-memory SQLite DB has actually been opened/created (enabling realistic
 *    cold-start & independent-backend restart tests).
 * 2) Records library telemetry (`stat`, `db.open`, `db.migrate`, SQL writes) for
 *    strict read-only / zero-DB-creation assertions.
 * 3) Supports spawning multiple independent `createBoardBackend(host)` instances
 *    against the same shared in-memory DB.
 */
function createM11Host(t) {
  const raw = createFakeHost();
  t.after(() => raw.close());

  const openedDbPaths = new Set();
  const telemetry = {
    statCalls: [],
    dbOpenCalls: [],
    dbMigrateCalls: [],
    dbWriteSqls: [],
  };

  function resetTelemetry() {
    telemetry.statCalls.length = 0;
    telemetry.dbOpenCalls.length = 0;
    telemetry.dbMigrateCalls.length = 0;
    telemetry.dbWriteSqls.length = 0;
  }

  const host = Object.create(raw, {
    library: {
      value: async request => {
        const op = request?.op;
        // 只数白板库。task-boards.sqlite 记的是「哪个任务看哪块、Windows 文件夹的写法」，读板时也会用到
        if (request?.dbPath === 'task-boards.sqlite') return raw.library(request);
        if (op === 'stat') {
          telemetry.statCalls.push(request.path);
          if (typeof request.path === 'string' && openedDbPaths.has(request.path)) {
            return { ok: true, path: request.path, bytes: 4096, kind: 'file' };
          }
          return raw.library(request);
        }
        if (op === 'db.open') {
          telemetry.dbOpenCalls.push(request.dbPath);
          const res = await raw.library(request);
          if (res?.ok && typeof request.dbPath === 'string') {
            openedDbPaths.add(request.dbPath);
          }
          return res;
        }
        if (op === 'db.migrate') {
          telemetry.dbMigrateCalls.push({ dbPath: request.dbPath, targetVersion: request.targetVersion });
        }
        if (op === 'db.exec' && typeof request.sql === 'string') {
          const head = request.sql.trim().split(/\s+/)[0]?.toUpperCase();
          if (['CREATE', 'ALTER', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'DROP'].includes(head)) {
            telemetry.dbWriteSqls.push(request.sql);
          }
        }
        if (op === 'db.batch' && Array.isArray(request.statements)) {
          for (const st of request.statements) {
            if (typeof st?.sql === 'string') telemetry.dbWriteSqls.push(st.sql);
          }
        }
        return raw.library(request);
      },
    },
  });

  let callSeq = 0;

  function ctxFor(sessionId, extra = {}) {
    return {
      session_id: sessionId,
      workdir: raw.workdir,
      workdir_is_local: true,
      workdir_is_read_only: false,
      ...extra,
    };
  }

  function spawnBackend() {
    const backend = createBoardBackend(host);
    const call = (tool, args = {}, ctx = ctxFor('sess-a')) => {
      const callId = `m11-${++callSeq}`;
      raw.activeCalls.add(callId);
      return backend.handle({ tool, callId, args: { ...args, session_context: ctx } });
    };
    return { backend, call };
  }

  async function dbExec(dbPath, sql, params = []) {
    // Bypass telemetry via raw.library for test-only fixture seeding & inspection
    const res = await raw.library({ op: 'db.exec', dbPath, sql, params });
    assert.equal(res.ok, true, `fixture dbExec failed (${sql}): ${JSON.stringify(res)}`);
    return res;
  }

  async function listTables(dbPath) {
    const { rows } = await dbExec(dbPath, "SELECT name FROM sqlite_master WHERE type IN ('table','view') ORDER BY name");
    return rows.map(r => r.name);
  }

  async function userVersion(dbPath) {
    const res = await raw.library({ op: 'db.userVersion', dbPath });
    assert.equal(res.ok, true, JSON.stringify(res));
    return res.version;
  }

  async function computeHistoryDigest(dbPath, upToSeq) {
    let hex = 'm11-v1';
    if (!Number.isSafeInteger(upToSeq) || upToSeq <= 0) return hex;
    const { rows } = await dbExec(
      dbPath,
      `SELECT seq, collection, doc_id, op, version, data, actor, actor_id, committedAt, batch, revert_of
       FROM board_changes WHERE seq <= ? ORDER BY seq ASC`,
      [upToSeq],
    );
    for (const r of rows) {
      const tuple = [
        r.seq,
        r.collection,
        r.doc_id,
        r.op,
        r.version,
        r.data ?? null,
        r.actor,
        r.actor_id ?? null,
        r.committedAt,
        r.batch ?? null,
        r.revert_of ?? null,
      ];
      hex = sha256Hex(`${hex}\n${JSON.stringify(tuple)}`);
    }
    return hex;
  }

  async function createResumeTables(dbPath) {
    await dbExec(dbPath, `CREATE TABLE IF NOT EXISTS resume_binding (
      binding_id TEXT PRIMARY KEY,
      board_key TEXT,
      board_epoch TEXT,
      record_id TEXT
    )`);
    await dbExec(dbPath, `CREATE TABLE IF NOT EXISTS resume_checkpoint (
      binding_id TEXT,
      item_id TEXT,
      reader_ref TEXT,
      board_key TEXT,
      board_epoch TEXT,
      record_id TEXT,
      generation INTEGER,
      revision INTEGER,
      confirmed_seq INTEGER,
      history_digest TEXT,
      PRIMARY KEY(binding_id, item_id, reader_ref)
    )`);
  }

  async function seedBinding(dbPath, { bindingId, boardKey, boardEpoch = 'epoch-1', recordId }) {
    await createResumeTables(dbPath);
    await dbExec(
      dbPath,
      'INSERT OR REPLACE INTO resume_binding (binding_id, board_key, board_epoch, record_id) VALUES (?, ?, ?, ?)',
      [bindingId, boardKey, boardEpoch, recordId],
    );
  }

  async function seedCheckpoint(dbPath, {
    bindingId,
    itemId,
    readerRef,
    boardKey,
    boardEpoch = 'epoch-1',
    recordId,
    generation = 1,
    revision = 1,
    confirmedSeq,
    historyDigest,
  }) {
    await createResumeTables(dbPath);
    const digest = historyDigest !== undefined ? historyDigest : await computeHistoryDigest(dbPath, confirmedSeq);
    await dbExec(
      dbPath,
      `INSERT OR REPLACE INTO resume_checkpoint
       (binding_id, item_id, reader_ref, board_key, board_epoch, record_id, generation, revision, confirmed_seq, history_digest)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [bindingId, itemId, readerRef, boardKey, boardEpoch, recordId, generation, revision, confirmedSeq, digest],
    );
    return { confirmedSeq, historyDigest: digest };
  }

  async function initManagedBoard(runner, ctx, progressOverrides = {}) {
    const opened = await runner.call('board_open', {}, ctx);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const created = await runner.call('board_progress', {
      boardKey: opened.boardKey,
      expectedSeq: opened.seq,
      project: '续做测试',
      goal: '验证跨会话可靠补读',
      specVersion: 'r4.0',
      stage: '分批做',
      conclusion: '等待续做回归验证',
      nextStep: '验证补读窗口与边界',
      owner: '林舟',
      pending: '无',
      verifiedVersion: '待验证',
      verifiedScope: '待验证',
      evidence: '待验证',
      ...progressOverrides,
    }, ctx);
    assert.equal(created.ok, true, `initManagedBoard failed: ${JSON.stringify(created)}`);
    return {
      boardKey: opened.boardKey,
      dbPath: `boards/${opened.boardKey}/board.sqlite`,
      seq: created.seq,
      targets: created.targets,
      recordId: created.targets.recordId,
    };
  }

  return {
    raw,
    host,
    telemetry,
    resetTelemetry,
    openedDbPaths,
    ctxFor,
    spawnBackend,
    dbExec,
    listTables,
    userVersion,
    computeHistoryDigest,
    createResumeTables,
    seedBinding,
    seedCheckpoint,
    initManagedBoard,
  };
}

module.exports = {
  sha256Hex,
  actorIdFor,
  createM11Host,
};
