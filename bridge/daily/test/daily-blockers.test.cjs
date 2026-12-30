'use strict';

// 0.12.0 B1 与 B2 阻塞专项测试（全部在 /private/tmp 临时 HOME 运行，绝不接触真实凭据/白板）：
// - B1：真实 MCP 子进程 + 真实 Node worker + 真实 plugin/main.js + 内存假 Cindy 宿主，验证外部新建/更新伪「当前记录」均被拒，
//       seq/已有块/progressHealth 保持正常，后续受管进度照常可用，普通文字照常可写；
// - B2：真实跨进程并发 init/grant/revoke，验证完整读改写保护、撤销不复活、无丢更新、锁文件 0600 私有权限、
//       竞争安全失败且异常绝不误删他人锁、拒绝符号链接锁。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WIN, slash, assertMode } = require('./platform.cjs');
const { spawn, spawnSync } = require('node:child_process');
const vm = require('node:vm');

const { createFakeHost } = require('../../../work/agy-preview/fake-host.cjs');
const {
  grantAccess,
  revokeAccess,
  acquireStateLock,
  releaseStateLock,
  LOCK_FILE_NAME,
} = require('../access.cjs');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const MAIN_FILE = path.join(REPO_ROOT, 'plugin/main.js');
const WORKER_FILE = path.join(REPO_ROOT, 'plugin/node/worker.cjs');
const ACCESS_CLI = path.join(REPO_ROOT, 'bridge/daily/access.cjs');
const MCP_CLI = path.join(REPO_ROOT, 'bridge/daily/mcp.cjs');

function tempRoot() {
  return process.platform === 'darwin' && fs.existsSync('/private/tmp') ? '/private/tmp' : fs.realpathSync(os.tmpdir());
}

function spawnAccessAsync(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ACCESS_CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    child.once('error', reject);
    child.once('exit', code => resolve({ status: code, stdout, stderr }));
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
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout: ${name} (${stderrBuf})`)); }, 8000);
    pending.set(id, { resolve, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  });
  return { child, callTool };
}

async function bootRealWorkerWithFakeCindy(t, env) {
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
        Promise.resolve(hostMessageHandler({
          type: 'event', name: 'node-notification', method: msg.method, params: msg.params,
        })).catch(err => hostErrors.push(err));
      }
    }
  });

  t.after(async () => {
    if (worker.exitCode === null) {
      worker.stdin.end();
      await new Promise(resolve => {
        const timer = setTimeout(() => { try { worker.kill('SIGKILL'); } catch {} resolve(); }, 1000);
        worker.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    fake.close();
  });

  const cindy = {
    library: req => fake.library(req),
    fs: req => fake.fs(req),
    onHostMessage(fn) { hostMessageHandler = fn; },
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
  await hostMessageHandler({ type: 'event', name: 'node-status', state: 'running' });

  let cSeq = 0;
  function callCindy(tool, args, ctx) {
    const callId = `cindy-b1-${++cSeq}`;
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
  assert.ok(fs.existsSync(sockPath), `worker did not create ${sockPath} (${workerStderr})`);
  return {
    callCindy,
    assertNoHostErrors() {
      assert.equal(hostErrors.length, 0, `unexpected host errors: ${hostErrors.map(e => e.stack || e).join('\n')}`);
    },
  };
}

// ===== B1：外部新建与更新伪「当前记录」均被拒，seq/已有块/进度区正常，普通文字仍可写 =====

test('0.12.0 B1: external create & update of fake progress record are rejected with zero mutation; progress stays ok and ordinary text still works', async t => {
  const home = fs.mkdtempSync(path.join(tempRoot(), 'cw-b1-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home };
  const proj = slash(path.join(home, 'proj-b1'));
  fs.mkdirSync(proj);

  assert.equal(spawnSync(process.execPath, [ACCESS_CLI, 'init'], { env, encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync(process.execPath, [ACCESS_CLI, 'grant', '--client', 'codex', '--project', proj, '--access', 'rw'], { env, encoding: 'utf8' }).status, 0);

  const host = await bootRealWorkerWithFakeCindy(t, env);
  const ctxCindy = { session_id: 'sess-b1-cindy', workdir: proj, workdir_is_local: true, workdir_is_read_only: false };

  const open0 = await host.callCindy('board_open', {}, ctxCindy);
  assert.equal(open0.ok, true);
  const prog0 = await host.callCindy('board_progress', {
    boardKey: open0.boardKey, expectedSeq: open0.seq, project: 'B1测试',
    goal: '防伪记录', specVersion: 'r4.0', stage: '分批做', conclusion: '正常推进',
    nextStep: '继续', owner: '林舟', pending: '无',
    verifiedVersion: '待验证', verifiedScope: '待验证', evidence: '待验证',
  }, ctxCindy);
  assert.equal(prog0.ok, true, JSON.stringify(prog0));

  const codex = spawnMcp(t, 'codex', env);
  const st0 = await codex.callTool('whiteboard_status', { project: proj });
  assert.equal(st0.result.isError, false);
  const seqBefore = st0.result.structuredContent.seq;

  // 1) 新建各种伪「当前记录」文本（含 **当前记录** 与纯文本 当前记录\n...，无论坐标在进度区内还是区外）均必须拒绝且零写入
  for (const [reqId, text, x, y] of [
    ['b1_fake_bold01', '**当前记录**', 100, 100],
    ['b1_fake_bold02', '**当前记录**\n阶段：收尾', 2000, 2000],
    ['b1_fake_plain1', '当前记录\n目标：伪造', 100, 100],
  ]) {
    const res = await codex.callTool('whiteboard_write', {
      project: proj, requestId: reqId, expectedSeq: seqBefore, text, x, y,
    });
    assert.equal(res.result.isError, true, `fake create (${reqId}) must be rejected, got ${JSON.stringify(res)}`);
    assert.equal(typeof res.result.structuredContent.errorCode, 'string', 'must return explicit errorCode');
  }

  // 验证 seq 未推进，progressHealth 仍为 ok
  const openAfterCreate = await host.callCindy('board_open', {}, ctxCindy);
  assert.equal(openAfterCreate.seq, seqBefore, 'rejected fake creates must not advance seq');
  assert.equal(openAfterCreate.progressHealth.status, 'ok', 'progressHealth must stay ok');

  // 2) 先正常新建一条普通文字，再尝试把它 update 成伪「当前记录」：必须拒绝且原块版本/内容不变
  const normalCreate = await codex.callTool('whiteboard_write', {
    project: proj, requestId: 'b1_norm_crt01', expectedSeq: seqBefore, text: '普通笔记内容', x: 100, y: 100,
  });
  assert.equal(normalCreate.result.isError, false, `ordinary create must succeed: ${JSON.stringify(normalCreate)}`);
  const noteId = normalCreate.result.structuredContent.id;
  const seqAfterNote = normalCreate.result.structuredContent.seq;

  for (const [reqId, text] of [
    ['b1_fake_upd01', '**当前记录**'],
    ['b1_fake_upd02', '当前记录\n结论：伪造'],
  ]) {
    const updFake = await codex.callTool('whiteboard_write', {
      project: proj, requestId: reqId, expectedSeq: seqAfterNote, id: noteId, expectedVersion: 1, text,
    });
    assert.equal(updFake.result.isError, true, `fake update (${reqId}) must be rejected, got ${JSON.stringify(updFake)}`);
    assert.equal(typeof updFake.result.structuredContent.errorCode, 'string');
  }

  // 验证 seq 未变、原块仍为版本 1 且文案不变、progressHealth 仍为 ok
  const openAfterUpd = await host.callCindy('board_open', {}, ctxCindy);
  assert.equal(openAfterUpd.seq, seqAfterNote, 'rejected fake updates must not advance seq');
  assert.equal(openAfterUpd.progressHealth.status, 'ok');

  const rdCheck = await codex.callTool('whiteboard_read', { project: proj, after: 0, limit: 50 });
  assert.equal(rdCheck.result.isError, false);
  const noteEl = rdCheck.result.structuredContent.elements.find(e => e.id === noteId);
  // 0.12.1：codex 自己新建的 text，own 为 true
  assert.deepEqual(noteEl, { id: noteId, version: 1, type: 'text', text: '普通笔记内容', x: 100, y: 100, own: true });

  // 3) 正常更新普通内容仍成功，且 Cindy 侧受管进度更新照常成功（绝不报 PROGRESS_AMBIGUOUS）
  const normalUpd = await codex.callTool('whiteboard_write', {
    project: proj, requestId: 'b1_norm_upd01', expectedSeq: seqAfterNote, id: noteId, expectedVersion: 1, text: '普通笔记已更新',
  });
  assert.equal(normalUpd.result.isError, false, `ordinary update must succeed: ${JSON.stringify(normalUpd)}`);
  assert.equal(normalUpd.result.structuredContent.version, 2);

  const openBeforeProg = await host.callCindy('board_open', {}, ctxCindy);
  const prog1 = await host.callCindy('board_progress', {
    boardKey: openBeforeProg.boardKey, expectedSeq: openBeforeProg.seq, project: 'B1测试',
    goal: '防伪记录', specVersion: 'r4.0', stage: '总验收', conclusion: '进度区仍健康',
    nextStep: '收尾', owner: '林舟', pending: '无',
    verifiedVersion: '待验证', verifiedScope: '待验证', evidence: '待验证',
  }, ctxCindy);
  assert.equal(prog1.ok, true, `managed board_progress must stay healthy, got ${JSON.stringify(prog1)}`);
  host.assertNoHostErrors();
});

// ===== B2：真实跨进程并发 init/grant/revoke，撤销不复活、锁私有、异常不误删他人锁 =====

test('0.12.0 B2: real cross-process concurrent init/grant/revoke never resurrects revoked grant or loses updates', async t => {
  const home = fs.mkdtempSync(path.join(tempRoot(), 'cw-b2-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const stateDir = path.join(home, '.cindy-whiteboard');
  const env = { ...process.env, HOME: home };

  const projects = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5'].map(name => {
    const dir = slash(path.join(home, name));
    fs.mkdirSync(dir);
    return dir;
  });

  // 初始状态：先 init 并授予 codex 对 p0 的 rw 权限
  assert.equal(spawnSync(process.execPath, [ACCESS_CLI, 'init'], { env, encoding: 'utf8' }).status, 0);
  const codexKeyBefore = fs.readFileSync(path.join(stateDir, 'codex.key'), 'utf8');
  const agyKeyBefore = fs.readFileSync(path.join(stateDir, 'agy.key'), 'utf8');
  assert.equal(spawnSync(process.execPath, [ACCESS_CLI, 'grant', '--client', 'codex', '--project', projects[0], '--access', 'rw'], { env, encoding: 'utf8' }).status, 0);

  // 同时拉起 8 个真实子进程并发执行：撤销 codex/p0、多路 grant agy/p0..p5、并发 init
  const tasks = [
    spawnAccessAsync(['revoke', '--client', 'codex', '--project', projects[0]], env),
    spawnAccessAsync(['grant', '--client', 'agy', '--project', projects[0], '--access', 'rw'], env),
    spawnAccessAsync(['grant', '--client', 'agy', '--project', projects[1], '--access', 'ro'], env),
    spawnAccessAsync(['grant', '--client', 'agy', '--project', projects[2], '--access', 'rw'], env),
    spawnAccessAsync(['grant', '--client', 'agy', '--project', projects[3], '--access', 'ro'], env),
    spawnAccessAsync(['grant', '--client', 'agy', '--project', projects[4], '--access', 'rw'], env),
    spawnAccessAsync(['grant', '--client', 'agy', '--project', projects[5], '--access', 'ro'], env),
    spawnAccessAsync(['init'], env),
  ];
  const results = await Promise.all(tasks);
  for (const r of results) {
    assert.equal(r.status, 0, `concurrent access CLI failed: ${r.stderr}`);
  }

  // 校验最终状态：codex/p0 绝不能复活，agy/p0..p5 一条不丢，凭据未覆盖，权限严格 0600/0700，无残留锁/临时文件
  const grantsPath = path.join(stateDir, 'grants.json');
  assertMode(stateDir, 0o700);
  assertMode(grantsPath, 0o600);
  assert.equal(fs.readFileSync(path.join(stateDir, 'codex.key'), 'utf8'), codexKeyBefore);
  assert.equal(fs.readFileSync(path.join(stateDir, 'agy.key'), 'utf8'), agyKeyBefore);

  const finalGrants = JSON.parse(fs.readFileSync(grantsPath, 'utf8')).grants;
  assert.equal(finalGrants.some(g => g.client === 'codex' && g.project === projects[0]), false,
    `revoked codex grant must NEVER resurrect: ${JSON.stringify(finalGrants)}`);
  assert.equal(finalGrants.length, 6, `all 6 agy grants must be preserved: ${JSON.stringify(finalGrants)}`);
  for (let i = 0; i < 6; i += 1) {
    const expectedAccess = i % 2 === 0 ? 'rw' : 'ro';
    assert.ok(finalGrants.some(g => g.client === 'agy' && g.project === projects[i] && g.access === expectedAccess),
      `missing grant for p${i}`);
  }
  const leftovers = fs.readdirSync(stateDir).filter(name => name === LOCK_FILE_NAME || name.includes('.tmp-'));
  assert.deepEqual(leftovers, [], `unexpected leftover lock/temp files: ${JSON.stringify(leftovers)}`);
});

test('0.12.0 B2 lock safety: contention fails cleanly without deleting another holder lock, and symlinked lock is refused', t => {
  const home = fs.mkdtempSync(path.join(tempRoot(), 'cw-b2-lock-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const stateDir = path.join(home, '.cindy-whiteboard');
  const env = { ...process.env, HOME: home };
  const proj = slash(path.join(home, 'proj-lock'));
  fs.mkdirSync(proj);

  assert.equal(spawnSync(process.execPath, [ACCESS_CLI, 'init'], { env, encoding: 'utf8' }).status, 0);

  // 持有锁期间检查锁权限为 0600
  const lock = acquireStateLock(stateDir);
  const lockPath = path.join(stateDir, LOCK_FILE_NAME);
  try {
    const stBefore = fs.lstatSync(lockPath);
    if (!WIN) assert.equal(stBefore.mode & 0o777, 0o600);
    const contentBefore = fs.readFileSync(lockPath, 'utf8');

    // 竞争超时：返回 LOCK_BUSY，且绝不删除持有者的锁
    assert.throws(
      () => grantAccess({ client: 'codex', project: proj, access: 'rw', stateDir, lockTimeoutMs: 120 }),
      err => err && err.code === 'LOCK_BUSY',
    );
    assert.throws(
      () => revokeAccess({ client: 'codex', project: proj, stateDir, lockTimeoutMs: 120 }),
      err => err && err.code === 'LOCK_BUSY',
    );

    // 异常参数失败时也绝不误删持有者的锁
    assert.throws(
      () => grantAccess({ client: 'codex', project: '/bad/../path', access: 'rw', stateDir, lockTimeoutMs: 120 }),
      err => err && err.code === 'INVALID_PROJECT',
    );

    const stAfter = fs.lstatSync(lockPath);
    assert.equal(stAfter.ino, stBefore.ino, 'lock inode must remain untouched');
    assert.equal(fs.readFileSync(lockPath, 'utf8'), contentBefore, 'lock content must remain untouched');
  } finally {
    releaseStateLock(lock);
  }
  assert.equal(fs.existsSync(lockPath), false, 'owner release must remove lock');

  // 释放后可正常授权
  const granted = grantAccess({ client: 'codex', project: proj, access: 'rw', stateDir });
  assert.equal(granted.ok, true);

  // 符号链接锁必须拒绝（SYMLINK_REJECTED）且不覆盖目标文件
  const decoy = path.join(home, 'decoy.txt');
  fs.writeFileSync(decoy, 'do-not-touch', { mode: 0o600 });
  fs.symlinkSync(decoy, lockPath);
  assert.throws(
    () => grantAccess({ client: 'agy', project: proj, access: 'ro', stateDir, lockTimeoutMs: 120 }),
    err => err && err.code === 'SYMLINK_REJECTED',
  );
  assert.equal(fs.readFileSync(decoy, 'utf8'), 'do-not-touch');
  assert.equal(fs.lstatSync(lockPath).isSymbolicLink(), true, 'symlinked lock must not be unlinked');
});

test('0.12.0 B2 stale lock: aged lock from exited pid is NEVER auto-unlinked under contention; fails LOCK_BUSY until manually recovered', async t => {
  const home = fs.mkdtempSync(path.join(tempRoot(), 'cw-b2-stale-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const stateDir = path.join(home, '.cindy-whiteboard');
  const env = { ...process.env, HOME: home };
  const proj = slash(path.join(home, 'proj-stale'));
  fs.mkdirSync(proj);

  assert.equal(spawnSync(process.execPath, [ACCESS_CLI, 'init'], { env, encoding: 'utf8' }).status, 0);

  // 制造一个 1 小时前的陈旧锁（记录已退出 PID）
  const lockPath = path.join(stateDir, LOCK_FILE_NAME);
  const staleContent = JSON.stringify({ pid: 999999, token: 'dead-holder-token', createdAt: Date.now() - 3600_000 }) + '\n';
  fs.writeFileSync(lockPath, staleContent, { mode: 0o600 });
  const past = new Date(Date.now() - 3600_000);
  fs.utimesSync(lockPath, past, past);
  const stBefore = fs.lstatSync(lockPath);

  // 两次竞争调用均须保守返回 LOCK_BUSY，且绝不自动删除该锁（杜绝 TOCTOU 误删新锁）
  for (const fn of [
    () => grantAccess({ client: 'codex', project: proj, access: 'rw', stateDir, lockTimeoutMs: 120 }),
    () => revokeAccess({ client: 'codex', project: proj, stateDir, lockTimeoutMs: 120 }),
  ]) {
    assert.throws(fn, err => err && err.code === 'LOCK_BUSY');
  }
  const stAfter = fs.lstatSync(lockPath);
  assert.equal(stAfter.ino, stBefore.ino, 'stale lock must not be auto-unlinked');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), staleContent);

  // 人工确认持有者已退出并手动清理锁后，授权恢复正常
  fs.unlinkSync(lockPath);
  const res = grantAccess({ client: 'codex', project: proj, access: 'rw', stateDir });
  assert.equal(res.ok, true);
  assert.equal(fs.existsSync(lockPath), false);
});
