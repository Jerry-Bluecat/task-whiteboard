'use strict';

// 离线全链路集成测试：真实子进程 MCP (bridge/daily/mcp.cjs) + 真实 Node worker (plugin/node/worker.cjs) + 真实 plugin/main.js + 内存假 Cindy 宿主
// 全部运行在 /private/tmp 下的临时目录，严禁触碰真实 ~/.cindy-whiteboard、真实白板或真机配置。

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { WIN, slash, assertMode } = require('./platform.cjs');
const { spawn, spawnSync } = require('node:child_process');
const vm = require('node:vm');

const { createFakeHost } = require('../../../work/agy-preview/fake-host.cjs');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const MAIN_FILE = path.join(REPO_ROOT, 'plugin/main.js');
const WORKER_FILE = path.join(REPO_ROOT, 'plugin/node/worker.cjs');
const ACCESS_CLI = path.join(REPO_ROOT, 'bridge/daily/access.cjs');
const MCP_CLI = path.join(REPO_ROOT, 'bridge/daily/mcp.cjs');

function tempRoot() {
  return process.platform === 'darwin' && fs.existsSync('/private/tmp') ? '/private/tmp' : fs.realpathSync(os.tmpdir());
}

function sendRawSocketLine(sockPath, obj, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: sockPath });
    let buf = '';
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('raw socket timeout')); }, timeoutMs);
    socket.on('connect', () => socket.write(JSON.stringify(obj) + '\n'));
    socket.on('data', chunk => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        clearTimeout(timer);
        socket.destroy();
        resolve(JSON.parse(buf.slice(0, nl)));
      }
    });
    socket.on('error', err => { clearTimeout(timer); reject(err); });
  });
}

function spawnMcp(t, client, env) {
  const child = spawn(process.execPath, [MCP_CLI, '--client', client, '--text-only'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  let stderrBuf = '';
  const pending = new Map();
  let nextId = 1;
  child.stdout.on('data', chunk => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    }
  });
  child.stderr.on('data', chunk => { stderrBuf += chunk.toString('utf8'); });
  t.after(async () => {
    if (child.exitCode === null) {
      child.stdin.end();
      await new Promise(resolve => {
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 1000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
  });
  const callTool = (name, args = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout: ${name} (stderr=${stderrBuf})`)); }, 8000);
    pending.set(id, { resolve, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  });
  return { child, callTool, getStderr: () => stderrBuf };
}

async function bootRealWorkerWithFakeCindy(t, env) {
  assert.ok(fs.existsSync(WORKER_FILE), `plugin/node/worker.cjs not yet present (${WORKER_FILE})`);

  const fake = createFakeHost();
  let hostMessageHandler = null;
  const hostErrors = [];
  const toolReplies = new Map();
  let rpcSeq = 0;
  const pendingRpc = new Map();
  let workerBuf = '';
  let workerStderr = '';

  const worker = spawn(process.execPath, [WORKER_FILE], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  worker.stderr.on('data', chunk => { workerStderr += chunk.toString('utf8'); });
  worker.stdout.on('data', chunk => {
    workerBuf += chunk.toString('utf8');
    let nl;
    while ((nl = workerBuf.indexOf('\n')) >= 0) {
      const line = workerBuf.slice(0, nl).trim();
      workerBuf = workerBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pendingRpc.has(msg.id)) {
        const entry = pendingRpc.get(msg.id);
        pendingRpc.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.resolve({ ok: false, errorCode: msg.error.message || 'RPC_ERROR' });
        else entry.resolve({ ok: true, result: msg.result });
      } else if (msg.method && hostMessageHandler) {
        // 按真实 Cindy 宿主事件格式转发 node-notification，不吞异常
        Promise.resolve(hostMessageHandler({
          type: 'event',
          name: 'node-notification',
          method: msg.method,
          params: msg.params,
        })).catch(err => {
          hostErrors.push(err);
        });
      }
    }
  });

  async function stopWorker() {
    if (worker.exitCode === null) {
      worker.stdin.end();
      await new Promise(resolve => {
        const timer = setTimeout(() => { try { worker.kill('SIGKILL'); } catch {} resolve(); }, 1000);
        worker.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
  }
  t.after(async () => {
    await stopWorker();
    fake.close();
  });

  const cindy = {
    library: req => fake.library(req),
    fs: req => fake.fs(req),
    onHostMessage(fn) {
      hostMessageHandler = fn;
    },
    async send(msg) {
      if (msg && msg.type === 'tool-result' && toolReplies.has(msg.callId)) {
        const resolve = toolReplies.get(msg.callId);
        toolReplies.delete(msg.callId);
        resolve(msg.result.structuredContent);
      }
    },
    node: {
      request({ method, params, timeoutMs = 10_000 }) {
        const id = ++rpcSeq;
        return new Promise(resolve => {
          const timer = setTimeout(() => {
            pendingRpc.delete(id);
            resolve({ ok: false, errorCode: 'RPC_TIMEOUT' });
          }, timeoutMs);
          pendingRpc.set(id, { resolve, timer });
          worker.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });
      },
    },
  };

  vm.runInNewContext(fs.readFileSync(MAIN_FILE, 'utf8').replace('{ taskBoards: true }', '{}'), {
    cindy, TextEncoder, TextDecoder, URL, console, setTimeout, clearTimeout, crypto: globalThis.crypto,
  }, { filename: MAIN_FILE });
  assert.equal(typeof hostMessageHandler, 'function', 'main.js must register onHostMessage');

  // 触发 node-status running，确保 main.js 调 wb/attach 附着到常驻 worker
  await hostMessageHandler({ type: 'event', name: 'node-status', state: 'running' });

  let cSeq = 0;
  function callCindy(tool, args, ctx) {
    const callId = `cindy-${++cSeq}`;
    fake.activeCalls.add(callId);
    return new Promise((resolve, reject) => {
      toolReplies.set(callId, resolve);
      Promise.resolve(hostMessageHandler({ type: 'tool-call', callId, tool, args: { ...args, session_context: ctx } })).catch(reject);
    });
  }

  const sockPath = path.join(env.HOME, '.cindy-whiteboard', 'board.sock');
  const deadline = Date.now() + 4000;
  while (!fs.existsSync(sockPath) && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(fs.existsSync(sockPath), `worker did not create ${sockPath} (stderr=${workerStderr})`);

  return {
    fake, worker, stopWorker, callCindy, sockPath,
    assertNoHostErrors() {
      assert.equal(hostErrors.length, 0, `unexpected host handler errors: ${hostErrors.map(e => e.stack || e).join('\n')}`);
    },
  };
}

test('M12 offline integration: real MCP subprocess + real Node worker + fake Cindy host enforce auth, isolation, replay/expiry, cross-client refusal, idempotency, progress protection, revoke, and disconnect', async t => {
  const home = fs.mkdtempSync(path.join(tempRoot(), 'cw-i-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home };

  const projAuth = slash(path.join(home, 'proj-auth'));
  const projOther = slash(path.join(home, 'proj-other'));
  fs.mkdirSync(projAuth);
  fs.mkdirSync(projOther);

  const runAccess = (...args) => spawnSync(process.execPath, [ACCESS_CLI, ...args], { env, encoding: 'utf8' });
  assert.equal(runAccess('init').status, 0);
  assert.equal(runAccess('grant', '--client', 'codex', '--project', projAuth, '--access', 'rw').status, 0);
  assert.equal(runAccess('grant', '--client', 'agy', '--project', projAuth, '--access', 'ro').status, 0);

  const host = await bootRealWorkerWithFakeCindy(t, env);
  const ctxCindy = { session_id: 'sess-cindy-1', workdir: projAuth, workdir_is_local: true, workdir_is_read_only: false };

  // 在 Cindy 侧先建好进度区（受保护）+ 两条普通文字 + 一条评论（验证投影只出普通文字，不含进度区与评论）
  const openCindy = await host.callCindy('board_open', {}, ctxCindy);
  assert.equal(openCindy.ok, true);
  const prog = await host.callCindy('board_progress', {
    boardKey: openCindy.boardKey, expectedSeq: openCindy.seq, project: '日常集成',
    goal: '验证隔离', specVersion: 'r4.0', stage: '分批做', conclusion: '进行中',
    nextStep: '联调', owner: '林舟', pending: '无',
    verifiedVersion: '待验证', verifiedScope: '待验证', evidence: '待验证',
  }, ctxCindy);
  assert.equal(prog.ok, true, JSON.stringify(prog));
  const plainWrite = await host.callCindy('board_write', {
    writes: [
      { op: 'set', collection: 'elements', doc_id: 'e500', data: { type: 'text', text: 'Cindy 写的普通文字 A', x: 10, y: 20 } },
      { op: 'set', collection: 'elements', doc_id: 'e501', data: { type: 'text', text: 'Cindy 写的普通文字 B', x: 30, y: 40 } },
      { op: 'set', collection: 'elements', doc_id: 'e502', data: { type: 'text', text: '交付路线', x: 100, y: 2000 } },
    ],
  }, ctxCindy);
  assert.equal(plainWrite.ok, true);
  const commentCreate = await host.callCindy('board_page_comment', {
    expectedSession: 'sess-cindy-1', action: 'create', on: 'e500', at: { x: 10, y: 20 }, text: '仅内部可见的评论秘密',
  }, ctxCindy);
  assert.equal(commentCreate.ok, true);

  const codex = spawnMcp(t, 'codex', env);
  const agy = spawnMcp(t, 'agy', env);

  // 1) 未授权项目被拒（显式 NOT_AUTHORIZED）
  const unauth = await codex.callTool('whiteboard_status', { project: projOther });
  assert.equal(unauth.result.isError, true);
  assert.equal(unauth.result.structuredContent.errorCode, 'NOT_AUTHORIZED');

  // 2) 授权项目：codex 为 rw，agy 为 ro
  const stCodex = await codex.callTool('whiteboard_status', { project: projAuth });
  assert.equal(stCodex.result.isError, false, JSON.stringify(stCodex));
  assert.equal(stCodex.result.structuredContent.access, 'rw');
  assert.equal(stCodex.result.structuredContent.boardKey, openCindy.boardKey);
  assert.ok(Number.isSafeInteger(stCodex.result.structuredContent.seq) && stCodex.result.structuredContent.seq > 0);

  const stAgy = await agy.callTool('whiteboard_status', { project: projAuth });
  assert.equal(stAgy.result.isError, false);
  assert.equal(stAgy.result.structuredContent.access, 'ro');

  // 3) 只读端 agy 写板被拒（READ_ONLY）
  const agyWriteRo = await agy.callTool('whiteboard_write', {
    project: projAuth, requestId: 'agy_ro_write_01', expectedSeq: stAgy.result.structuredContent.seq, text: '只读不能写', x: 0, y: 0,
  });
  assert.equal(agyWriteRo.result.isError, true);
  assert.equal(agyWriteRo.result.structuredContent.errorCode, 'READ_ONLY');

  // 4) 读板投影与分页：核对普通文字内容、排除所有受保护进度区目标与评论，验证 after/limit 分页
  const protectedIds = new Set([
    prog.targets.containerId, prog.targets.titleId, prog.targets.conclusionId,
    prog.targets.recordId, prog.targets.decisionId, prog.targets.goalId,
    ...(prog.targets.stationIds || []),
  ].filter(Boolean));
  const rdAll = await codex.callTool('whiteboard_read', { project: projAuth, after: 0, limit: 50 });
  assert.equal(rdAll.result.isError, false, JSON.stringify(rdAll));
  for (const el of rdAll.result.structuredContent.elements) {
    assert.ok(!protectedIds.has(el.id), `protected progress element ${el.id} must be excluded from read projection`);
  }
  // 进度区内的静态路线标题（「交付路线」）不得外露，但进度区外的同名普通文字 e502 必须保留（禁止靠硬编码文案过滤）
  const routeLabels = rdAll.result.structuredContent.elements.filter(el => el.text === '交付路线');
  assert.deepEqual(routeLabels.map(el => el.id), ['e502'],
    `progress static route label must be excluded while ordinary same-text e502 stays readable, got ${JSON.stringify(routeLabels)}`);
  assert.ok(!JSON.stringify(rdAll).includes('仅内部可见的评论秘密'), 'comments must never leak into read projection');

  const rdPage1 = await codex.callTool('whiteboard_read', { project: projAuth, after: 499, limit: 1 });
  assert.equal(rdPage1.result.isError, false, JSON.stringify(rdPage1));
  assert.equal(rdPage1.result.structuredContent.elements.length, 1);
  // 0.12.1：Cindy 写的块对外部端 own 为 false
  assert.deepEqual(rdPage1.result.structuredContent.elements[0], {
    id: 'e500', version: 1, type: 'text', text: 'Cindy 写的普通文字 A', x: 10, y: 20, own: false,
  });
  assert.equal(rdPage1.result.structuredContent.nextAfter, 500);

  const rdPage2 = await codex.callTool('whiteboard_read', { project: projAuth, after: rdPage1.result.structuredContent.nextAfter, limit: 10 });
  assert.equal(rdPage2.result.isError, false, JSON.stringify(rdPage2));
  assert.deepEqual(rdPage2.result.structuredContent.elements, [
    { id: 'e501', version: 1, type: 'text', text: 'Cindy 写的普通文字 B', x: 30, y: 40, own: false },
    { id: 'e502', version: 1, type: 'text', text: '交付路线', x: 100, y: 2000, own: false },
  ]);
  assert.equal(rdPage2.result.structuredContent.nextAfter, null);

  // 5) codex 新建文字 + 同号重试（不重复创建）+ 同号异文拒收 + 错误 seq/version 拒收 + 正确更新并读回核对内容
  const curSeq = stCodex.result.structuredContent.seq;
  const create1 = await codex.callTool('whiteboard_write', {
    project: projAuth, requestId: 'codex_create_01', expectedSeq: curSeq, text: 'Codex 新建文字', x: 300, y: 400,
  });
  assert.equal(create1.result.isError, false, JSON.stringify(create1));
  const createdId = create1.result.structuredContent.id;
  const createdSeq = create1.result.structuredContent.seq;
  assert.equal(create1.result.structuredContent.version, 1);

  // 同号同文重试不重复创建，返回相同 id/version
  const createReplay = await codex.callTool('whiteboard_write', {
    project: projAuth, requestId: 'codex_create_01', expectedSeq: curSeq, text: 'Codex 新建文字', x: 300, y: 400,
  });
  assert.equal(createReplay.result.isError, false, JSON.stringify(createReplay));
  assert.equal(createReplay.result.structuredContent.id, createdId);
  assert.equal(createReplay.result.structuredContent.version, 1);

  // 同号异文被拒
  const createConflict = await codex.callTool('whiteboard_write', {
    project: projAuth, requestId: 'codex_create_01', expectedSeq: curSeq, text: 'Codex 篡改内容', x: 300, y: 400,
  });
  assert.equal(createConflict.result.isError, true, 'same requestId with different text must fail');

  // 读回核对新建内容与坐标
  const rdAfterCreate = await codex.callTool('whiteboard_read', { project: projAuth, after: 502, limit: 10 });
  assert.equal(rdAfterCreate.result.isError, false);
  const createdEl = rdAfterCreate.result.structuredContent.elements.find(e => e.id === createdId);
  // 0.12.1：自己新建的块读回 own 为 true
  assert.deepEqual(createdEl, { id: createdId, version: 1, type: 'text', text: 'Codex 新建文字', x: 300, y: 400, own: true });

  // 错误版本更新被拒
  const badVer = await codex.callTool('whiteboard_write', {
    project: projAuth, requestId: 'codex_upd_badv', expectedSeq: createdSeq, id: createdId, expectedVersion: 99, text: '错版本',
  });
  assert.equal(badVer.result.isError, true);

  // 正确版本更新自己创建的元素成功，且读回内容与版本精确匹配
  const updOk = await codex.callTool('whiteboard_write', {
    project: projAuth, requestId: 'codex_upd_ok01', expectedSeq: createdSeq, id: createdId, expectedVersion: 1, text: 'Codex 已更新内容',
  });
  assert.equal(updOk.result.isError, false, JSON.stringify(updOk));
  assert.equal(updOk.result.structuredContent.version, 2);
  const seqAfterUpd = updOk.result.structuredContent.seq;

  const rdAfterUpd = await codex.callTool('whiteboard_read', { project: projAuth, after: 502, limit: 10 });
  const updatedEl = rdAfterUpd.result.structuredContent.elements.find(e => e.id === createdId);
  assert.deepEqual(updatedEl, { id: createdId, version: 2, type: 'text', text: 'Codex 已更新内容', x: 300, y: 400, own: true });

  // 6) 跨客户端拒改：给 agy 升权为 rw 后，尝试修改 codex 创建的文字块与进度区均被拒，且原文字未被改动
  assert.equal(runAccess('grant', '--client', 'agy', '--project', projAuth, '--access', 'rw').status, 0);
  const crossClientEdit = await agy.callTool('whiteboard_write', {
    project: projAuth, requestId: 'agy_cross_edit1', expectedSeq: seqAfterUpd, id: createdId, expectedVersion: 2, text: 'AGY 越权修改',
  });
  assert.equal(crossClientEdit.result.isError, true, 'agy must not edit text created by codex');

  const touchProg = await codex.callTool('whiteboard_write', {
    project: projAuth, requestId: 'codex_touch_pg', expectedSeq: seqAfterUpd, id: prog.targets.recordId, expectedVersion: 1, text: '篡改进度',
  });
  assert.equal(touchProg.result.isError, true, 'must not edit protected progress record');

  const touchCindy = await codex.callTool('whiteboard_write', {
    project: projAuth, requestId: 'codex_touch_e5', expectedSeq: seqAfterUpd, id: 'e500', expectedVersion: 1, text: '改 Cindy 元素',
  });
  assert.equal(touchCindy.result.isError, true, 'must not edit Cindy-created text');

  // 确认 codex 元素内容与版本仍为版本 2 未被篡改（由 agy 读：同一块对 agy 的 own 为 false）
  const rdUnchanged = await agy.callTool('whiteboard_read', { project: projAuth, after: 502, limit: 10 });
  assert.deepEqual(rdUnchanged.result.structuredContent.elements.find(e => e.id === createdId), {
    id: createdId, version: 2, type: 'text', text: 'Codex 已更新内容', x: 300, y: 400, own: false,
  });

  // 7) 过期时间戳（STALE_TIMESTAMP）与 nonce 重放（REPLAYED）被拒
  const codexKey = fs.readFileSync(path.join(home, '.cindy-whiteboard', 'codex.key'), 'utf8').trim();
  const sign = (nonce, ts) => crypto.createHmac('sha256', Buffer.from(codexKey, 'hex'))
    .update(JSON.stringify([1, 'codex', projAuth, nonce, ts, 'status', {}])).digest('hex');

  const expiredNonce = crypto.randomBytes(16).toString('hex');
  const expiredTs = Date.now() - 60_000;
  const expReply = await sendRawSocketLine(host.sockPath, {
    v: 1, client: 'codex', project: projAuth, nonce: expiredNonce, ts: expiredTs, op: 'status', args: {}, mac: sign(expiredNonce, expiredTs),
  });
  assert.equal(expReply.ok, false);
  assert.equal(expReply.errorCode, 'STALE_TIMESTAMP');

  const replayNonce = crypto.randomBytes(16).toString('hex');
  const replayTs = Date.now();
  const replayReq = {
    v: 1, client: 'codex', project: projAuth, nonce: replayNonce, ts: replayTs, op: 'status', args: {}, mac: sign(replayNonce, replayTs),
  };
  const firstRaw = await sendRawSocketLine(host.sockPath, replayReq);
  assert.equal(firstRaw.ok, true, JSON.stringify(firstRaw));
  const secondRaw = await sendRawSocketLine(host.sockPath, replayReq);
  assert.equal(secondRaw.ok, false);
  assert.equal(secondRaw.errorCode, 'REPLAYED');

  // 8) 撤销立即生效（不重启 worker）
  assert.equal(runAccess('revoke', '--client', 'codex', '--project', projAuth).status, 0);
  const afterRevoke = await codex.callTool('whiteboard_status', { project: projAuth });
  assert.equal(afterRevoke.result.isError, true);
  assert.equal(afterRevoke.result.structuredContent.errorCode, 'NOT_AUTHORIZED');
  // 未被撤销的 agy 仍可正常读取
  const agyStillOk = await agy.callTool('whiteboard_status', { project: projAuth });
  assert.equal(agyStillOk.result.isError, false);

  // 9) worker 断开后客户端干净报错，不崩溃
  await host.stopWorker();
  const afterStop = await agy.callTool('whiteboard_status', { project: projAuth });
  assert.equal(afterStop.result.isError, true);
  assert.ok(['SOCKET_UNAVAILABLE', 'SOCKET_DISCONNECTED', 'SOCKET_ERROR'].includes(afterStop.result.structuredContent.errorCode),
    `expected clean socket error after worker stop, got ${JSON.stringify(afterStop.result.structuredContent)}`);

  host.assertNoHostErrors();
});

// 0.12.1 P0：真实 MCP 子进程 → 真实 worker → 真实 main.js + 内存宿主。
// status 的 freeSpot、同一块对两端 own 不同、读回自己的新建与修改、冲突一律拒且不重放。
test('P0 offline integration: real worker freeSpot, per-client own on the same block, read back own create/update, conflicts refused and never replayed', async t => {
  const home = fs.mkdtempSync(path.join(tempRoot(), 'cw-p0i-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home };
  const proj = slash(path.join(home, 'proj-p0'));
  fs.mkdirSync(proj);
  const runAccess = (...args) => spawnSync(process.execPath, [ACCESS_CLI, ...args], { env, encoding: 'utf8' });
  assert.equal(runAccess('init').status, 0);
  assert.equal(runAccess('grant', '--client', 'codex', '--project', proj, '--access', 'rw').status, 0);
  assert.equal(runAccess('grant', '--client', 'agy', '--project', proj, '--access', 'rw').status, 0);

  const host = await bootRealWorkerWithFakeCindy(t, env);
  const ctxCindy = { session_id: 'sess-p0-cindy', workdir: proj, workdir_is_local: true, workdir_is_read_only: false };
  const open0 = await host.callCindy('board_open', {}, ctxCindy);
  assert.equal(open0.ok, true);
  const codex = spawnMcp(t, 'codex', env);
  const agy = spawnMcp(t, 'agy', env);

  // 1) 空板 freeSpot 为原点；Cindy 放一个 200×100 方块后，freeSpot 在它正下方 120 处
  const st0 = await codex.callTool('whiteboard_status', { project: proj });
  assert.equal(st0.result.isError, false, JSON.stringify(st0));
  assert.deepEqual(st0.result.structuredContent.freeSpot, { x: 0, y: 0 });
  const cindyWrite = await host.callCindy('board_write', { writes: [
    { op: 'set', collection: 'elements', doc_id: 'e1', data: { type: 'shape', text: 'Cindy 方块', x: 40, y: 60, w: 200, h: 100 } },
  ] }, ctxCindy);
  assert.equal(cindyWrite.ok, true, JSON.stringify(cindyWrite));
  const st1 = await codex.callTool('whiteboard_status', { project: proj });
  assert.deepEqual(st1.result.structuredContent.freeSpot, { x: 40, y: 280 });
  assert.ok(st1.result.content[0].text.includes('x=40, y=280'), st1.result.content[0].text);
  assert.equal(JSON.stringify(st1.result.structuredContent).includes('Cindy 方块'), false, 'status carries no board content');

  // 2) 两端各新建一条合成文字；写入结果标 snapshot deferred 并给读回提示
  const spot = st1.result.structuredContent.freeSpot;
  const cCreate = await codex.callTool('whiteboard_write', {
    project: proj, requestId: 'p0i_codex_new1', expectedSeq: st1.result.structuredContent.seq, text: 'Codex 合成文字', x: spot.x, y: spot.y,
  });
  assert.equal(cCreate.result.isError, false, JSON.stringify(cCreate));
  const cId = cCreate.result.structuredContent.id;
  assert.equal(cCreate.result.structuredContent.snapshot, 'deferred');
  assert.ok(cCreate.result.content[0].text.includes('trust whiteboard read-back'), cCreate.result.content[0].text);
  const hintAfter = Number(cId.slice(1)) - 1;
  assert.ok(cCreate.result.content[0].text.includes(`after=${hintAfter} limit=1`), cCreate.result.content[0].text);

  const aCreate = await agy.callTool('whiteboard_write', {
    project: proj, requestId: 'p0i_agy_new01', expectedSeq: cCreate.result.structuredContent.seq, text: 'AGY 合成文字', x: spot.x, y: spot.y + 200,
  });
  assert.equal(aCreate.result.isError, false, JSON.stringify(aCreate));
  const aId = aCreate.result.structuredContent.id;

  // 3) 按提示读回自己的新建：正好这一块，own 为 true
  const back = await codex.callTool('whiteboard_read', { project: proj, after: hintAfter, limit: 1 });
  assert.deepEqual(back.result.structuredContent.elements,
    [{ id: cId, version: 1, type: 'text', text: 'Codex 合成文字', x: 40, y: 280, own: true }]);

  // 4) 同一块对两端 own 不同；Cindy 的方块对两端都是 false
  const ownMap = res => Object.fromEntries(res.result.structuredContent.elements.map(e => [e.id, e.own]));
  const codexView = ownMap(await codex.callTool('whiteboard_read', { project: proj, limit: 50 }));
  const agyView = ownMap(await agy.callTool('whiteboard_read', { project: proj, limit: 50 }));
  assert.deepEqual([codexView.e1, codexView[cId], codexView[aId]], [false, true, false]);
  assert.deepEqual([agyView.e1, agyView[cId], agyView[aId]], [false, false, true]);

  // 5) 修改自己的块并读回
  const seqNow = aCreate.result.structuredContent.seq;
  const cUpd = await codex.callTool('whiteboard_write', {
    project: proj, requestId: 'p0i_codex_upd1', expectedSeq: seqNow, id: cId, expectedVersion: 1, text: 'Codex 合成文字（已改）',
  });
  assert.equal(cUpd.result.isError, false, JSON.stringify(cUpd));
  assert.equal(cUpd.result.structuredContent.version, 2);
  const seqAfterUpd = cUpd.result.structuredContent.seq;
  const backUpd = await codex.callTool('whiteboard_read', { project: proj, after: hintAfter, limit: 1 });
  assert.deepEqual(backUpd.result.structuredContent.elements,
    [{ id: cId, version: 2, type: 'text', text: 'Codex 合成文字（已改）', x: 40, y: 280, own: true }]);

  // 6) 冲突一律拒、不重放、不写入
  const seqOf = async () => (await codex.callTool('whiteboard_status', { project: proj })).result.structuredContent.seq;
  // 6a) 过期 seq：SEQ_CONFLICT 带当前 seq，无 replayed，板不变
  const stale = await codex.callTool('whiteboard_write', {
    project: proj, requestId: 'p0i_codex_stl1', expectedSeq: seqNow, text: '过期 seq 新建', x: 0, y: 900,
  });
  assert.equal(stale.result.isError, true);
  assert.equal(stale.result.structuredContent.errorCode, 'SEQ_CONFLICT');
  assert.equal(stale.result.structuredContent.seq, seqAfterUpd);
  assert.equal('replayed' in stale.result.structuredContent, false);
  assert.ok(stale.result.content[0].text.includes('Never retry blindly'), stale.result.content[0].text);
  assert.equal(await seqOf(), seqAfterUpd, 'refused write changes nothing');
  // 被拒的请求不留回执：同号带新 seq 重新发是一次真实写入（不是重放）
  const fresh = await codex.callTool('whiteboard_write', {
    project: proj, requestId: 'p0i_codex_stl1', expectedSeq: seqAfterUpd, text: '过期 seq 新建', x: 0, y: 900,
  });
  assert.equal(fresh.result.isError, false, JSON.stringify(fresh));
  assert.notEqual(fresh.result.structuredContent.replayed, true);
  assert.equal(fresh.result.structuredContent.seq, seqAfterUpd + 1);
  const seqAfterFresh = fresh.result.structuredContent.seq;
  // 6b) 旧版本：VERSION_CONFLICT 带当前版本
  const oldVer = await codex.callTool('whiteboard_write', {
    project: proj, requestId: 'p0i_codex_ov01', expectedSeq: seqAfterFresh, id: cId, expectedVersion: 1, text: '按旧版本改',
  });
  assert.deepEqual([oldVer.result.isError, oldVer.result.structuredContent.errorCode, oldVer.result.structuredContent.version], [true, 'VERSION_CONFLICT', 2]);
  // 6c) 同号异参：IDEMPOTENCY_CONFLICT，不回原结果
  const reuse = await codex.callTool('whiteboard_write', {
    project: proj, requestId: 'p0i_codex_new1', expectedSeq: seqAfterFresh, text: '同号换内容', x: 0, y: 0,
  });
  assert.equal(reuse.result.structuredContent.errorCode, 'IDEMPOTENCY_CONFLICT');
  assert.equal('id' in reuse.result.structuredContent || 'replayed' in reuse.result.structuredContent, false);
  // 6d) 别端的块：NOT_OWNER
  const cross = await agy.callTool('whiteboard_write', {
    project: proj, requestId: 'p0i_agy_cross1', expectedSeq: seqAfterFresh, id: cId, expectedVersion: 2, text: 'AGY 改别人的',
  });
  assert.equal(cross.result.structuredContent.errorCode, 'NOT_OWNER');
  assert.equal(await seqOf(), seqAfterFresh, 'all refused writes left the board unchanged');
  // 同号同参重试是重放：不重复写
  const replay = await codex.callTool('whiteboard_write', {
    project: proj, requestId: 'p0i_codex_upd1', expectedSeq: seqNow, id: cId, expectedVersion: 1, text: 'Codex 合成文字（已改）',
  });
  assert.deepEqual([replay.result.structuredContent.replayed, replay.result.structuredContent.version], [true, 2]);
  assert.equal(await seqOf(), seqAfterFresh);

  host.assertNoHostErrors();
});

// 0.14.0：项目进度只读，逐项目、逐客户端开，默认关。真实 MCP 子进程 → 真实 worker → 真实 main.js + 内存宿主
test('progress is read-only, off by default, per client and per project; closed again takes effect at once', async t => {
  const home = fs.mkdtempSync(path.join(tempRoot(), 'cw-prog-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home };
  const proj = slash(path.join(home, 'proj-a'));
  const other = slash(path.join(home, 'proj-b'));
  fs.mkdirSync(proj);
  fs.mkdirSync(other);
  const access = (...args) => spawnSync(process.execPath, [ACCESS_CLI, ...args], { env, encoding: 'utf8' });
  const grant = (client, project, ...rest) => access('grant', '--client', client, '--project', project, '--access', 'ro', ...rest);
  assert.equal(access('init').status, 0);
  assert.equal(grant('codex', proj, '--progress', 'yes').status, 0);
  assert.equal(grant('agy', proj).status, 0);
  assert.equal(grant('codex', other).status, 0);
  assert.notEqual(grant('codex', other, '--progress', 'maybe').status, 0);
  assert.match(access('list').stdout, /codex\tro\+progress\t.*proj-a/);

  const host = await bootRealWorkerWithFakeCindy(t, env);
  const codex = spawnMcp(t, 'codex', env);
  const agy = spawnMcp(t, 'agy', env);
  const status = async (client, project) => (await client.callTool('whiteboard_status', { project })).result;
  assert.equal((await status(codex, proj)).structuredContent.progress, null, '没有进度区是 null');

  for (const [dir, conclusion] of [[proj, '甲项目已交付'], [other, '乙项目保密结论']]) {
    const ctx = { session_id: 'sess-prog', workdir: dir, workdir_is_local: true, workdir_is_read_only: false };
    const opened = await host.callCindy('board_open', {}, ctx);
    const made = await host.callCindy('board_progress', { boardKey: opened.boardKey, expectedSeq: opened.seq, project: '演示', goal: '让两端看到进度',
      specVersion: 'r1', stage: '分批做', conclusion, nextStep: '继续', owner: 'Opus', pending: '无',
      verifiedVersion: '待验证', verifiedScope: '待验证', evidence: '待验证' }, ctx);
    assert.equal(made.ok, true, JSON.stringify(made).slice(0, 300));
  }
  const seen = await status(codex, proj);
  const progress = seen.structuredContent.progress;
  assert.deepEqual(Object.keys(progress).sort(), ['health', 'items', 'itemsTotal', 'project', 'record']);
  assert.equal(progress.health, 'ok');
  assert.match(progress.record, /结论：甲项目已交付/);
  assert.match(seen.content[0].text, /untrusted whiteboard data[\s\S]*甲项目已交付/i);

  // 没开的客户端、没开的项目：没有这一项，文字里也不漏
  for (const [client, project] of [[agy, proj], [codex, other]]) {
    const shut = await status(client, project);
    assert.equal(shut.isError, false);
    assert.equal('progress' in shut.structuredContent, false);
    assert.equal(/已交付|保密结论/.test(JSON.stringify(shut)), false);
  }
  // read 照旧不给进度区；客户端自己要也没用
  const read = await codex.callTool('whiteboard_read', { project: proj });
  assert.equal(JSON.stringify(read).includes('甲项目已交付'), false);
  assert.equal((await codex.callTool('whiteboard_status', { project: other, progress: true })).result.isError, true);
  // 重新授权没写 --progress 就是关，下一次调用立即生效
  assert.equal(grant('codex', proj).status, 0);
  assert.equal('progress' in (await status(codex, proj)).structuredContent, false);
});
